import { randomUUID } from 'node:crypto';
import prisma from '../db/prisma';
import { importBookingSnapshot, importErrorDetails } from '../fb-sync/bookings';
import { listenToBookingChanges, listenToRecurrenceChanges, type BookingSnapshotSource } from '../fb-sync/booking-listener';
import { assertBookingTestDatabase } from './booking-test-database';
import { addCalendarDays, localClock } from '../domain/time';
import { bookingInclude } from '../lib/booking-events';
import { serializeDateCarBooking } from '../lib/serializers';
import * as sse from '../lib/sse';

const prefix = `fb-${randomUUID()}`;
const userId = `${prefix}-user`;
const secondUserId = `${prefix}-second`;
const carId = `${prefix}-car`;
const parentId = `${prefix}-parent`;
const bookingId = `${prefix}-booking`;
const projectId = `demo-${prefix}`;
const ref = (collection: string, id: string) => ({ id, path: `${collection}/${id}` });
const document = (changes: Record<string, unknown> = {}) => ({
  id: parentId,
  data: {
    date: '2030-01-02',
    car: ref('cars', carId),
    bookings: [{
      id: bookingId, startTime: 480, endTime: 540,
      byUser: ref('users', userId), users: [ref('users', userId)],
      ...changes,
    }],
  },
});

const isolated = process.env.FIREBASE_SYNC_TEST_DATABASE === 'true' ? describe : describe.skip;

isolated('Firebase booking import with isolated PostgreSQL', () => {
let safeDatabase = false;
beforeAll(async () => {
  await assertBookingTestDatabase();
  const database = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
  if (!database.startsWith('ghcarpool_fbsync_test_')) {
    throw new Error('Firebase import tests require their own ghcarpool_fbsync_test_ database');
  }
  safeDatabase = true;
  await prisma.user.createMany({ data: [
    { id: userId, email: `${userId}@test.invalid` },
    { id: secondUserId, email: `${secondUserId}@test.invalid` },
  ] });
  await prisma.car.create({ data: { id: carId, name: carId } });
});

afterAll(async () => {
  if (safeDatabase) {
    await prisma.firebaseSyncBookingDocument.deleteMany({ where: { projectId } });
    await prisma.dateCarBooking.deleteMany({ where: { carId } });
    await prisma.car.deleteMany({ where: { id: carId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, secondUserId] } } });
  }
  await prisma.$disconnect();
});

it('imports additions, updates and deletions without deleting unmanaged parents', async () => {
  const unrelated = await prisma.dateCarBooking.create({
    data: { id: `${prefix}-unmanaged`, date: '2030-01-03', carId },
  });
  await importBookingSnapshot(projectId, [document()]);
  let booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { users: true } });
  expect(booking.startTime).toBe(480);
  expect(booking.users.map(user => user.userId)).toEqual([userId]);

  await importBookingSnapshot(projectId, [document({
    startTime: 600, endTime: 660, users: [ref('users', secondUserId)],
  })]);
  booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { users: true } });
  expect(booking.startTime).toBe(600);
  expect(booking.users.map(user => user.userId)).toEqual([secondUserId]);

  await importBookingSnapshot(projectId, []);
  expect(await prisma.dateCarBooking.findUnique({ where: { id: parentId } })).toBeNull();
  expect(await prisma.booking.findUnique({ where: { id: bookingId } })).toBeNull();
  expect(await prisma.dateCarBooking.findUnique({ where: { id: unrelated.id } })).not.toBeNull();
});

