import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { createMcpRouter } from '../mcp';
import { readMcpConfig, type McpConfig } from '../lib/mcp-config';
import { createTokenAuthenticator, McpAuthError } from '../mcp/auth';
import type { ActorContext, DomainResult } from '../domain/contracts';
import type { DiagnosticCode } from '../mcp/contracts';

const issuer = 'https://issuer.example.test';
const resource = 'https://app.example.test/mcp';
const env = {
  MCP_ENABLED: 'true', MCP_RESOURCE: resource, MCP_ISSUER: issuer,
  MCP_JWKS_URI: `${issuer}/jwks`, MCP_AUDIENCE: resource,
  MCP_JWT_ALGORITHMS: 'RS256', MCP_ACCESS_TOKEN_MARKER: 'typ:at+jwt',
  MCP_ALLOWED_HOSTS: 'app.example.test', MCP_ALLOWED_ORIGINS: 'https://client.example.test',
};
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let keySet: ReturnType<typeof createLocalJWKSet>;
const calls: { actor: ActorContext; name: string; args: Record<string, unknown> }[] = [];
const events: { code: DiagnosticCode; requestId: string }[] = [];
let failFacade = false;
let resultStatus: DomainResult['status'] = 'ready';

before(async () => {
  keys = await generateKeyPair('RS256');
  keySet = createLocalJWKSet({ keys: [{ ...await exportJWK(keys.publicKey), kid: 'fixture', alg: 'RS256', use: 'sig' }] });
});
after(() => { assert.ok(events.every(event => Object.keys(event).sort().join(',') === 'code,requestId')); });

async function token(overrides: JWTPayload = {}, typ = 'at+jwt', signingKey = keys.privateKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer, aud: resource, sub: 'subject', client_id: 'client-one',
    iat: now, exp: now + 300, scope: 'carpool:read carpool:bookings:write carpool:trips:write',
    ...overrides,
  }).setProtectedHeader({ alg: 'RS256', typ, kid: 'fixture' }).sign(signingKey);
}

function fixture(config = readMcpConfig(env), execute?: () => Promise<void>) {
  const app = express();
  app.use(createMcpRouter({
    config, keySet,
    resolveIdentity: async (iss, sub) => {
      assert.equal(iss, issuer);
      return sub === 'subject' ? { id: 'local-user', isAdmin: false, active: true }
        : sub === 'other' ? { id: 'other-user', isAdmin: false, active: true }
        : sub === 'inactive' ? { id: 'inactive-user', isAdmin: false, active: false } : null;
    },
    executeApplicationTool: async (actor, name, args) => {
      calls.push({ actor, name, args });
      await execute?.();
      if (failFacade) throw new Error('Prisma private stack comment Bearer SECRET');
      return { schemaVersion: '1', status: resultStatus, requestId: 'domain-request',
        evaluatedAt: new Date().toISOString(), timezone: 'Europe/Stockholm',
        data: { userId: actor.userId }, assumptions: [], issues: [] };
    },
    diagnostics: event => events.push(event),
  }));
  // MCP must terminate requests before browser cookie/session middleware.
  app.use((_req, res) => res.status(418).json({ browserMiddleware: true }));
  return app;
}

function post(app: express.Express, bearer: string | undefined, body: object) {
  const operation = request(app).post('/mcp').set('Host', 'app.example.test')
    .set('Accept', 'application/json, text/event-stream').set('MCP-Protocol-Version', '2025-11-25');
  if (bearer) operation.set('Authorization', `Bearer ${bearer}`);
  return operation.send(body);
}

const rpc = (name: string, args: Record<string, unknown> = {}) =>
  ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

test('configuration defaults off and enabled misconfiguration fails closed', () => {
  assert.equal(readMcpConfig({}).enabled, false);
  assert.equal(readMcpConfig({}).writesEnabled, false);
  for (const patch of [
    { MCP_ENABLED: 'yes' }, { MCP_WRITES_ENABLED: 'true' }, { ...env, MCP_ISSUER: '' },
    { ...env, MCP_ACCESS_TOKEN_MARKER: '' }, { ...env, MCP_JWT_ALGORITHMS: 'none' },
    { ...env, MCP_JWT_ALGORITHMS: 'HS256' }, { ...env, MCP_AUDIENCE: 'browser-client' },
    { ...env, MCP_ALLOWED_HOSTS: '*' }, { ...env, MCP_ALLOWED_ORIGINS: '*' },
    { ...env, MCP_MAX_BODY_BYTES: '0' }, { ...env, MCP_RESOURCE: 'http://app.example.test/mcp' },
  ]) assert.throws(() => readMcpConfig(patch));
});

