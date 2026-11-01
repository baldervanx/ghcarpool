import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMcpRouter } from '../mcp';
import { readMcpConfig } from '../lib/mcp-config';
import { domainResultSchema } from '../mcp/tools';
import { addCalendarDays, localClock } from '../domain/time';
import { isRecord } from '../services/operation-codec';
import type { DomainResult } from '../domain/contracts';

const rawUrl = process.env.DATABASE_URL;
if (!rawUrl) throw new Error('MCP wire integration requires an explicit disposable DATABASE_URL');
const databaseUrl = new URL(rawUrl);
const databaseName = decodeURIComponent(databaseUrl.pathname.slice(1));
if (databaseUrl.protocol !== 'postgresql:' || databaseUrl.hostname !== '127.0.0.1' ||
    !databaseName.includes('_test_') || databaseUrl.search || databaseUrl.hash) {
  throw new Error('MCP wire integration requires a disposable local database with _test_ in its name');
}

const fixtureId = `MCPWIRE_${randomUUID()}`;
const carName = `Wire car ${fixtureId}`;
const destinationName = `Wire destination ${fixtureId}`;
const issuer = 'https://wire-issuer.example.test';
const resource = 'https://wire-resource.example.test/mcp';
const clientId = `wire-client-${fixtureId}`;
const subject = `wire-subject-${fixtureId}`;
const today = localClock().date;
let prisma: typeof import('../db/prisma').default;
let server: Server | undefined;
let client: Client | undefined;
let destinationId: string | undefined;
let oldBookingId: string;

before(async () => {
  prisma = (await import('../db/prisma')).default;
  const [connected] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  assert.equal(connected.name, databaseName);
  await prisma.settings.upsert({
    where: { id: 'main' },
    create: { id: 'main', costPerKm: 1.5, timezone: 'Europe/Stockholm' },
    update: { costPerKm: 1.5, timezone: 'Europe/Stockholm', version: { increment: 1 } },
  });
  await prisma.user.create({
    data: { id: fixtureId, email: `${fixtureId}@example.invalid`, active: true, isAdmin: false },
  });
  await prisma.oidcIdentity.create({ data: { issuer, subject, userId: fixtureId } });
  await prisma.car.create({ data: { id: fixtureId, name: carName, active: true } });
  const destination = await prisma.destination.create({
    data: { name: destinationName, distance: 80 },
  });
  destinationId = destination.id;
  await prisma.trip.create({
    data: {
      carId: fixtureId, odo: 12320, distance: 1, cost: 1.5,
      byUserId: fixtureId, timestamp: new Date('2020-01-01T10:00:00Z'),
    },
  });
  const parent = await prisma.dateCarBooking.create({
    data: { carId: fixtureId, date: addCalendarDays(today, -1) },
  });
  const booking = await prisma.booking.create({
    data: {
      parentId: parent.id, startTime: 600, endTime: 720, distance: 25, byUserId: fixtureId,
      users: { create: { userId: fixtureId } },
    },
  });
  oldBookingId = booking.id;

  const keys = await generateKeyPair('RS256');
  const keySet = createLocalJWKSet({
    keys: [{ ...await exportJWK(keys.publicKey), kid: 'wire-fixture', alg: 'RS256', use: 'sig' }],
  });
  const now = Math.floor(Date.now() / 1000);
  const accessToken = await new SignJWT({
    iss: issuer, aud: resource, sub: subject, client_id: clientId, iat: now, exp: now + 300,
    scope: 'carpool:read carpool:bookings:write carpool:trips:write',
    isAdmin: true, email: 'not-the-local-user@example.invalid',
  }).setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'wire-fixture' }).sign(keys.privateKey);
  const config = readMcpConfig({
    MCP_ENABLED: 'true', MCP_WRITES_ENABLED: 'true', MCP_RESOURCE: resource, MCP_AUDIENCE: resource,
    MCP_ISSUER: issuer, MCP_JWKS_URI: `${issuer}/jwks`, MCP_JWT_ALGORITHMS: 'RS256',
    MCP_ACCESS_TOKEN_MARKER: 'typ:at+jwt', MCP_ALLOWED_HOSTS: 'wire-resource.example.test',
    MCP_ALLOWED_ORIGINS: 'https://wire-client.example.test',
  });
  const { executeApplicationTool } = await import('../services/mcp-service');
  const app = express();
  app.use(createMcpRouter({ config, keySet, executeApplicationTool }));
  app.use((_req, res) => res.status(418).json({ browserMiddleware: true }));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server!.once('listening', resolve));
  const address = server.address() as AddressInfo;
  config.allowedHosts.push(`127.0.0.1:${address.port}`);
  client = new Client({ name: 'ghcarpool-wire-domain-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  assert.equal(transport.protocolVersion, '2025-11-25');
  assert.equal(transport.sessionId, undefined);
});

after(async () => {
  await client?.close();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  }
  if (!prisma) return;
  try {
    await prisma.operationAudit.deleteMany({ where: { actorId: fixtureId } });
    await prisma.operation.deleteMany({ where: { actorId: fixtureId } });
    await prisma.commandPreview.deleteMany({ where: { actorId: fixtureId } });
    await prisma.dateCarBooking.deleteMany({ where: { carId: fixtureId } });
    await prisma.trip.deleteMany({ where: { carId: fixtureId } });
    await prisma.car.deleteMany({ where: { id: fixtureId } });
    if (destinationId) await prisma.destination.deleteMany({ where: { id: destinationId } });
    await prisma.oidcIdentity.deleteMany({ where: { issuer, subject } });
    await prisma.user.deleteMany({ where: { id: fixtureId } });
  } finally {
    await prisma.$disconnect();
  }
});

