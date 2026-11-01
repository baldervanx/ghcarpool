import { randomUUID } from 'node:crypto';
import prisma from '../db/prisma';
import type { ActorContext } from '../domain/contracts';
import { addCalendarDays, DEFAULT_TIMEZONE, localClock } from '../domain/time';
import { evaluateBooking } from '../services/booking-service';
import { evaluateTripLog } from '../services/trip-service';
import { commitPreview, createPreview, getOperationResult } from '../services/operation-service';
import { assertBookingTestDatabase } from './booking-test-database';
import { createTestCar, createTestDestination, createTestUser } from './helpers';

let actor: ActorContext;
let carId: string;
let destinationId: string;
let settingsBefore: Awaited<ReturnType<typeof prisma.settings.findUnique>>;

beforeAll(async () => {
  await assertBookingTestDatabase();
  settingsBefore = await prisma.settings.findUnique({ where: { id: 'main' } });
  await prisma.settings.upsert({
    where: { id: 'main' },
    create: { id: 'main', costPerKm: 1.5, timezone: 'Europe/Stockholm' },
    update: { costPerKm: 1.5, timezone: 'Europe/Stockholm' },
  });
  const { user } = await createTestUser();
  actor = {
    userId: user.id, clientId: `guarantees-${randomUUID()}`, transport: 'mcp', isAdmin: false,
    permissions: ['carpool:read', 'carpool:bookings:write', 'carpool:trips:write'],
  };
  carId = (await createTestCar()).id;
  destinationId = (await createTestDestination()).id;
  await prisma.trip.create({
    data: { carId, odo: 1000, distance: 1, cost: 1.5, byUserId: actor.userId },
  });
});

afterAll(async () => {
  if (actor) {
    await prisma.operationAudit.deleteMany({ where: { actorId: actor.userId } });
    await prisma.operation.deleteMany({ where: { actorId: actor.userId } });
    await prisma.commandPreview.deleteMany({ where: { actorId: actor.userId } });
    await prisma.dateCarBooking.deleteMany({ where: { carId } });
    await prisma.trip.deleteMany({ where: { carId } });
    await prisma.car.deleteMany({ where: { id: carId } });
    await prisma.destination.deleteMany({ where: { id: destinationId } });
    await prisma.user.deleteMany({ where: { id: actor.userId } });
  }
  if (settingsBefore) {
    await prisma.settings.update({
      where: { id: 'main' },
      data: { costPerKm: settingsBefore.costPerKm, timezone: settingsBefore.timezone, version: settingsBefore.version },
    });
  } else {
    await prisma.settings.deleteMany({ where: { id: 'main' } });
  }
  await prisma.$disconnect();
});

function command() {
  return {
    carId, destinationId, date: addCalendarDays(localClock().date, 20),
    startTime: 540, endTime: 600,
  };
}

it.each(['car', 'settings', 'destination'] as const)(
  'refuses a commit after the %s version changes',
  async resource => {
    const preview = await createPreview(actor, 'booking', command());
    expect(preview.status).toBe('ready');
    if (resource === 'car') {
      await prisma.car.update({ where: { id: carId }, data: { version: { increment: 1 } } });
    } else if (resource === 'settings') {
      await prisma.settings.update({ where: { id: 'main' }, data: { version: { increment: 1 } } });
    } else {
      await prisma.destination.update({ where: { id: destinationId }, data: { version: { increment: 1 } } });
    }
    const result = await commitPreview(actor, 'booking', preview.preview!.id, randomUUID(), []);
    expect(result.status).toBe('rejected');
    expect(result.issues.map(issue => issue.code)).toContain('STALE_PREVIEW');
    expect(await prisma.booking.count({ where: { parent: { carId } } })).toBe(0);
  },
);

it('rejects inactive users in booking and trip evaluation', async () => {
  await prisma.user.update({ where: { id: actor.userId }, data: { active: false } });
  try {
    const booking = await prisma.$transaction(tx => evaluateBooking(tx, actor, command()));
    expect(booking.issues.map(issue => issue.code)).toContain('UNKNOWN_USERS');
    await expect(prisma.$transaction(tx => evaluateTripLog(tx, actor, { carId, odo: 1010 })))
      .rejects.toMatchObject({ code: 'ACTOR_NOT_FOUND' });
    for (const kind of ['booking', 'trip'] as const) {
      const result = await createPreview(actor, kind, kind === 'booking' ? command() : { carId, odo: 1010 });
      expect(result.status).toBe('rejected');
      expect(result.issues.map(issue => issue.code)).toEqual(['FORBIDDEN']);
    }
  } finally {
    await prisma.user.update({ where: { id: actor.userId }, data: { active: true } });
  }
});

it('rejects inactive cars in booking and trip evaluation', async () => {
  await prisma.car.update({ where: { id: carId }, data: { active: false } });
  try {
    const booking = await prisma.$transaction(tx => evaluateBooking(tx, actor, command()));
    const trip = await prisma.$transaction(tx => evaluateTripLog(tx, actor, { carId, odo: 1010 }));
    expect(booking.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'CAR_INACTIVE', severity: 'blocker' })]));
    expect(trip.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'CAR_INACTIVE', severity: 'blocker' })]));
  } finally {
    await prisma.car.update({ where: { id: carId }, data: { active: true } });
  }
});

it.each([['America/New_York', 'America/New_York'], [null, DEFAULT_TIMEZONE]])(
  'uses settings timezone %s in operation responses, falling back when unset',
  async (configured, expected) => {
    await prisma.settings.update({ where: { id: 'main' }, data: { timezone: configured } });
    const invalid = await commitPreview(actor, 'booking', '', 'invalid', []);
    expect(invalid.issues[0].code).toBe('INVALID_COMMIT');
    expect(invalid.timezone).toBe(expected);
    const invalidTrip = await createPreview(actor, 'trip', { carId, odo: -1 });
    expect(invalidTrip.status).toBe('needs_input');
    expect(invalidTrip.timezone).toBe(expected);
    const missing = await getOperationResult(actor, { operationId: 'missing' });
    expect(missing.issues[0].code).toBe('OPERATION_NOT_FOUND');
    expect(missing.timezone).toBe(expected);
    const stalePreview = await createPreview(actor, 'booking', command());
    await prisma.car.update({ where: { id: carId }, data: { version: { increment: 1 } } });
    const stale = await commitPreview(actor, 'booking', stalePreview.preview!.id, randomUUID(), []);
    expect(stale.issues[0].code).toBe('STALE_PREVIEW');
    expect(stale.timezone).toBe(expected);
    expect(await getOperationResult(actor, { operationId: stale.operation!.id })).toEqual(stale);
    const preview = await createPreview(actor, 'booking', {
      ...command(), date: addCalendarDays(localClock().date, configured ? 21 : 22),
    });
    expect(preview.status).toBe('ready');
    expect(preview.timezone).toBe(expected);
    const result = await commitPreview(actor, 'booking', preview.preview!.id, randomUUID(), []);
    expect(result.status).toBe('committed');
    expect(result.timezone).toBe(expected);
  },
);
