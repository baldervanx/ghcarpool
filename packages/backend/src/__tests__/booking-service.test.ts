import prisma from '../db/prisma';
import type { ActorContext } from '../domain/contracts';
import { addCalendarDays, localClock } from '../domain/time';
import {
  buildSegments, evaluateBooking, executeBooking, MAX_MULTI_DAY_SPAN, validateBookingCommand,
} from '../services/booking-service';
import { assertBookingTestDatabase } from './booking-test-database';

const actor: ActorContext = {
  userId: 'BSVC', clientId: 'booking-service-test', transport: 'mcp', isAdmin: false,
  permissions: ['carpool:read', 'carpool:bookings:write'],
};
const carId = 'BSVCCAR';
const inactiveCarId = 'BSVCOFF';
const today = localClock().date;
let destinationId: string;

beforeAll(async () => {
  await assertBookingTestDatabase();
  await prisma.settings.upsert({
    where: { id: 'main' },
    create: { id: 'main', costPerKm: 1.5, timezone: 'Europe/Stockholm' },
    update: { costPerKm: 1.5, timezone: 'Europe/Stockholm' },
  });
  await prisma.user.create({ data: { id: actor.userId, email: 'booking-service@example.invalid' } });
  await prisma.car.create({ data: { id: carId, name: 'Service car', active: true } });
  await prisma.car.create({ data: { id: inactiveCarId, name: 'Service car off', active: false } });
  const destination = await prisma.destination.create({ data: { name: 'Service destination', distance: 64 } });
  destinationId = destination.id;
});

afterAll(async () => {
  await prisma.dateCarBooking.deleteMany({ where: { carId: { in: [carId, inactiveCarId] } } });
  await prisma.car.deleteMany({ where: { id: { in: [carId, inactiveCarId] } } });
  await prisma.destination.deleteMany({ where: { id: destinationId } });
  await prisma.user.deleteMany({ where: { id: actor.userId } });
  await prisma.$disconnect();
});

const baseCommand = (overrides: Record<string, unknown> = {}) => ({
  date: addCalendarDays(today, 7), carId, startTime: 540, endTime: 720, ...overrides,
});

describe('validateBookingCommand', () => {
  it('defaults the actor as sole participant and derives distance from a new destination', () => {
    const { command, issues } = validateBookingCommand(
      baseCommand({ newDestination: { name: ' Ny plats ', distance: 42 } }), actor.userId);
    expect(issues).toEqual([]);
    expect(command?.userIds).toEqual([actor.userId]);
    expect(command?.participantsDefaulted).toBe(true);
    expect(command?.distance).toBe(42);
    expect(command?.newDestination).toEqual({ name: 'Ny plats', distance: 42 });
  });

  it('refuses web-only series fields and unknown fields separately', () => {
    const issues = validateBookingCommand(
      baseCommand({ recurrenceId: 'abc', nonsense: 1 }), actor.userId).issues;
    expect(issues.map(issue => issue.code).sort()).toEqual(['UNKNOWN_FIELD', 'WEB_ONLY_OPERATION']);
    expect(issues.every(issue => issue.severity === 'blocker')).toBe(true);
  });

  it('requires exactly one destination reference and a consistent distance', () => {
    const codes = validateBookingCommand(baseCommand({
      destinationId: 'a', destinationName: 'b', newDestination: { name: 'c', distance: 10 }, distance: 20,
    }), actor.userId).issues.map(issue => issue.field);
    expect(codes).toContain('destinationId');
    expect(codes).toContain('distance');
  });

  it('rejects impossible minute ranges', () => {
    expect(validateBookingCommand(baseCommand({ startTime: 720, endTime: 720 }), actor.userId).issues)
      .toHaveLength(1);
    expect(validateBookingCommand(baseCommand({ startTime: 0, endTime: 1441 }), actor.userId).issues)
      .toHaveLength(1);
    expect(validateBookingCommand(baseCommand({ startTime: 0, endTime: 1440 }), actor.userId).issues)
      .toEqual([]);
  });
});