async function callTool(name: string, args: Record<string, unknown> = {}) {
  assert.ok(client);
  const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  assert.equal(result.isError, false, JSON.stringify(result));
  const structured = domainResultSchema.parse(result.structuredContent);
  const text = result.content.find(item => item.type === 'text');
  assert.ok(text && typeof text.text === 'string');
  assert.deepEqual(JSON.parse(text.text), structured);
  assert.deepEqual(JSON.parse(JSON.stringify(structured)), structured);
  assert.match(structured.requestId, /^[0-9a-f-]{36}$/);
  return structured;
}

function receiptWithoutRequestId(result: Pick<DomainResult, 'requestId'> & Record<string, unknown>) {
  const { requestId: _requestId, ...receipt } = result;
  return receipt;
}

test('real OIDC identity mapping supplies context and today availability without a destination', async () => {
  const context = await callTool('get_booking_context', { locale: 'sv' });
  assert.equal(context.status, 'ready');
  assert.ok(isRecord(context.data) && isRecord(context.data.user));
  assert.equal(context.data.user.id, fixtureId);
  assert.equal(context.timezone, 'Europe/Stockholm');
  const available = await callTool('find_available_cars', { date: today, carQuery: carName });
  assert.equal(available.status, 'ready');
  assert.deepEqual(available.issues, []);
  assert.ok(isRecord(available.data));
  assert.ok(Array.isArray(available.data.cars));
  assert.equal(available.preview, undefined);
});

test('official HTTP tools book exactly 80 round-trip km and recover/retry the durable serialized receipt', async () => {
  const tomorrow = addCalendarDays(today, 1);
  const preview = await callTool('preview_booking', {
    date: tomorrow, startTime: 1020, endTime: 1200, carQuery: carName, destinationQuery: destinationName,
  });
  assert.equal(preview.status, 'ready');
  assert.deepEqual(preview.issues.filter(issue => issue.severity === 'blocker'), []);
  assert.ok(preview.preview);
  assert.equal(await prisma.booking.count({ where: { parent: { carId: fixtureId, date: tomorrow } } }), 0);
  const idempotencyKey = randomUUID();
  const commitArgs = { previewId: preview.preview.id, idempotencyKey,
    acknowledgementIds: preview.preview.requiredAcknowledgementIds };
  const committed = await callTool('commit_booking', commitArgs);
  assert.equal(committed.status, 'committed');
  assert.ok(committed.operation);
  const booking = await prisma.booking.findFirstOrThrow({
    where: { parent: { carId: fixtureId, date: tomorrow } }, include: { users: true },
  });
  assert.equal(booking.distance, 80);
  assert.notEqual(booking.distance, 160);
  assert.equal(booking.destinationId, destinationId);
  assert.deepEqual(booking.users.map(user => user.userId), [fixtureId]);
  assert.ok(isRecord(committed.data));
  assert.equal(committed.data.bookingId, booking.id);
  assert.equal(committed.data.carId, fixtureId);
  assert.equal(committed.data.date, tomorrow);
  assert.equal(committed.data.startTime, 1020);
  assert.equal(committed.data.endTime, 1200);
  assert.equal(committed.data.distance, 80);
  assert.ok(committed.operation.resourceIds.includes(booking.id));
  for (const recovered of [
    await callTool('get_operation_result', { idempotencyKey }),
    await callTool('get_operation_result', { operationId: committed.operation.id }),
    await callTool('commit_booking', commitArgs),
  ]) assert.deepEqual(receiptWithoutRequestId(recovered), receiptWithoutRequestId(committed));
  assert.equal(await prisma.booking.count({ where: { parent: { carId: fixtureId, date: tomorrow } } }), 1);
});

test('suffix 45 uses years-old 12320 baseline, selects the sole past booking and persists 25 km at server price', async () => {
  const context = await callTool('get_trip_logging_context', { carQuery: carName });
  assert.equal(context.status, 'ready');
  const preview = await callTool('preview_trip_log', { carQuery: carName, finalDigits: '45' });
  assert.ok(preview.preview);
  assert.deepEqual(preview.issues.filter(issue => issue.severity === 'blocker'), []);
  const commitArgs = { previewId: preview.preview.id, idempotencyKey: randomUUID(),
    acknowledgementIds: preview.preview.requiredAcknowledgementIds };
  const committed = await callTool('commit_trip_log', commitArgs);
  assert.equal(committed.status, 'committed');
  assert.ok(committed.operation);
  const trip = await prisma.trip.findFirstOrThrow({ where: { carId: fixtureId }, orderBy: { odo: 'desc' } });
  assert.equal(trip.odo, 12345);
  assert.equal(trip.distance, 25);
  assert.equal(trip.cost, 37.5);
  assert.equal(trip.byUserId, fixtureId);
  assert.equal((await prisma.booking.findUniqueOrThrow({ where: { id: oldBookingId } })).logged, trip.id);
  assert.ok(committed.operation.resourceIds.includes(trip.id));
  assert.ok(isRecord(committed.data));
  assert.equal(committed.data.odo, 12345);
  assert.equal(committed.data.distance, 25);
  assert.equal(committed.data.cost, 37.5);
  for (const recovered of [
    await callTool('get_operation_result', { operationId: committed.operation.id }),
    await callTool('commit_trip_log', commitArgs),
  ]) assert.deepEqual(receiptWithoutRequestId(recovered), receiptWithoutRequestId(committed));
  assert.equal(await prisma.trip.count({ where: { carId: fixtureId } }), 2);
});