it('publishes only changed parents and still publishes removals and recreated parents', async () => {
  await importBookingSnapshot(projectId, []);
  const publishedParents = new Map<string, string>();
  const traceId = 'fbsync-test';
  const importCached = (docs: ReturnType<typeof document>[]) => importBookingSnapshot(
    projectId, docs, undefined, undefined, undefined, undefined, false, undefined, 'initial',
    { traceId, publishedParents },
  );
  const second = {
    ...document(),
    id: `${prefix}-other-parent`,
    data: {
      ...document().data, date: '2030-01-06',
      bookings: [{ ...document().data.bookings[0], id: `${prefix}-other-booking` }],
    },
  };
  const events = jest.spyOn(sse, 'sendEvent');
  try {
    await importCached([document(), second]);
    expect(events.mock.calls.filter(call => call[1] === 'update')).toHaveLength(4);
    events.mockClear();
    await importCached([document(), second]);
    expect(events).not.toHaveBeenCalled();

    await importCached([document({ comment: 'changed' }), second]);
    expect(events.mock.calls.filter(call => call[1] === 'update')).toHaveLength(2);
    expect(events).toHaveBeenCalledWith(
      `bookings:${userId}`, 'update', expect.objectContaining({ id: parentId }), traceId,
    );
    events.mockClear();
    await importCached([second]);
    expect(events).toHaveBeenCalledWith(
      `bookings:${userId}`, 'remove', expect.objectContaining({ id: parentId }), traceId,
    );
    events.mockClear();
    await importCached([document({ comment: 'changed' }), second]);
    expect(events).toHaveBeenCalledWith(
      `bookings:${userId}`, 'update', expect.objectContaining({ id: parentId }), traceId,
    );
  } finally {
    events.mockRestore();
    await importBookingSnapshot(projectId, []);
  }
});

it('does not partially apply an invalid snapshot', async () => {
  await importBookingSnapshot(projectId, [document()]);
  const invalid = { ...document(), id: `${prefix}-invalid`, data: { date: 'bad' } };
  await expect(importBookingSnapshot(projectId, [document({ startTime: 600, endTime: 660 }), invalid]))
    .rejects.toMatchObject({ code: 'INVALID_DATE', documentId: invalid.id });
  expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).startTime).toBe(480);
});

it('preserves free-text destinations and clears them when the source becomes empty', async () => {
  await importBookingSnapshot(projectId, [document({ destination: 'En egen plats' })]);
  const parent = await prisma.dateCarBooking.findUniqueOrThrow({ where: { id: parentId }, include: bookingInclude });
  expect(serializeDateCarBooking(parent).bookings[0]).toMatchObject({
    destination: 'En egen plats', destinationName: 'En egen plats',
  });
  await importBookingSnapshot(projectId, [document({ destination: '' })]);
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
  expect(booking.destinationText).toBeNull();
  expect(booking.destinationId).toBeNull();
});

it('only detaches missing historical series after their absence is confirmed', async () => {
  await importBookingSnapshot(projectId, []);
  const date = addCalendarDays(localClock().date, -3);
  const history = { ...document({ recurrenceId: `${prefix}-missing-series` }), data: {
    ...document({ recurrenceId: `${prefix}-missing-series` }).data, date,
  } };
  await expect(importBookingSnapshot(projectId, [history]))
    .rejects.toMatchObject({ code: 'MISSING_RECURRENCE' });
  await expect(importBookingSnapshot(projectId, [history], new Set([`${prefix}-missing-series`])))
    .rejects.toMatchObject({ code: 'MISSING_RECURRENCE' });
  await importBookingSnapshot(projectId, [history], new Set());
  expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).recurrenceId).toBeNull();
  await importBookingSnapshot(projectId, []);
  await expect(importBookingSnapshot(projectId, [document({ recurrenceId: `${prefix}-missing-series` })], new Set()))
    .rejects.toMatchObject({ code: 'MISSING_RECURRENCE' });
});

