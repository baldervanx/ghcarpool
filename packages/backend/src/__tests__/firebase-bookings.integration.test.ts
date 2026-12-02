import { randomUUID } from 'node:crypto';
import prisma from '../db/prisma';
import { importBookingSnapshot, importErrorDetails } from '../fb-sync/bookings';
import { listenToBookingChanges, type BookingSnapshotSource } from '../fb-sync/booking-listener';
import { assertBookingTestDatabase } from './booking-test-database';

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

it('does not partially apply an invalid snapshot', async () => {
  await importBookingSnapshot(projectId, [document()]);
  const invalid = { ...document(), id: `${prefix}-invalid`, data: { date: 'bad' } };
  await expect(importBookingSnapshot(projectId, [document({ startTime: 600, endTime: 660 }), invalid]))
    .rejects.toMatchObject({ code: 'INVALID_DATE', documentId: invalid.id });
  expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).startTime).toBe(480);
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
  expect(importErrorDetails(new Error('private booking details'))).toEqual({ code: 'IMPORT_FAILED' });
});

it('applies listener snapshots to PostgreSQL, including deletions', async () => {
  let emit: ((snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void) | undefined;
  const db: BookingSnapshotSource = {
    collection: () => ({
      onSnapshot: onNext => {
        emit = onNext;
        return () => {};
      },
    }),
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
});
