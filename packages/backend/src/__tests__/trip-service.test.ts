import prisma from '../db/prisma';
import { TripDomainError, type TripActorContext } from '../domain/trip';
import { addCalendarDays, localClock } from '../domain/time';
import { evaluateTripLog, getTripLoggingContext, requireTripActor } from '../services/trip-service';
import { assertBookingTestDatabase } from './booking-test-database';

const actor: TripActorContext = {
  userId: 'TSVC', clientId: 'trip-service-test', transport: 'mcp', isAdmin: false,
  permissions: ['carpool:read', 'carpool:trips:write'],
};
const carId = 'TSVCCAR';
const freshCarId = 'TSVCNEW';
const today = localClock().date;
let startedBookingId: string;
let futureBookingId: string;

beforeAll(async () => {
  await assertBookingTestDatabase();
  await prisma.settings.upsert({
    where: { id: 'main' },
    create: { id: 'main', costPerKm: 1.5, timezone: 'Europe/Stockholm' },
    update: { costPerKm: 1.5, timezone: 'Europe/Stockholm' },
  });
  await prisma.user.create({ data: { id: actor.userId, email: 'trip-service@example.invalid' } });
  await prisma.car.create({ data: { id: carId, name: 'Trip car', active: true } });
  await prisma.car.create({ data: { id: freshCarId, name: 'Trip car without log', active: true } });
  await prisma.trip.create({
    data: { carId, odo: 50000, distance: 1, cost: 1.5, byUserId: actor.userId,
      timestamp: new Date('2020-01-01T10:00:00Z') },
  });
  const startedParent = await prisma.dateCarBooking.create({ data: { carId, date: addCalendarDays(today, -2) } });
  startedBookingId = (await prisma.booking.create({
    data: { parentId: startedParent.id, startTime: 480, endTime: 600, distance: 30, byUserId: actor.userId,
      users: { create: { userId: actor.userId } } },
  })).id;
  const futureParent = await prisma.dateCarBooking.create({ data: { carId, date: addCalendarDays(today, 3) } });
  futureBookingId = (await prisma.booking.create({
    data: { parentId: futureParent.id, startTime: 480, endTime: 600, distance: 30, byUserId: actor.userId,
      users: { create: { userId: actor.userId } } },
  })).id;
});

afterAll(async () => {
  await prisma.dateCarBooking.deleteMany({ where: { carId: { in: [carId, freshCarId] } } });
  await prisma.trip.deleteMany({ where: { carId: { in: [carId, freshCarId] } } });
  await prisma.car.deleteMany({ where: { id: { in: [carId, freshCarId] } } });
  await prisma.user.deleteMany({ where: { id: actor.userId } });
  await prisma.$disconnect();
});