it('uses document creation time only for resolvable historical overlaps and handles winner changes', async () => {
  await importBookingSnapshot(projectId, []);
  const date = addCalendarDays(localClock().date, -4);
  const old = { ...document(), data: { ...document().data, date }, createTime: new Date('2020-01-01T00:00:00Z') };
  const newer = {
    ...old, id: `${prefix}-newer-parent`, createTime: new Date('2021-01-01T00:00:00Z'),
    data: { ...old.data, bookings: [{ ...old.data.bookings[0], id: `${prefix}-newer-booking` }] },
  };
  await importBookingSnapshot(projectId, [old, newer]);
  expect(await prisma.dateCarBooking.findUnique({ where: { id: parentId } })).toBeNull();
  expect(await prisma.booking.findUnique({ where: { id: newer.data.bookings[0].id } })).not.toBeNull();

  await importBookingSnapshot(projectId, [old]);
  expect(await prisma.dateCarBooking.findUnique({ where: { id: newer.id } })).toBeNull();
  expect(await prisma.booking.findUnique({ where: { id: bookingId } })).not.toBeNull();

  await expect(importBookingSnapshot(projectId, [old, { ...newer, createTime: old.createTime }]))
    .rejects.toMatchObject({ code: 'DUPLICATE_IDENTITY' });
  await expect(importBookingSnapshot(projectId, [old, { ...newer, createTime: undefined }]))
    .rejects.toMatchObject({ code: 'DUPLICATE_IDENTITY' });
  await expect(importBookingSnapshot(projectId, [old, {
    ...newer, data: { ...newer.data, bookings: [{ ...newer.data.bookings[0], startTime: 540, endTime: 600 }] },
  }])).rejects.toMatchObject({ code: 'DUPLICATE_IDENTITY' });
  const today = localClock().date;
  await expect(importBookingSnapshot(projectId, [
    { ...old, data: { ...old.data, date: today } },
    { ...newer, data: { ...newer.data, date: today } },
  ])).rejects.toMatchObject({ code: 'DUPLICATE_IDENTITY' });
});

it('excludes bookings older than one year without accepting an invalid date', async () => {
  await importBookingSnapshot(projectId, []);
  const old = { id: `${prefix}-old`, data: { date: addCalendarDays(localClock().date, -400), bookings: 'invalid' } };
  await importBookingSnapshot(projectId, [old, document()]);
  expect(await prisma.dateCarBooking.findUnique({ where: { id: old.id } })).toBeNull();
  expect(await prisma.booking.findUnique({ where: { id: bookingId } })).not.toBeNull();
  await expect(importBookingSnapshot(projectId, [{ id: old.id, data: { date: 'not-a-date' } }]))
    .rejects.toMatchObject({ code: 'INVALID_DATE' });
});

it('retains previously imported bookings outside the query window', async () => {
  await importBookingSnapshot(projectId, []);
  const id = `${prefix}-out-of-window`;
  await prisma.dateCarBooking.create({
    data: { id, date: addCalendarDays(localClock().date, -400), carId },
  });
  await prisma.firebaseSyncBookingDocument.create({ data: { projectId, id, parentId: id } });
  await importBookingSnapshot(projectId, []);
  expect(await prisma.dateCarBooking.findUnique({ where: { id } })).not.toBeNull();
  expect(await prisma.firebaseSyncBookingDocument.findUnique({
    where: { projectId_id: { projectId, id } },
  })).not.toBeNull();
  await prisma.firebaseSyncBookingDocument.delete({ where: { projectId_id: { projectId, id } } });
  await prisma.dateCarBooking.delete({ where: { id } });
});

it('moves bookings between imported parents and removes only absent bookings', async () => {
  await importBookingSnapshot(projectId, []);
  const secondId = `${prefix}-move-parent`;
  const removedId = `${prefix}-removed-booking`;
  const makeSecond = (bookings: unknown[]) => ({
    id: secondId,
    data: { date: '2030-01-05', car: ref('cars', carId), bookings },
  });
  const moved = {
    id: bookingId, startTime: 480, endTime: 540,
    byUser: ref('users', userId), users: [ref('users', secondUserId)],
  };
  await importBookingSnapshot(projectId, [
    document(),
    makeSecond([{ ...moved, id: removedId }]),
  ]);
  await importBookingSnapshot(projectId, [
    { ...document(), data: { ...document().data, bookings: [] } },
    makeSecond([moved]),
  ]);
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { users: true } });
  expect(booking.parentId).toBe(secondId);
  expect(booking.users.map(user => user.userId)).toEqual([secondUserId]);
  expect(await prisma.booking.findUnique({ where: { id: removedId } })).toBeNull();
});