test('metadata and challenge use configured canonical resource, not forwarded headers', async () => {
  const app = fixture();
  const metadata = await request(app).get('/.well-known/oauth-protected-resource/mcp')
    .set('Host', 'app.example.test').set('X-Forwarded-Host', 'evil.example');
  assert.equal(metadata.status, 200);
  assert.equal(metadata.body.resource, resource);
  assert.deepEqual(metadata.body.authorization_servers, [issuer]);
  assert.equal(metadata.headers['cache-control'], 'no-store');
  const unauth = await post(app, undefined, rpc('get_booking_context')).set('Cookie', 'connect.sid=not-auth');
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers['www-authenticate'], /resource_metadata="https:\/\/app.example.test\/.well-known\/oauth-protected-resource\/mcp"/);
  assert.equal(unauth.headers['set-cookie'], undefined);
});

test('real JWT checks reject issuer, audience, expiry, ID tokens, unknown identities and missing grants', async () => {
  const app = fixture();
  for (const overrides of [
    { iss: 'https://wrong.test' }, { aud: 'browser-client' }, { exp: 1 }, { sub: 'unlinked' }, { sub: 'inactive' },
    { token_use: 'id' }, { nonce: 'ID-token-nonce' }, { client_id: '' }, { iat: 9999999999 },
    { nbf: 9999999999 }, { exp: undefined },
  ]) {
    const response = await post(app, await token(overrides), rpc('get_booking_context'));
    assert.equal(response.status, 401, JSON.stringify(overrides));
    assert.equal(response.body.error, 'invalid_token');
  }
  assert.equal((await post(app, await token({}, 'JWT'), rpc('get_booking_context'))).status, 401);
  assert.equal((await post(app, await token({ scope: 'carpool:bookings:write' }), rpc('get_booking_context'))).status, 403);
  const otherKey = await generateKeyPair('RS256');
  assert.equal((await post(app, await token({}, 'at+jwt', otherKey.privateKey), rpc('get_booking_context'))).status, 401);
  assert.equal((await request(app).post('/mcp').set('Host', 'app.example.test').set('Authorization', 'Bearer opaque')).status, 401);
  const hmac = await new SignJWT({ iss: issuer, aud: resource, sub: 'subject', exp: 9999999999 })
    .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' }).sign(new TextEncoder().encode('fixture-secret-not-used-in-production'));
  assert.equal((await post(app, hmac, rpc('get_booking_context'))).status, 401);
});

test('trusted provider marker is explicit, not inferred from correct audience', async () => {
  const config = readMcpConfig({ ...env, MCP_ACCESS_TOKEN_MARKER: 'token_use:access' });
  const authenticate = createTokenAuthenticator(config, async () => ({ id: 'existing', isAdmin: false, active: true }), keySet);
  await assert.rejects(authenticate(`Bearer ${await token({}, 'JWT')}`), McpAuthError);
  const actor = await authenticate(`Bearer ${await token({
    token_use: 'access', email: 'admin@test', groups: ['admin'], scope: 'carpool:read admin carpool:admin',
  }, 'JWT')}`);
  assert.equal(actor.userId, 'existing');
  assert.equal(actor.isAdmin, false);
  assert.equal('email' in actor, false);
  assert.deepEqual(actor.permissions, ['carpool:read']);
});

test('disabled MCP adds no routes or browser session behavior', async () => {
  const app = fixture(readMcpConfig({}));
  assert.equal((await request(app).post('/mcp')).status, 418);
  assert.equal((await request(app).get('/.well-known/oauth-protected-resource/mcp')).status, 418);
});

