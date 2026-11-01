import { randomUUID } from 'node:crypto';
import prisma from '../db/prisma';
import type { ActorContext } from '../domain/contracts';
import { addCalendarDays, localClock } from '../domain/time';
import { executeApplicationTool } from '../services/mcp-service';
import { isRecord } from '../services/operation-codec';
import { assertBookingTestDatabase } from './booking-test-database';

const actor: ActorContext = {
  userId: 'MCPDOMAIN', clientId: 'mcp-domain-integration', transport: 'mcp', isAdmin: false,
  permissions: ['carpool:read', 'carpool:bookings:write', 'carpool:trips:write'],
};
const carId = 'MCPDOMAIN';
const secondCarId = 'MCPDOMAIN2';
const today = localClock().date;
let destinationId: string;
let oldBookingId: string;

beforeAll(async () => {
  await assertBookingTestDatabase();
  await prisma.settings.upsert({
    where: { id: 'main' },
    create: { id: 'main', costPerKm: 1.5, timezone: 'Europe/Stockholm' },
    update: { costPerKm: 1.5, timezone: 'Europe/Stockholm', version: { increment: 1 } },
  });
  await prisma.user.create({ data: { id: actor.userId, email: 'mcp-domain@example.invalid' } });
  await prisma.car.create({ data: { id: carId, name: 'Vita fixture', active: true, order: 1 } });
  const destination = await prisma.destination.create({ data: { name: 'Laxa fixture', distance: 80 } });
  destinationId = destination.id;
  await prisma.trip.create({
    data: { carId, odo: 12320, distance: 1, cost: 1.5,
      byUserId: actor.userId, timestamp: new Date('2020-01-01T10:00:00Z') },
  });
  const parent = await prisma.dateCarBooking.create({ data: { carId, date: addCalendarDays(today, -1) } });
  const booking = await prisma.booking.create({
    data: { parentId: parent.id, startTime: 600, endTime: 720, distance: 25, byUserId: actor.userId,
      users: { create: { userId: actor.userId } } },
  });
  oldBookingId = booking.id;
});

afterAll(async () => {
  await prisma.operationAudit.deleteMany({ where: { actorId: actor.userId } });
  await prisma.operation.deleteMany({ where: { actorId: actor.userId } });
  await prisma.commandPreview.deleteMany({ where: { actorId: actor.userId } });
  await prisma.dateCarBooking.deleteMany({ where: { carId: { in: [carId, secondCarId] } } });
  await prisma.trip.deleteMany({ where: { carId: { in: [carId, secondCarId] } } });
  await prisma.car.deleteMany({ where: { id: { in: [carId, secondCarId] } } });
  if (destinationId) await prisma.destination.deleteMany({ where: { id: destinationId } });
  await prisma.user.deleteMany({ where: { id: actor.userId } });
  await prisma.$disconnect();
});

it('answers availability today without a destination, ranking or confirmation', async () => {
  const result = await executeApplicationTool(actor, 'find_available_cars', { date: today, carQuery: 'Vita fixture' });
  expect(result.status).toBe('ready');
  expect(result.issues).toEqual([]);
  expect(result.preview).toBeUndefined();
  const cars = isRecord(result.data) && Array.isArray(result.data.cars) ? result.data.cars : [];
  expect(cars).toHaveLength(1);
  expect(Object.keys(cars[0] as object).sort())
    .toEqual(['active', 'freeIntervals', 'id', 'name', 'order', 'timeAvailability']);
});

it('asks for a car instead of choosing one when the request names none', async () => {
  const preview = await executeApplicationTool(actor, 'preview_booking', {
    date: addCalendarDays(today, 5), startTime: 540, endTime: 720, distance: 600,
  });
  expect(preview.status).toBe('needs_input');
  expect(preview.issues.map(issue => issue.code)).toEqual(['CAR_REQUIRED']);
  expect(preview.preview).toBeUndefined();
  expect(await prisma.booking.count({ where: { parent: { date: addCalendarDays(today, 5) } } })).toBe(0);
});