it('rolls back changes when a referenced user is missing', async () => {
  await importBookingSnapshot(projectId, [document()]);
  const second = {
    id: `${prefix}-second-parent`,
    data: {
      date: '2030-01-04', car: ref('cars', carId),
      bookings: [{
        id: `${prefix}-second-booking`, startTime: 480, endTime: 540,
        byUser: ref('users', `${prefix}-missing`), users: [ref('users', `${prefix}-missing`)],
      }],
    },
  };
  await expect(importBookingSnapshot(projectId, [
    document({ startTime: 600, endTime: 660 }), second,
  ])).rejects.toMatchObject({ code: 'UNKNOWN_USER', documentId: second.id });
  expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).startTime).toBe(480);
  expect(await prisma.dateCarBooking.findUnique({ where: { id: second.id } })).toBeNull();
});

it('does not adopt an unrelated local parent with the same identity', async () => {
  await importBookingSnapshot(projectId, []);
  await prisma.dateCarBooking.create({ data: { id: parentId, date: '2030-01-02', carId } });
  try {
    await expect(importBookingSnapshot(projectId, [document()])).rejects.toMatchObject({ code: 'UNMANAGED_PARENT' });
    expect(await prisma.firebaseSyncBookingDocument.findUnique({ where: { projectId_id: { projectId, id: parentId } } })).toBeNull();
  } finally {
    await prisma.dateCarBooking.delete({ where: { id: parentId } });
  }
});

it('reports import errors without exposing source contents', () => {
  expect(importErrorDetails(new Error('private booking details'))).toEqual({ code: 'IMPORT_FAILED', errorType: 'Error' });
});

it('applies listener snapshots to PostgreSQL, including deletions', async () => {
  let emit: ((snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void) | undefined;
  const db: BookingSnapshotSource = {
    collection: () => ({ where: () => ({
      onSnapshot: onNext => {
        emit = onNext;
        return () => {};
      },
    }) }),
  };
  const stop = listenToBookingChanges(db, projectId);
  const waitUntil = async (condition: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for listener import');
  };
  try {
    const first = document();
    emit!({ docs: [{ id: first.id, data: () => first.data }] });
    await waitUntil(async () => (await prisma.booking.findUnique({ where: { id: bookingId } }))?.startTime === 480);

    const changed = document({ startTime: 720, endTime: 780 });
    emit!({ docs: [{ id: changed.id, data: () => changed.data }] });
    await waitUntil(async () => (await prisma.booking.findUnique({ where: { id: bookingId } }))?.startTime === 720);

    emit!({ docs: [] });
    await waitUntil(async () => !await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
  } finally {
    stop();
  }
});

it('reconciles an initially missing historical series when its source later appears', async () => {
  await importBookingSnapshot(projectId, []);
  const seriesId = `${prefix}-late-series`;
  const callbacks = new Map<string, (snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void>();
  const db: BookingSnapshotSource = {
    collection: name => ({ where: () => ({ onSnapshot: onNext => { callbacks.set(name, onNext); return () => {}; } }) }),
  };
  const dependencies = {};
  const stopRecurrence = listenToRecurrenceChanges(db, projectId, dependencies);
  const stopBookings = listenToBookingChanges(db, projectId, dependencies);
  const date = addCalendarDays(localClock().date, -3);
  const history = document({ recurrenceId: seriesId });
  const waitUntil = async (condition: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for recurrence reconciliation');
  };
  try {
    callbacks.get('recurrence')!({ docs: [] });
    callbacks.get('date-car-bookings')!({ docs: [{
      id: history.id, data: () => ({ ...history.data, date }),
    }] });
    await waitUntil(async () => !!await prisma.booking.findUnique({ where: { id: bookingId } }));
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).recurrenceId).toBeNull();
    callbacks.get('recurrence')!({ docs: [{
      id: seriesId, data: () => ({
        isMultiDay: false, recurringStartDate: date, recurringEndDate: date, recurringDays: [0],
      }),
    }] });
    await waitUntil(async () => (await prisma.booking.findUnique({ where: { id: bookingId } }))?.recurrenceId === seriesId);
  } finally {
    stopBookings();
    stopRecurrence();
    await importBookingSnapshot(projectId, []);
    await prisma.firebaseSyncRecurrenceDocument.deleteMany({ where: { projectId, id: seriesId } });
    await prisma.recurrence.deleteMany({ where: { id: seriesId } });
  }
});
});