describe('getTripLoggingContext', () => {
  it('suggests the single started booking and reports the odometer baseline', async () => {
    const context = await prisma.$transaction(tx => getTripLoggingContext(tx, actor, carId));
    expect(context.timezone).toBe('Europe/Stockholm');
    expect(context.suggestedBookingId).toBe(startedBookingId);
    expect(context.requiresBookingChoice).toBe(false);
    expect(context.requiresInitialization).toBe(false);
    expect(context.latestTrip?.odo).toBe(50000);
    expect(context.eligibleBookings.map(booking => booking.id)).toEqual([startedBookingId]);
  });

  it('warns about an unlogged predecessor when several bookings are eligible', async () => {
    const otherId = 'TSVCOTHER';
    const preCarId = 'TSVCPRE';
    await prisma.user.create({ data: { id: otherId, email: 'trip-service-other@example.invalid' } });
    await prisma.car.create({ data: { id: preCarId, name: 'Predecessor car', active: true } });
    await prisma.trip.create({
      data: { carId: preCarId, odo: 1000, distance: 1, cost: 1.5, byUserId: actor.userId,
        timestamp: new Date('2020-01-01T10:00:00Z') },
    });
    const earlier = await prisma.dateCarBooking.create({ data: { carId: preCarId, date: addCalendarDays(today, -3) } });
    await prisma.booking.create({
      data: { parentId: earlier.id, startTime: 480, endTime: 540, distance: 10, byUserId: otherId,
        users: { create: { userId: otherId } } },
    });
    const later = await prisma.dateCarBooking.create({ data: { carId: preCarId, date: addCalendarDays(today, -2) } });
    const latestId = (await prisma.booking.create({
      data: { parentId: later.id, startTime: 480, endTime: 540, distance: 10, byUserId: actor.userId,
        users: { create: { userId: actor.userId } } },
    })).id;
    try {
      const context = await prisma.$transaction(tx => getTripLoggingContext(tx, actor, preCarId));
      expect(context.requiresBookingChoice).toBe(true);
      expect(context.eligibleBookingsTotal).toBe(2);
      expect(context.issues.map(issue => issue.code)).toContain('PREDECESSOR_NOT_LOGGED');
      const explicit = await prisma.$transaction(tx => getTripLoggingContext(tx, actor, preCarId, latestId));
      expect(explicit.suggestedBookingId).toBe(latestId);
      expect(explicit.issues.map(issue => issue.code)).toContain('PREDECESSOR_NOT_LOGGED');
    } finally {
      await prisma.dateCarBooking.deleteMany({ where: { carId: preCarId } });
      await prisma.trip.deleteMany({ where: { carId: preCarId } });
      await prisma.car.deleteMany({ where: { id: preCarId } });
      await prisma.user.deleteMany({ where: { id: otherId } });
    }
  });

  it('still warns about an unlogged predecessor the actor took part in', async () => {
    const ownCarId = 'TSVCOWN';
    await prisma.car.create({ data: { id: ownCarId, name: 'Own predecessor car', active: true } });
    await prisma.trip.create({
      data: { carId: ownCarId, odo: 2000, distance: 1, cost: 1.5, byUserId: actor.userId,
        timestamp: new Date('2020-01-01T10:00:00Z') },
    });
    const earlier = await prisma.dateCarBooking.create({ data: { carId: ownCarId, date: addCalendarDays(today, -3) } });
    const earlierId = (await prisma.booking.create({
      data: { parentId: earlier.id, startTime: 480, endTime: 540, distance: 10, byUserId: actor.userId,
        users: { create: { userId: actor.userId } } },
    })).id;
    const later = await prisma.dateCarBooking.create({ data: { carId: ownCarId, date: addCalendarDays(today, -2) } });
    await prisma.booking.create({
      data: { parentId: later.id, startTime: 480, endTime: 540, distance: 10, byUserId: actor.userId,
        users: { create: { userId: actor.userId } } },
    });
    try {
      const context = await prisma.$transaction(tx => getTripLoggingContext(tx, actor, ownCarId));
      const warning = context.issues.find(issue => issue.code === 'PREDECESSOR_NOT_LOGGED');
      expect(warning?.severity).toBe('advisory');
      expect(warning?.parameters).toMatchObject({ bookingId: earlierId, participation: 'own' });
    } finally {
      await prisma.dateCarBooking.deleteMany({ where: { carId: ownCarId } });
      await prisma.trip.deleteMany({ where: { carId: ownCarId } });
      await prisma.car.deleteMany({ where: { id: ownCarId } });
    }
  });

  it('requires an explicit odometer initialization for a car without trips', async () => {
    const context = await prisma.$transaction(tx => getTripLoggingContext(tx, actor, freshCarId));
    expect(context.requiresInitialization).toBe(true);
    expect(context.issues.map(issue => issue.code)).toContain('ODOMETER_INITIALIZATION_REQUIRED');
  });

  it('rejects a missing or malformed car instead of guessing', async () => {
    await expect(prisma.$transaction(tx => getTripLoggingContext(tx, actor, 'NO_SUCH_CAR')))
      .rejects.toMatchObject({ code: 'CAR_NOT_FOUND' });
    await expect(prisma.$transaction(tx => getTripLoggingContext(tx, actor, '')))
      .rejects.toBeInstanceOf(TripDomainError);
  });
});

