import type { Prisma } from '../generated/prisma/client';
import type { ActorContext } from '../domain/contracts';
import { domainIssue } from '../domain/contracts';
import type { BookingEvaluation } from '../services/booking-service';
import prisma from '../db/prisma';
import { assertBookingTestDatabase } from './booking-test-database';

jest.mock('../services/booking-service', () => ({ evaluateBooking: jest.fn(), executeBooking: jest.fn() }));
jest.mock('../services/trip-service', () => ({ evaluateTrip: jest.fn(), executeTrip: jest.fn() }));

import { evaluateBooking, executeBooking } from '../services/booking-service';
import { createPreview, commitPreview, getOperationResult } from '../services/operation-service';
import { pruneOperations } from '../scripts/prune-operations';

const actor: ActorContext = {
  userId: 'OPTEST', clientId: 'operations-integration', transport: 'mcp',
  permissions: ['carpool:read', 'carpool:bookings:write'], isAdmin: false,
};
const command = { carId: 'OPTEST', distance: 25 };
let confirmation = false;
let notificationFails = false;
let executionFails = false;

beforeAll(async () => {
  await assertBookingTestDatabase();
  await prisma.user.upsert({
    where: { id: actor.userId },
    create: { id: actor.userId, email: 'operations-test@example.invalid' }, update: { active: true },
  });
  await prisma.car.upsert({
    where: { id: 'OPTEST' }, create: { id: 'OPTEST', name: 'Operations fixture' }, update: {},
  });
});

beforeEach(async () => {
  confirmation = false;
  notificationFails = false;
  executionFails = false;
  await prisma.operationAudit.deleteMany({ where: { actorId: actor.userId } });
  await prisma.operation.deleteMany({ where: { actorId: actor.userId } });
  await prisma.commandPreview.deleteMany({ where: { actorId: actor.userId } });
  await prisma.trip.deleteMany({ where: { carId: 'OPTEST' } });
  jest.mocked(evaluateBooking).mockImplementation(async (tx: Prisma.TransactionClient, _actor, input): Promise<BookingEvaluation> => {
    const car = await tx.car.findUniqueOrThrow({ where: { id: 'OPTEST' } });
    return {
      command: input, carIds: ['OPTEST'], fingerprint: { version: car.version }, assumptions: [],
      dependencies: { carVersion: car.version },
      data: input, issues: confirmation ? [domainIssue('COMMENT_CONFIRMATION', 'Kommentaren behöver bekräftas.',
        'Bekräfta kommentaren.', 'confirmation')] : [],
    } as unknown as BookingEvaluation;
  });
  jest.mocked(executeBooking).mockImplementation(async (tx: Prisma.TransactionClient) => {
    const trip = await tx.trip.create({
      data: { carId: 'OPTEST', odo: 125, distance: 25, cost: 25, byUserId: actor.userId },
    });
    if (executionFails) throw new Error('Injected transaction failure');
    await tx.car.update({ where: { id: 'OPTEST' }, data: { version: { increment: 1 } } });
    return {
      data: { tripId: trip.id, odo: trip.odo, distance: trip.distance, cost: trip.cost },
      resourceIds: [trip.id],
      afterCommit: () => { if (notificationFails) throw new Error('Injected notification failure'); },
    };
  });
});

afterAll(async () => {
  await prisma.operationAudit.deleteMany({ where: { actorId: actor.userId } });
  await prisma.operation.deleteMany({ where: { actorId: actor.userId } });
  await prisma.commandPreview.deleteMany({ where: { actorId: actor.userId } });
  await prisma.trip.deleteMany({ where: { carId: 'OPTEST' } });
  await prisma.car.delete({ where: { id: 'OPTEST' } });
  await prisma.user.delete({ where: { id: actor.userId } });
  await prisma.$disconnect();
});

it('serializes concurrent identical retries and recovers the exact durable receipt', async () => {
  const preview = await createPreview(actor, 'booking', command);
  expect(preview.status).toBe('ready');
  const id = preview.preview!.id;
  const results = await Promise.all(Array.from({ length: 4 }, () =>
    commitPreview(actor, 'booking', id, 'same-key-0001', [])));
  expect(results.every(result => result.status === 'committed')).toBe(true);
  expect(results.every(result => result.operation!.id === results[0].operation!.id)).toBe(true);
  expect(await prisma.trip.count({ where: { carId: 'OPTEST' } })).toBe(1);
  expect(await getOperationResult(actor, { idempotencyKey: 'same-key-0001' })).toEqual(results[0]);
  expect(await getOperationResult(actor, { operationId: results[0].operation!.id })).toEqual(results[0]);
  expect(await commitPreview(actor, 'booking', id, 'different-key-0001', [])).toEqual(results[0]);
});

it('rejects same-key/different-payload without creating a second resource', async () => {
  const first = await createPreview(actor, 'booking', command);
  await commitPreview(actor, 'booking', first.preview!.id, 'payload-key-0001', []);
  const second = await createPreview(actor, 'booking', { ...command, distance: 30 });
  const conflict = await commitPreview(actor, 'booking', second.preview!.id, 'payload-key-0001', []);
  expect(conflict.issues[0].code).toBe('IDEMPOTENCY_CONFLICT');
  expect(await prisma.trip.count({ where: { carId: 'OPTEST' } })).toBe(1);
});

