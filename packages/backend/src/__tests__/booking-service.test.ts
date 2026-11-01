import prisma from '../db/prisma';
import type { ActorContext } from '../domain/contracts';
import { addCalendarDays, localClock } from '../domain/time';
import { evaluateBooking, validateBookingCommand } from '../services/booking-service';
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
