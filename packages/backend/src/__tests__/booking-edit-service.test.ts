import prisma from '../db/prisma';
import type { ActorContext } from '../domain/contracts';
import { addCalendarDays, localClock } from '../domain/time';
import { executeBooking } from '../services/booking-service';
import { evaluateBookingEdit, executeBookingEdit } from '../services/booking-edit-service';
import { assertBookingTestDatabase } from './booking-test-database';

const owner: ActorContext = {
  userId: 'BEDT', clientId: 'booking-edit-test', transport: 'mcp', isAdmin: false,
  permissions: ['carpool:read', 'carpool:bookings:write'],
};
const stranger: ActorContext = { ...owner, userId: 'BEDTX' };
const carA = 'BEDTCARA';
const carB = 'BEDTCARB';
const carOff = 'BEDTCAROFF';
const today = localClock().date;
const day = (offset: number) => addCalendarDays(today, offset);
let destinationId: string;

beforeAll(async () => {
  await assertBookingTestDatabase();
  await prisma.settings.upsert({
    where: { id: 'main' },
    create: { id: 'main', costPerKm: 1.5, timezone: 'Europe/Stockholm' },
    update: { costPerKm: 1.5, timezone: 'Europe/Stockholm' },
  });
  await prisma.user.createMany({ data: [
    { id: owner.userId, email: 'booking-edit-owner@example.invalid' },
    { id: stranger.userId, email: 'booking-edit-stranger@example.invalid' },
  ] });
  await prisma.car.createMany({ data: [
    { id: carA, name: 'Edit car A', active: true },
    { id: carB, name: 'Edit car B', active: true },
    { id: carOff, name: 'Edit car off', active: false },
  ] });
  destinationId = (await prisma.destination.create({ data: { name: 'Edit destination', distance: 20 } })).id;
});

afterAll(async () => {
  await prisma.dateCarBooking.deleteMany({ where: { carId: { in: [carA, carB, carOff] } } });
  await prisma.car.deleteMany({ where: { id: { in: [carA, carB, carOff] } } });
  await prisma.destination.deleteMany({ where: { id: destinationId } });
  await prisma.user.deleteMany({ where: { id: { in: [owner.userId, stranger.userId] } } });
});

async function createBooking(carId: string, date: string, startTime: number, endTime: number) {
  await prisma.$transaction(tx => executeBooking(tx, owner, {
    date, carId, startTime, endTime, destinationId,
  }));
  const booking = await prisma.booking.findFirstOrThrow({
    where: { parent: { carId, date }, startTime, endTime }, include: { parent: true },
  });
  return booking.id;
}

const evaluate = (actor: ActorContext, input: Record<string, unknown>) =>
  prisma.$transaction(tx => evaluateBookingEdit(tx, actor, input));

async function apply(actor: ActorContext, input: Record<string, unknown>) {
  return prisma.$transaction(async tx => {
    const evaluation = await evaluateBookingEdit(tx, actor, input);
    expect(evaluation.issues).toEqual([]);
    return executeBookingEdit(tx, actor, input);
  });
}

describe('change_car', () => {
  it('moves the booking to the target car and keeps date and times', async () => {
    const id = await createBooking(carA, day(60), 540, 600);
    await apply(owner, { action: 'change_car', bookingId: id, carId: carB });
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id }, include: { parent: true } });
    expect(booking.parent).toMatchObject({ carId: carB, date: day(60) });
    expect(booking).toMatchObject({ startTime: 540, endTime: 600 });
  });

  it('blocks an overlap on the target car', async () => {
    const id = await createBooking(carA, day(61), 540, 600);
    await createBooking(carB, day(61), 570, 630);
    const evaluation = await evaluate(owner, { action: 'change_car', bookingId: id, carId: carB });
    expect(evaluation.issues.map(issue => issue.code)).toEqual(['BOOKING_OVERLAP']);
  });

  it('blocks an inactive target car', async () => {
    const id = await createBooking(carA, day(62), 540, 600);
    const evaluation = await evaluate(owner, { action: 'change_car', bookingId: id, carId: carOff });
    expect(evaluation.issues.map(issue => issue.code)).toEqual(['CAR_INACTIVE']);
  });

  it('forbids a user who is neither the creator nor an admin', async () => {
    const id = await createBooking(carA, day(63), 540, 600);
    const evaluation = await evaluate(stranger, { action: 'change_car', bookingId: id, carId: carB });
    expect(evaluation.issues.map(issue => issue.code)).toEqual(['FORBIDDEN']);
  });

  it('allows an admin to change any booking', async () => {
    const id = await createBooking(carA, day(64), 540, 600);
    const evaluation = await evaluate({ ...stranger, isAdmin: true }, { action: 'change_car', bookingId: id, carId: carB });
    expect(evaluation.issues).toEqual([]);
  });

  it('rejects unknown fields and a missing target car', async () => {
    const id = await createBooking(carA, day(65), 540, 600);
    const unknown = await evaluate(owner, { action: 'change_car', bookingId: id, carId: carB, startTime: 0 });
    expect(unknown.issues.map(issue => issue.code)).toContain('UNKNOWN_FIELD');
    const missing = await evaluate(owner, { action: 'change_car', bookingId: id });
    expect(missing.issues.map(issue => issue.code)).toContain('INVALID_INPUT');
  });
});

describe('swap', () => {
  it('exchanges the cars of two bookings atomically', async () => {
    const first = await createBooking(carA, day(70), 540, 600);
    const second = await createBooking(carB, day(71), 540, 600);
    await apply(owner, { action: 'swap', bookingId: first, otherBookingId: second });
    const a = await prisma.booking.findUniqueOrThrow({ where: { id: first }, include: { parent: true } });
    const b = await prisma.booking.findUniqueOrThrow({ where: { id: second }, include: { parent: true } });
    expect(a.parent).toMatchObject({ carId: carB, date: day(70) });
    expect(b.parent).toMatchObject({ carId: carA, date: day(71) });
  });

  it('blocks a swap that would create an overlap on either car', async () => {
    const first = await createBooking(carA, day(72), 540, 600);
    const second = await createBooking(carB, day(73), 540, 600);
    await createBooking(carB, day(72), 550, 610);
    const evaluation = await evaluate(owner, { action: 'swap', bookingId: first, otherBookingId: second });
    expect(evaluation.issues.map(issue => issue.code)).toContain('BOOKING_OVERLAP');
  });

  it('rejects swapping a booking with itself', async () => {
    const id = await createBooking(carA, day(74), 540, 600);
    const evaluation = await evaluate(owner, { action: 'swap', bookingId: id, otherBookingId: id });
    expect(evaluation.issues.map(issue => issue.code)).toEqual(['INVALID_INPUT']);
  });
});

describe('delete', () => {
  it('removes the booking', async () => {
    const id = await createBooking(carA, day(80), 540, 600);
    await apply(owner, { action: 'delete', bookingId: id });
    expect(await prisma.booking.findUnique({ where: { id } })).toBeNull();
  });

  it('forbids deleting another user booking', async () => {
    const id = await createBooking(carA, day(81), 540, 600);
    const evaluation = await evaluate(stranger, { action: 'delete', bookingId: id });
    expect(evaluation.issues.map(issue => issue.code)).toEqual(['FORBIDDEN']);
  });

  it('reports a missing booking', async () => {
    const evaluation = await evaluate(owner, { action: 'delete', bookingId: 'BEDT-MISSING-ID' });
    expect(evaluation.issues.map(issue => issue.code)).toEqual(['BOOKING_NOT_FOUND']);
  });
});