test('unexpected authentication infrastructure failure is explicit and sanitized', async () => {
  const app = express();
  app.use(createMcpRouter({
    config: readMcpConfig(env), keySet,
    resolveIdentity: async () => { throw new Error('Prisma password PRIVATE'); },
    executeApplicationTool: async () => { throw new Error('not called'); },
    diagnostics: event => events.push(event),
  }));
  const response = await post(app, await token(), rpc('get_booking_context'));
  assert.equal(response.status, 503);
  assert.equal(response.body.error, 'authentication_unavailable');
  assert.doesNotMatch(JSON.stringify(response.body), /Prisma|PRIVATE|password/);
  assert.equal(events.at(-1)!.code, 'authentication_unavailable');
});

test('host/origin checks are exact, forwarding headers do not authorize and native clients need tokens', async () => {
  const app = fixture();
  const bearer = await token();
  assert.equal((await post(app, bearer, rpc('get_booking_context')).set('Origin', 'https://evil.test')).status, 403);
  assert.equal((await post(app, bearer, rpc('get_booking_context')).set('Host', 'evil.test').set('X-Forwarded-Host', 'app.example.test')).status, 403);
  assert.equal((await post(app, undefined, rpc('get_booking_context'))).status, 401);
  const allowed = await post(app, bearer, rpc('get_booking_context')).set('Origin', 'https://client.example.test');
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers['access-control-allow-origin'], 'https://client.example.test');
  assert.equal(allowed.headers['access-control-allow-credentials'], undefined);
  const preflight = await request(app).options('/mcp').set('Host', 'app.example.test').set('Origin', 'https://client.example.test');
  assert.equal(preflight.status, 204);
});

test('default hides preview/commit writes; granted scopes further restrict enabled tools', async () => {
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const readOnly = await post(fixture(), await token(), list);
  assert.equal(readOnly.status, 200);
  assert.deepEqual(readOnly.body.result.tools.map((tool: { name: string }) => tool.name), [
    'get_booking_context', 'find_available_cars', 'get_my_bookings', 'get_trip_logging_context', 'get_operation_result',
  ]);
  const enabled = fixture(readMcpConfig({ ...env, MCP_WRITES_ENABLED: 'true' }));
  const all = await post(enabled, await token(), list);
  assert.equal(all.body.result.tools.length, 11);
  for (const tool of all.body.result.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.outputSchema);
    assert.equal(tool.annotations.readOnlyHint, !tool.name.startsWith('commit_'));
    if (tool.name.startsWith('commit_')) assert.equal(tool.annotations.idempotentHint, false);
  }
  const scoped = await post(enabled, await token({ scope: 'carpool:read carpool:bookings:write' }), list);
  assert.ok(scoped.body.result.tools.some((tool: { name: string }) => tool.name === 'commit_booking'));
  assert.ok(!scoped.body.result.tools.some((tool: { name: string }) => tool.name === 'commit_trip_log'));
  const before = calls.length;
  const hiddenCall = await post(enabled, await token({ scope: 'carpool:read' }), rpc('commit_booking', {
    previewId: 'preview', idempotencyKey: 'sixteen-character-key',
  }));
  assert.ok(hiddenCall.body.error || hiddenCall.body.result?.isError);
  assert.equal(calls.length, before);
});

test('strict runtime input validation never forwards malformed or actor-overriding arguments', async () => {
  const app = fixture(readMcpConfig({ ...env, MCP_WRITES_ENABLED: 'true' }));
  const bearer = await token();
  for (const [name, args] of [
    ['get_booking_context', { actor: { userId: 'admin' } }],
    ['get_my_bookings', { startDate: '2026-01-01', endDate: '2027-12-31' }],
    ['get_my_bookings', { startDate: '2026-02-30', endDate: '2026-03-01' }],
    ['preview_trip_log', { odo: 100, finalDigits: '00' }],
    ['preview_trip_log', { odo: -1 }],
    ['preview_booking', { date: '2026-10-17', startTime: 900, endTime: 800 }],
    ['commit_booking', { previewId: 'x', idempotencyKey: '' }],
    ['get_operation_result', { operationId: 'x', idempotencyKey: 'sixteen-character-key' }],
  ] as const) {
    const before = calls.length;
    const response = await post(app, bearer, rpc(name, args));
    assert.equal(response.body.result?.isError, true, name);
    assert.equal(calls.length, before);
  }
});