it('binds acknowledgement IDs to current preview context and writes nothing without them', async () => {
  confirmation = true;
  const preview = await createPreview(actor, 'booking', command);
  expect(preview.status).toBe('needs_confirmation');
  const anotherPreview = await createPreview(actor, 'booking', command);
  expect(anotherPreview.preview!.requiredAcknowledgementIds).not.toEqual(preview.preview!.requiredAcknowledgementIds);
  expect((await commitPreview(actor, 'booking', preview.preview!.id, 'warning-key-0001', [])).status)
    .toBe('needs_confirmation');
  expect(await prisma.trip.count({ where: { carId: 'OPTEST' } })).toBe(0);
  const committed = await commitPreview(actor, 'booking', preview.preview!.id, 'warning-key-0001',
    preview.preview!.requiredAcknowledgementIds);
  expect(committed.status).toBe('committed');
});

it('persists stale and expired outcomes and never changes the previewed command', async () => {
  const preview = await createPreview(actor, 'booking', command);
  await prisma.car.update({ where: { id: 'OPTEST' }, data: { version: { increment: 1 } } });
  const stale = await commitPreview(actor, 'booking', preview.preview!.id, 'stale-key-0001', []);
  expect(stale.issues[0].code).toBe('STALE_PREVIEW');
  expect(await getOperationResult(actor, { idempotencyKey: 'stale-key-0001' })).toEqual(stale);
  const expired = await createPreview(actor, 'booking', command);
  await prisma.commandPreview.update({ where: { id: expired.preview!.id }, data: { expiresAt: new Date(0) } });
  expect((await commitPreview(actor, 'booking', expired.preview!.id, 'expired-key-0001', [])).issues[0].code)
    .toBe('PREVIEW_EXPIRED');
  expect(await prisma.trip.count({ where: { carId: 'OPTEST' } })).toBe(0);
});

it('isolates previews and receipts by both local actor and client', async () => {
  const preview = await createPreview(actor, 'booking', command);
  const otherClient = { ...actor, clientId: 'another-client' };
  expect((await commitPreview(otherClient, 'booking', preview.preview!.id, 'isolation-key-0001', [])).issues[0].code)
    .toBe('PREVIEW_NOT_FOUND');
  const committed = await commitPreview(actor, 'booking', preview.preview!.id, 'isolation-key-0001', []);
  expect((await getOperationResult(otherClient, { operationId: committed.operation!.id })).issues[0].code)
    .toBe('OPERATION_NOT_FOUND');
});

it('rolls back domain, audit and receipt together, but preserves commit after SSE failure', async () => {
  const preview = await createPreview(actor, 'booking', command);
  executionFails = true;
  await expect(commitPreview(actor, 'booking', preview.preview!.id, 'atomic-key-0001', []))
    .rejects.toThrow('Injected transaction failure');
  expect(await prisma.trip.count({ where: { carId: 'OPTEST' } })).toBe(0);
  expect(await prisma.operation.count({ where: { actorId: actor.userId } })).toBe(0);
  executionFails = false;
  notificationFails = true;
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect((await commitPreview(actor, 'booking', preview.preview!.id, 'atomic-key-0001', [])).status).toBe('committed');
    expect(errorLog).toHaveBeenCalled();
  } finally {
    errorLog.mockRestore();
  }
  expect(await prisma.trip.count({ where: { carId: 'OPTEST' } })).toBe(1);
  expect(await prisma.operationAudit.count({ where: { actorId: actor.userId } })).toBe(1);
});

it('prunes retained receipts without allowing a delayed old preview to execute again', async () => {
  const preview = await createPreview(actor, 'booking', command);
  const committed = await commitPreview(actor, 'booking', preview.preview!.id, 'retention-key-0001', []);
  const old = new Date(Date.now() - 91 * 86_400_000);
  await prisma.commandPreview.update({
    where: { id: preview.preview!.id }, data: { createdAt: old, expiresAt: old },
  });
  await prisma.operation.update({ where: { id: committed.operation!.id }, data: { createdAt: old } });
  expect(await pruneOperations()).toBe(1);
  expect((await getOperationResult(actor, { idempotencyKey: 'retention-key-0001' })).issues[0].code)
    .toBe('OPERATION_NOT_FOUND');
  expect((await commitPreview(actor, 'booking', preview.preview!.id, 'retention-key-0001', [])).issues[0].code)
    .toBe('PREVIEW_NOT_FOUND');
  expect(await prisma.trip.count({ where: { carId: 'OPTEST' } })).toBe(1);
});

it('limits each retention action to exactly 500 expired records', async () => {
  const old = new Date(Date.now() - 91 * 86_400_000);
  await prisma.commandPreview.createMany({ data: Array.from({ length: 501 }, () => ({
    actorId: actor.userId, clientId: actor.clientId, kind: 'booking', command: {},
    contextHash: 'expired-fixture', acknowledgementIds: [], createdAt: old, expiresAt: old,
  })) });
  expect(await pruneOperations()).toBe(500);
  expect(await prisma.commandPreview.count({ where: { actorId: actor.userId } })).toBe(1);
  expect(await pruneOperations()).toBe(1);
  await expect(pruneOperations(new Date(), 29)).rejects.toThrow('between 30 and 3650');
});