describe('evaluateTripLog', () => {
  it('rejects an incomplete multi-day series in the operations flow', async () => {
    const seriesId = 'TSVCINCOMPLETE';
    const start = addCalendarDays(today, -7);
    const end = addCalendarDays(today, -5);
    await prisma.recurrence.create({
      data: { id: seriesId, isMultiDay: true, recurringStartDate: start, recurringEndDate: end, recurringDays: [] },
    });
    const first = await prisma.dateCarBooking.create({ data: { carId, date: start } });
    const last = await prisma.dateCarBooking.create({ data: { carId, date: end } });
    const firstBooking = await prisma.booking.create({
      data: { parentId: first.id, recurrenceId: seriesId, startTime: 480, endTime: 1440, byUserId: actor.userId,
        users: { create: { userId: actor.userId } } },
    });
    await prisma.booking.create({
      data: { parentId: last.id, recurrenceId: seriesId, startTime: 0, endTime: 600, byUserId: actor.userId,
        users: { create: { userId: actor.userId } } },
    });
    try {
      await expect(prisma.$transaction(tx =>
        evaluateTripLog(tx, actor, { carId, bookingId: firstBooking.id, odo: 50040 })))
        .rejects.toMatchObject({ code: 'INVALID_RECURRENCE', httpStatus: 409 });
    } finally {
      await prisma.dateCarBooking.deleteMany({ where: { id: { in: [first.id, last.id] } } });
      await prisma.recurrence.delete({ where: { id: seriesId } });
    }
  });

  it('computes odometer, distance and cost from final digits and the linked booking', async () => {
    const evaluation = await prisma.$transaction(tx =>
      evaluateTripLog(tx, actor, { carId, bookingId: startedBookingId, finalDigits: '30' }));
    expect(evaluation.issues.filter(issue => issue.severity === 'blocker')).toEqual([]);
    expect(evaluation.data.odo).toBe(50030);
    expect(evaluation.data.distance).toBe(30);
    expect(evaluation.data.cost).toBe(45);
    expect(evaluation.data.userIds).toEqual([actor.userId]);
    expect(evaluation.status).toBe('ready');
  });

  it('refuses to log a booking that has not started yet', async () => {
    const evaluation = await prisma.$transaction(tx =>
      evaluateTripLog(tx, actor, { carId, bookingId: futureBookingId, odo: 50040 }));
    expect(evaluation.issues.map(issue => issue.code)).toContain('BOOKING_NOT_STARTED');
    expect(evaluation.status).toBe('needs_input');
  });

  it('refuses an already logged booking and a booking from another car', async () => {
    const trip = await prisma.trip.create({
      data: { carId, odo: 50100, distance: 100, cost: 150, byUserId: actor.userId },
    });
    await prisma.booking.update({ where: { id: futureBookingId }, data: { logged: trip.id } });
    await expect(prisma.$transaction(tx =>
      evaluateTripLog(tx, actor, { carId, bookingId: futureBookingId, odo: 50200 })))
      .rejects.toMatchObject({ code: 'ALREADY_LOGGED' });
    await expect(prisma.$transaction(tx =>
      evaluateTripLog(tx, actor, { carId: freshCarId, bookingId: startedBookingId, odo: 10 })))
      .rejects.toMatchObject({ code: 'BOOKING_NOT_FOUND' });
    await prisma.booking.update({ where: { id: futureBookingId }, data: { logged: null } });
    await prisma.trip.delete({ where: { id: trip.id } });
  });

  it('rejects unknown command fields', async () => {
    await expect(prisma.$transaction(tx =>
      evaluateTripLog(tx, actor, { carId, odo: 50040, cost: 1 } as never)))
      .rejects.toBeInstanceOf(TripDomainError);
  });
});

describe('requireTripActor', () => {
  it('requires the trip write scope for MCP actors', async () => {
    await expect(prisma.$transaction(tx =>
      requireTripActor(tx, { ...actor, permissions: ['carpool:read'] })))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
    await expect(prisma.$transaction(tx => requireTripActor(tx, { ...actor, userId: 'NOBODY' })))
      .rejects.toMatchObject({ code: 'ACTOR_NOT_FOUND' });
  });
});