test('each request binds the verified local user/client, never email or a previous request', async () => {
  const app = fixture();
  for (const [sub, expected] of [['subject', 'local-user'], ['other', 'other-user']]) {
    const response = await post(app, await token({ sub, client_id: `client-${sub}`, email: 'admin@example.test', isAdmin: true }),
      rpc('get_booking_context'));
    assert.equal(response.body.result.structuredContent.data.userId, expected);
    const call = calls.at(-1)!;
    assert.equal(call.actor.userId, expected);
    assert.equal(call.actor.clientId, `client-${sub}`);
    assert.equal(call.actor.transport, 'mcp');
    assert.equal(call.actor.isAdmin, false);
    assert.equal(response.headers['set-cookie'], undefined);
    assert.equal(response.headers['mcp-session-id'], undefined);
    assert.match(response.headers['content-type'], /application\/json/);
  }
});

test('booking preview forwards supported fields and rejects invalid input', async () => {
  const app = fixture(readMcpConfig({ ...env, MCP_WRITES_ENABLED: 'true' }));
  const args = {
    date: '2026-10-18', startTime: 480, endTime: 600, carId: 'car-one',
    destinationQuery: 'Destination', distance: 200,
  };
  const response = await post(app, await token(), rpc('preview_booking', args));
  assert.equal(response.body.result.isError, false);
  assert.deepEqual(calls.at(-1)!.args, args);
  for (const removed of [{ distance: -1 }, { unknownField: true }]) {
    const before = calls.length;
    const invalid = await post(app, await token(), rpc('preview_booking', { ...args, ...removed }));
    assert.equal(invalid.body.result.isError, true, Object.keys(removed)[0]);
    assert.equal(calls.length, before);
  }
});

test('booking edit preview forwards supported fields and rejects invalid input', async () => {
  const app = fixture(readMcpConfig({ ...env, MCP_WRITES_ENABLED: 'true' }));
  const args = { action: 'change_car', bookingId: 'booking-one', carId: 'car-two' };
  const response = await post(app, await token(), rpc('preview_booking_edit', args));
  assert.equal(response.body.result.isError, false);
  assert.deepEqual(calls.at(-1)!.args, args);
  for (const invalid of [{ action: 'teleport', bookingId: 'booking-one' }, { ...args, unknownField: true }]) {
    const before = calls.length;
    const rejected = await post(app, await token(), rpc('preview_booking_edit', invalid));
    assert.equal(rejected.body.result.isError, true);
    assert.equal(calls.length, before);
  }
});

test('explicit new destinations and unlinked-trip choices retain strict runtime contracts', async () => {
  const app = fixture(readMcpConfig({ ...env, MCP_WRITES_ENABLED: 'true' }));
  const bearer = await token();
  const bookingArgs = {
    date: '2026-10-18', startTime: 480, endTime: 600, carId: 'car-one',
    newDestination: { name: 'New destination', distance: 120 },
  };
  for (const name of ['preview_booking', 'find_available_cars']) {
    const response = await post(app, bearer, rpc(name, bookingArgs));
    assert.equal(response.body.result.isError, false);
    assert.deepEqual(calls.at(-1)!.args, bookingArgs);
  }
  for (const unlinked of [true, false]) {
    const args = { carQuery: 'Car one', odo: 12345, unlinked };
    const response = await post(app, bearer, rpc('preview_trip_log', args));
    assert.equal(response.body.result.isError, false);
    assert.deepEqual(calls.at(-1)!.args, args);
  }
  for (const [name, args] of [
    ['preview_booking', { ...bookingArgs, newDestination: { name: 'Missing distance' } }],
    ['preview_booking', { ...bookingArgs, newDestination: { ...bookingArgs.newDestination, admin: true } }],
    ['preview_trip_log', { carId: 'car-one', odo: 12345, unlinked: 'true' }],
    ['preview_trip_log', { carId: 'car-one', odo: 12345, unlinked: true, bookingId: 'booking-one' }],
  ] as const) {
    const before = calls.length;
    const response = await post(app, bearer, rpc(name, args));
    assert.equal(response.body.result.isError, true);
    assert.equal(calls.length, before);
  }
});

