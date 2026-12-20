import { randomUUID } from 'node:crypto';
import prisma from '../db/prisma';
import { importBookingSnapshot } from '../fb-sync/bookings';
import { importTripSnapshot } from '../fb-sync/trips';
import * as sse from '../lib/sse';
import { assertBookingTestDatabase } from './booking-test-database';

const prefix = `fb-trip-${randomUUID()}`;
const projectId = `demo-${prefix}`;
const userId = `${prefix}-user`;
const secondUserId = `${prefix}-second`;
const carId = `${prefix}-car`;
const tripId = `${prefix}-trip`;
const parentId = `${prefix}-parent`;
const ref = (collection: string, id: string) => ({ id, path: `${collection}/${id}` });
const document = (changes: Record<string, unknown> = {}) => ({
  id: tripId,
  data: {
    car: ref('cars', carId), byUser: ref('users', userId), users: [ref('users', userId)],
    odo: 100, distance: 25, cost: 50, comment: 'trip',
    timestamp: new Date('2031-02-03T10:00:00Z'), ...changes,
  },
});

const isolated = process.env.FIREBASE_SYNC_TEST_DATABASE === 'true' ? describe : describe.skip;

isolated('Firebase trip import with isolated PostgreSQL', () => {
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

  afterEach(async () => {
    jest.restoreAllMocks();
    if (!safeDatabase) return;
    await prisma.firebaseSyncBookingDocument.deleteMany({ where: { projectId } });
    await prisma.dateCarBooking.deleteMany({ where: { carId } });
    await prisma.firebaseSyncTripDocument.deleteMany({ where: { projectId } });
    await prisma.trip.deleteMany({ where: { carId } });
  });

  afterAll(async () => {
    if (safeDatabase) {
      await prisma.car.deleteMany({ where: { id: carId } });
      await prisma.user.deleteMany({ where: { id: { in: [userId, secondUserId] } } });
    }
    await prisma.$disconnect();
  });

  it('imports changes and deletes only managed trips, publishing committed events', async () => {
    const events = jest.spyOn(sse, 'sendEvent');
    const unrelated = await prisma.trip.create({
      data: { id: `${prefix}-unmanaged`, carId, byUserId: userId, odo: 1, distance: 1, cost: 1 },
    });
    await importTripSnapshot(projectId, [document()]);
    expect(events).toHaveBeenCalledWith('trips', 'add', expect.objectContaining({ id: tripId, odo: 100 }));
    events.mockClear();
    await importTripSnapshot(projectId, [document()]);
    expect(events).not.toHaveBeenCalled();
    await importTripSnapshot(projectId, [document({
      odo: 120, byUser: ref('users', secondUserId), users: [ref('users', secondUserId)],
    })]);
    const trip = await prisma.trip.findUniqueOrThrow({ where: { id: tripId }, include: { users: true } });
    expect(trip.odo).toBe(120);
    expect(trip.byUserId).toBe(secondUserId);
    expect(trip.users.map(user => user.userId)).toEqual([secondUserId]);
    expect(events).toHaveBeenCalledWith('trips', 'update', expect.objectContaining({ id: tripId, odo: 120 }));

    await importTripSnapshot(projectId, []);
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).toBeNull();
    expect(await prisma.trip.findUnique({ where: { id: unrelated.id } })).not.toBeNull();
    expect(events).toHaveBeenCalledWith('trips', 'remove', { id: tripId });
  });

  it('waits for booking links to disappear before deleting a trip', async () => {
    await importTripSnapshot(projectId, [document()]);
    await importBookingSnapshot(projectId, [{
      id: parentId,
      data: {
        date: '2031-02-03', car: ref('cars', carId),
        bookings: [{
          id: `${prefix}-booking`, startTime: 480, endTime: 540,
          byUser: ref('users', userId), users: [ref('users', userId)], logged: ref('trips', tripId),
        }],
      },
    }]);
    await expect(importTripSnapshot(projectId, [])).rejects.toMatchObject({ code: 'TRIP_STILL_REFERENCED' });
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).not.toBeNull();
    await importBookingSnapshot(projectId, []);
    await importTripSnapshot(projectId, []);
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).toBeNull();
  });

  it('retains previously imported trips outside the query window', async () => {
    const old = new Date();
    old.setUTCFullYear(old.getUTCFullYear() - 2);
    await prisma.trip.create({
      data: { id: tripId, carId, byUserId: userId, odo: 100, distance: 25, cost: 50, timestamp: old },
    });
    await prisma.firebaseSyncTripDocument.create({ data: { projectId, id: tripId } });
    await importTripSnapshot(projectId, []);
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).not.toBeNull();
    expect(await prisma.firebaseSyncTripDocument.findUnique({
      where: { projectId_id: { projectId, id: tripId } },
    })).not.toBeNull();
    await expect(importBookingSnapshot(projectId, [{
      id: parentId,
      data: {
        date: '2031-02-03', car: ref('cars', carId),
        bookings: [{
          id: `${prefix}-booking`, startTime: 480, endTime: 540,
          byUser: ref('users', userId), logged: ref('trips', tripId),
        }],
      },
    }], undefined, undefined, undefined, new Set(), true))
      .rejects.toMatchObject({ code: 'MISSING_TRIP' });
  });

  it('rejects invalid snapshots and never adopts an unrelated trip', async () => {
    await importTripSnapshot(projectId, [document()]);
    await expect(importTripSnapshot(projectId, [document({ timestamp: null })]))
      .rejects.toMatchObject({ code: 'INVALID_TIMESTAMP' });
    await expect(importTripSnapshot(projectId, [document({ users: [ref('cars', carId)] })]))
      .rejects.toMatchObject({ code: 'INVALID_USER' });
    expect((await prisma.trip.findUniqueOrThrow({ where: { id: tripId } })).odo).toBe(100);

    await importTripSnapshot(projectId, []);
    await prisma.trip.create({ data: { id: tripId, carId, byUserId: userId, odo: 1, distance: 1, cost: 1 } });
    await expect(importTripSnapshot(projectId, [document()])).rejects.toMatchObject({ code: 'UNMANAGED_TRIP' });
    await expect(importBookingSnapshot(projectId, [{
      id: parentId,
      data: {
        date: '2031-02-03', car: ref('cars', carId),
        bookings: [{
          id: `${prefix}-booking`, startTime: 480, endTime: 540,
          byUser: ref('users', userId), logged: ref('trips', tripId),
        }],
      },
    }])).rejects.toMatchObject({ code: 'UNMANAGED_TRIP' });
    expect((await prisma.trip.findUniqueOrThrow({ where: { id: tripId } })).odo).toBe(1);
  });

  it('ignores trips older than a year and rejects invalid recent trips', async () => {
    const old = new Date();
    old.setUTCFullYear(old.getUTCFullYear() - 2);
    await importTripSnapshot(projectId, [document({ timestamp: old })]);
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).toBeNull();
    const invalid = document({ timestamp: old, byUser: undefined });
    const valid = { ...document(), id: `${prefix}-valid` };
    await importTripSnapshot(projectId, [invalid, valid]);
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).toBeNull();
    expect(await prisma.trip.findUnique({ where: { id: valid.id } })).not.toBeNull();
    await expect(importTripSnapshot(projectId, [document({ byUser: undefined })]))
      .rejects.toMatchObject({ code: 'INVALID_USER' });
    await expect(importTripSnapshot(projectId, [document({ timestamp: null })]))
      .rejects.toMatchObject({ code: 'INVALID_TIMESTAMP' });
  });
});