it('books the stored round-trip distance tomorrow and recovers its persisted receipt', async () => {
  const tomorrow = addCalendarDays(today, 1);
  const preview = await executeApplicationTool(actor, 'preview_booking', {
    date: tomorrow, startTime: 1020, endTime: 1200, carQuery: 'Vita fixture',
    destinationQuery: 'Laxa fixture',
  });
  expect(preview.issues.filter(issue => issue.severity === 'blocker')).toEqual([]);
  expect(preview.status).toBe('ready');
  const idempotencyKey = randomUUID();
  const committed = await executeApplicationTool(actor, 'commit_booking', {
    previewId: preview.preview!.id, idempotencyKey, acknowledgementIds: preview.preview!.requiredAcknowledgementIds,
  });
  expect(committed.status).toBe('committed');
  expect(JSON.parse(JSON.stringify(committed))).toEqual(committed);
  const booking = await prisma.booking.findFirstOrThrow({
    where: { parent: { carId, date: tomorrow } }, include: { users: true },
  });
  expect(booking.distance).toBe(80);
  expect(booking.destinationId).toBe(destinationId);
  expect(booking.users.map(user => user.userId)).toEqual([actor.userId]);
  const recovered = await executeApplicationTool(actor, 'get_operation_result', { idempotencyKey });
  expect(recovered).toEqual(committed);
  expect(await executeApplicationTool(actor, 'commit_booking', {
    previewId: preview.preview!.id, idempotencyKey, acknowledgementIds: preview.preview!.requiredAcknowledgementIds,
  })).toEqual(committed);
});

it('logs final digits using a years-old baseline and the single eligible booking', async () => {
  const preview = await executeApplicationTool(actor, 'preview_trip_log', { carQuery: 'Vita fixture', finalDigits: '45' });
  expect(preview.issues.filter(issue => issue.severity === 'blocker')).toEqual([]);
  expect(preview.preview).toBeDefined();
  const committed = await executeApplicationTool(actor, 'commit_trip_log', {
    previewId: preview.preview!.id, idempotencyKey: randomUUID(),
    acknowledgementIds: preview.preview!.requiredAcknowledgementIds,
  });
  expect(committed.status).toBe('committed');
  expect(JSON.parse(JSON.stringify(committed))).toEqual(committed);
  expect(await executeApplicationTool(actor, 'get_operation_result', { operationId: committed.operation!.id }))
    .toEqual(committed);
  const trip = await prisma.trip.findFirstOrThrow({ where: { carId }, orderBy: { odo: 'desc' } });
  expect(trip.odo).toBe(12345);
  expect(trip.distance).toBe(25);
  expect(trip.cost).toBe(37.5);
  expect((await prisma.booking.findUniqueOrThrow({ where: { id: oldBookingId } })).logged).toBe(trip.id);
});

it('serializes a web/MCP race without switching the previewed car or creating overlapping bookings', async () => {
  const date = addCalendarDays(today, 2);
  const command = { carId, date, startTime: 1020, endTime: 1200, distance: 80 };
  const browser: ActorContext = { ...actor, clientId: 'web', transport: 'rest' };
  const { createPreview, commitPreview } = await import('../services/operation-service');
  const previews = await Promise.all([createPreview(actor, 'booking', command), createPreview(browser, 'booking', command)]);
  expect(previews.map(preview => preview.status)).toEqual(['ready', 'ready']);
  const results = await Promise.all([
    commitPreview(actor, 'booking', previews[0].preview!.id, randomUUID(), []),
    commitPreview(browser, 'booking', previews[1].preview!.id, randomUUID(), []),
  ]);
  expect(results.filter(result => result.status === 'committed')).toHaveLength(1);
  expect(results.filter(result => result.issues.some(issue => issue.code === 'STALE_PREVIEW'))).toHaveLength(1);
  expect(await prisma.booking.count({ where: { parent: { date, carId } } })).toBe(1);
});

it('offers options instead of guessing when a car query matches no exact name', async () => {
  await prisma.car.create({ data: { id: secondCarId, name: 'Vita fixture II', active: true, order: 2 } });
  const result = await executeApplicationTool(actor, 'preview_booking', {
    date: addCalendarDays(today, 3), startTime: 540, endTime: 720, carQuery: 'Vita', distance: 10,
  });
  expect(result.status).toBe('needs_input');
  expect(result.issues.map(issue => issue.code)).toEqual(['CAR_NOT_FOUND']);
  expect(isRecord(result.data) && Array.isArray(result.data.options) ? result.data.options.length : 0).toBe(2);
});