test('business statuses stay structured without sampling/elicitation; internal errors have safe correlation', async () => {
  const app = fixture();
  for (const status of ['needs_input', 'needs_confirmation', 'rejected'] as const) {
    resultStatus = status;
    const response = await post(app, await token(), rpc('get_booking_context'));
    assert.equal(response.body.result.structuredContent.status, status);
    assert.equal(response.body.result.isError, status === 'rejected');
    assert.deepEqual(JSON.parse(response.body.result.content[0].text), response.body.result.structuredContent);
  }
  resultStatus = 'ready';
  failFacade = true;
  const response = await post(app, await token(), rpc('get_booking_context'));
  failFacade = false;
  assert.equal(response.body.result.isError, true);
  assert.doesNotMatch(JSON.stringify(response.body), /Prisma|SECRET|Bearer|stack/);
  assert.equal(response.body.result.structuredContent.requestId, response.headers['x-request-id']);
  assert.equal(events.at(-1)!.code, 'tool_execution_failed');
});

test('sessions/GET streams are unsupported and request size/JSON are bounded', async () => {
  const app = fixture(readMcpConfig({ ...env, MCP_MAX_BODY_BYTES: '1024' }));
  const bearer = await token();
  assert.equal((await post(app, bearer, rpc('get_booking_context')).set('MCP-Session-Id', 'shared')).status, 400);
  assert.equal((await request(app).get('/mcp').set('Host', 'app.example.test').set('Authorization', `Bearer ${bearer}`)).status, 405);
  assert.equal((await post(app, bearer, { payload: 'x'.repeat(2000) })).status, 413);
  const invalid = await request(app).post('/mcp').set('Host', 'app.example.test').set('Authorization', `Bearer ${bearer}`)
    .set('Content-Type', 'application/json').send('{"invalid":');
  assert.equal(invalid.status, 400);
  assert.equal((await post(app, bearer, rpc('get_booking_context')).set('MCP-Protocol-Version', '2026-07-28')).status, 400);
});

test('in-flight requests are bounded and deadlines warn that writes can still complete', async () => {
  let release!: () => void;
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const config = readMcpConfig({ ...env, MCP_MAX_CONCURRENT_REQUESTS: '1' });
  const app = fixture(config, async () => { started(); await gate; });
  const bearer = await token();
  const first = post(app, bearer, rpc('get_booking_context')).then(response => response);
  await running;
  assert.equal((await post(app, bearer, rpc('get_booking_context'))).status, 429);
  release();
  assert.equal((await first).status, 200);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const timed = fixture(readMcpConfig({ ...env, MCP_REQUEST_TIMEOUT_MS: '30', MCP_MAX_CONCURRENT_REQUESTS: '1' }), () => pending);
  const timeout = await post(timed, bearer, rpc('get_booking_context'));
  assert.equal(timeout.status, 504);
  assert.match(timeout.body.message, /may still complete/);
  assert.equal((await post(timed, bearer, rpc('get_booking_context'))).status, 429);
  finish();
  assert.ok(events.some(event => event.code === 'request_timeout'));
});

test('official installed SDK client negotiates baseline and calls tools over real stateless HTTP', async () => {
  assert.equal(LATEST_PROTOCOL_VERSION, '2025-11-25');
  assert.deepEqual(SUPPORTED_PROTOCOL_VERSIONS, ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07']);
  const config: McpConfig = readMcpConfig(env);
  const app = fixture(config);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  config.allowedHosts.push(`127.0.0.1:${address.port}`);
  const client = new Client({ name: 'fixture-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${await token()}` } },
  });
  try {
    await client.connect(transport);
    assert.equal(transport.protocolVersion, '2025-11-25');
    assert.equal(transport.sessionId, undefined);
    const listed = await client.listTools();
    assert.ok(listed.tools.some(tool => tool.name === 'get_booking_context'));
    const result = await client.callTool({ name: 'get_booking_context', arguments: { locale: 'sv' } });
    assert.equal(result.isError, false);
    assert.equal((result.structuredContent as Record<string, unknown>)?.status, 'ready');
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