describe('evaluateBooking', () => {
  it('resolves a destination by name and adopts its stored round-trip distance', async () => {
    const evaluation = await prisma.$transaction(tx =>
      evaluateBooking(tx, actor, baseCommand({ destinationName: 'service destination' })));
    expect(evaluation.issues).toEqual([]);
    expect(evaluation.command.destinationId).toBe(destinationId);
    expect(evaluation.command.destinationName).toBeUndefined();
    expect(evaluation.command.distance).toBe(64);
    expect(evaluation.dependencies).toMatchObject({ carId, destinationId, settingsCostPerKm: 1.5 });
  });

  it('blocks a booking that overlaps an existing one on the same car and date', async () => {
    const date = addCalendarDays(today, 8);
    const parent = await prisma.dateCarBooking.create({ data: { carId, date } });
    await prisma.booking.create({
      data: { parentId: parent.id, startTime: 600, endTime: 720, distance: 10, byUserId: actor.userId },
    });
    const evaluation = await prisma.$transaction(tx =>
      evaluateBooking(tx, actor, baseCommand({ date, startTime: 660, endTime: 780 })));
    expect(evaluation.issues.map(issue => issue.code)).toEqual(['BOOKING_OVERLAP']);
  });

  it('blocks an inactive car and an unknown participant', async () => {
    const evaluation = await prisma.$transaction(tx =>
      evaluateBooking(tx, actor, baseCommand({ carId: inactiveCarId, userIds: [actor.userId, 'MISSING'] })));
    expect(evaluation.issues.map(issue => issue.code).sort()).toEqual(['CAR_INACTIVE', 'UNKNOWN_USERS']);
  });

  it('reports an unknown destination with selectable choices instead of inventing one', async () => {
    const evaluation = await prisma.$transaction(tx =>
      evaluateBooking(tx, actor, baseCommand({ destinationName: 'finns inte' })));
    expect(evaluation.issues.map(issue => issue.code)).toEqual(['UNKNOWN_DESTINATION']);
    expect(evaluation.issues[0].parameters.choices).toBe('[]');
  });
});

describe('multi-day bookings', () => {
  const multiDay = (overrides: Record<string, unknown> = {}) => ({
    carId, startDate: addCalendarDays(today, 40), endDate: addCalendarDays(today, 42),
    startTime: 540, endTime: 720, destinationId, ...overrides,
  });
  const createdRecurrenceIds: string[] = [];

  afterAll(async () => {
    await prisma.dateCarBooking.deleteMany({
      where: { carId, date: { gte: addCalendarDays(today, 30), lte: addCalendarDays(today, 60) } },
    });
    await prisma.recurrence.deleteMany({ where: { id: { in: createdRecurrenceIds } } });
  });

  describe('validateBookingCommand', () => {
    it('accepts spans from 2 to the maximum number of days', () => {
      const start = addCalendarDays(today, 40);
      expect(validateBookingCommand(multiDay(), actor.userId).issues).toEqual([]);
      expect(validateBookingCommand(multiDay({
        startDate: start, endDate: addCalendarDays(start, MAX_MULTI_DAY_SPAN - 1),
      }), actor.userId).issues).toEqual([]);
    });

    it('rejects a span of one day or fewer and a span above the maximum', () => {
      const start = addCalendarDays(today, 40);
      const single = validateBookingCommand(multiDay({ endDate: start }), actor.userId).issues;
      expect(single.map(issue => issue.field)).toEqual(['endDate']);
      const tooLong = validateBookingCommand(multiDay({
        startDate: start, endDate: addCalendarDays(start, MAX_MULTI_DAY_SPAN),
      }), actor.userId).issues;
      expect(tooLong.map(issue => issue.field)).toEqual(['endDate']);
      const reversed = validateBookingCommand(multiDay({ endDate: addCalendarDays(start, -1) }), actor.userId).issues;
      expect(reversed.map(issue => issue.field)).toEqual(['endDate']);
    });

    it('refuses to combine date with startDate and endDate', () => {
      const issues = validateBookingCommand(multiDay({ date: addCalendarDays(today, 40) }), actor.userId).issues;
      expect(issues.map(issue => issue.field)).toContain('date');
    });

    it('requires a valid startDate and endDate when either is given', () => {
      const issues = validateBookingCommand(multiDay({ startDate: '2026-02-30' }), actor.userId).issues;
      expect(issues.map(issue => issue.field)).toEqual(['startDate']);
    });

    it('uses per-day time bounds: start before midnight and end after midnight', () => {
      expect(validateBookingCommand(multiDay({ startTime: 1440 }), actor.userId).issues)
        .toHaveLength(1);
      expect(validateBookingCommand(multiDay({ endTime: 0 }), actor.userId).issues)
        .toHaveLength(1);
      expect(validateBookingCommand(multiDay({ startTime: 0, endTime: 1440 }), actor.userId).issues)
        .toEqual([]);
    });
  });

  describe('buildSegments', () => {
    it('splits into first day, full middle days and a last day carrying the distance', () => {
      const { command } = validateBookingCommand(multiDay({ distance: 64 }), actor.userId);
      expect(buildSegments(command!)).toEqual([
        { date: addCalendarDays(today, 40), startTime: 540, endTime: 1440, distance: 0 },
        { date: addCalendarDays(today, 41), startTime: 0, endTime: 1440, distance: 0 },
        { date: addCalendarDays(today, 42), startTime: 0, endTime: 720, distance: 64 },
      ]);
    });

    it('returns one segment for a single-day command', () => {
      const { command } = validateBookingCommand(baseCommand({ distance: 10 }), actor.userId);
      expect(buildSegments(command!)).toEqual([
        { date: addCalendarDays(today, 7), startTime: 540, endTime: 720, distance: 10 },
      ]);
    });
  });

  describe('evaluateBooking', () => {
    it('returns one day entry per date', async () => {
      const evaluation = await prisma.$transaction(tx => evaluateBooking(tx, actor, multiDay({ distance: 64 })));
      expect(evaluation.issues).toEqual([]);
      expect((evaluation.data as { days: unknown[] }).days).toHaveLength(3);
    });

    it('blocks when an existing booking overlaps a middle day of the range', async () => {
      const date = addCalendarDays(today, 41);
      const parent = await prisma.dateCarBooking.create({ data: { carId, date } });
      await prisma.booking.create({
        data: { parentId: parent.id, startTime: 600, endTime: 660, distance: 0, byUserId: actor.userId },
      });
      const evaluation = await prisma.$transaction(tx => evaluateBooking(tx, actor, multiDay()));
      expect(evaluation.issues.map(issue => issue.code)).toEqual(['BOOKING_OVERLAP']);
    });

    it('does not block on an existing booking just before the range', async () => {
      const date = addCalendarDays(today, 44);
      const parent = await prisma.dateCarBooking.create({ data: { carId, date } });
      await prisma.booking.create({
        data: { parentId: parent.id, startTime: 0, endTime: 1440, distance: 0, byUserId: actor.userId },
      });
      const evaluation = await prisma.$transaction(tx => evaluateBooking(tx, actor, multiDay({
        startDate: addCalendarDays(today, 45), endDate: addCalendarDays(today, 47),
      })));
      expect(evaluation.issues).toEqual([]);
    });
  });

  describe('executeBooking', () => {
    it('creates one booking per day under a shared recurrence', async () => {
      const execution = await prisma.$transaction(tx => executeBooking(tx, actor, multiDay({
        startDate: addCalendarDays(today, 50), endDate: addCalendarDays(today, 52), distance: 64,
      })));
      const data = execution.data as {
        recurrenceId: string; bookings: { date: string; startTime: number; endTime: number; distance: number }[];
      };
      createdRecurrenceIds.push(data.recurrenceId);
      expect(data.bookings.map(({ date, startTime, endTime, distance }) => ({ date, startTime, endTime, distance })))
        .toEqual([
          { date: addCalendarDays(today, 50), startTime: 540, endTime: 1440, distance: 0 },
          { date: addCalendarDays(today, 51), startTime: 0, endTime: 1440, distance: 0 },
          { date: addCalendarDays(today, 52), startTime: 0, endTime: 720, distance: 64 },
        ]);
      const recurrence = await prisma.recurrence.findUniqueOrThrow({ where: { id: data.recurrenceId } });
      expect(recurrence).toMatchObject({ isMultiDay: true, recurringStartDate: addCalendarDays(today, 50) });
      const stored = await prisma.booking.findMany({ where: { recurrenceId: data.recurrenceId } });
      expect(stored).toHaveLength(3);
    });
  });
});
