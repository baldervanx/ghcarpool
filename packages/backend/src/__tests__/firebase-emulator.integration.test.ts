import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import prisma from '../db/prisma';
import { listenToBookingChanges, listenToRecurrenceChanges, listenToTripChanges, type BookingSnapshotSource } from '../fb-sync/booking-listener';
import { assertBookingTestDatabase } from './booking-test-database';
import { addCalendarDays, localClock, localTimeInstants } from '../domain/time';
import { syncCalendar } from '../fb-sync/calendar';
import * as sse from '../lib/sse';

const enabled = process.env.FIREBASE_SYNC_EMULATOR_INTEGRATION === 'true' ? describe : describe.skip;

enabled('Firestore to PostgreSQL integration', () => {
  const projectId = 'demo-carpool';
  const prefix = `emulator-${randomUUID()}`;
  const userId = `${prefix}-user`;
  const carId = `${prefix}-car`;
  const parentId = `${prefix}-parent`;
  const secondParentId = `${prefix}-second-parent`;
  const bookingId = `${prefix}-booking`;
  const tripId = `${prefix}-trip`;
  const recurrenceId = `${prefix}-recurrence`;
  let firebase: ReturnType<typeof initializeApp> | undefined;
  let firestore: ReturnType<typeof getFirestore> | undefined;
  let stop: (() => void) | undefined;
  let stopTrips: (() => void) | undefined;
  let stopRecurrences: (() => void) | undefined;
  let safeDatabase = false;
  const dependencies = {};
  const observed = new Map<string, Set<string>>();

  const waitUntil = async (condition: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Timed out waiting for Firestore import');
  };

  beforeAll(async () => {
    if (!['127.0.0.1:18573', '127.0.0.1:18574', '127.0.0.1:18575'].includes(process.env.FIRESTORE_EMULATOR_HOST ?? '')) {
      throw new Error('Integration test requires the local Firestore emulator on port 18573, 18574 or 18575');
    }
    await assertBookingTestDatabase();
    const database = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
    if (!database.startsWith('ghcarpool_fbsync_test_')) {
      throw new Error('Integration test requires its own ghcarpool_fbsync_test_ database');
    }
    safeDatabase = true;
    firebase = initializeApp({ projectId }, prefix);
    firestore = getFirestore(firebase);
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.invalid` } });
    await prisma.car.create({ data: { id: carId, name: carId } });
    if (process.env.FIREBASE_SYNC_SERVER_INTEGRATION === 'true') {
      const health = await fetch('http://127.0.0.1:38308/health');
      if (!health.ok) throw new Error('Isolated sync backend is not healthy');
    } else {
      const source: BookingSnapshotSource = {
        collection: name => ({
          where: (field, operator, value) => ({
            onSnapshot: (onNext, onError) => firestore!.collection(name).where(field, operator, value).onSnapshot(
              snapshot => {
                observed.set(name, new Set(snapshot.docs.map(doc => doc.id)));
                onNext(snapshot);
              },
              onError,
            ),
          }),
        }),
      };
      stop = listenToBookingChanges(source, projectId, dependencies);
      stopTrips = listenToTripChanges(source, projectId, dependencies);
      stopRecurrences = listenToRecurrenceChanges(source, projectId, dependencies);
    }
  });

  afterAll(async () => {
    stop?.();
    stopTrips?.();
    stopRecurrences?.();
    if (firestore) await firestore.collection('date-car-bookings').doc(parentId).delete();
    if (firestore) await firestore.collection('date-car-bookings').doc(secondParentId).delete();
    if (firestore) await firestore.collection('trips').doc(tripId).delete();
    if (firestore) await firestore.collection('recurrence').doc(recurrenceId).delete();
    if (safeDatabase) {
      await prisma.firebaseSyncBookingDocument.deleteMany({ where: { projectId, id: parentId } });
      await prisma.dateCarBooking.deleteMany({ where: { id: parentId } });
      await prisma.firebaseSyncBookingDocument.deleteMany({ where: { projectId, id: secondParentId } });
      await prisma.dateCarBooking.deleteMany({ where: { id: secondParentId } });
      await prisma.firebaseSyncTripDocument.deleteMany({ where: { projectId, id: tripId } });
      await prisma.trip.deleteMany({ where: { id: tripId } });
      await prisma.firebaseSyncRecurrenceDocument.deleteMany({ where: { projectId, id: recurrenceId } });
      await prisma.recurrence.deleteMany({ where: { id: recurrenceId } });
      await prisma.car.deleteMany({ where: { id: carId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    if (firebase) await deleteApp(firebase);
    await prisma.$disconnect();
  });

  afterEach(() => jest.restoreAllMocks());

  it('imports real Firestore additions, edits and removals', async () => {
    if (!firestore) throw new Error('Firestore emulator is not initialized');
    const info = jest.spyOn(console, 'info');
    const events = jest.spyOn(sse, 'sendEvent');
    const doc = firestore.collection('date-car-bookings').doc(parentId);
    const booking = {
      id: bookingId, startTime: 480, endTime: 540,
      byUser: firestore.collection('users').doc(userId),
      users: [firestore.collection('users').doc(userId)],
    };
    await doc.set({ date: '2031-02-03', car: firestore.collection('cars').doc(carId), bookings: [booking] });
    await waitUntil(async () => (await prisma.booking.findUnique({ where: { id: bookingId } }))?.startTime === 480);

    await doc.update({ bookings: [{ ...booking, startTime: 600, endTime: 660 }] });
    await waitUntil(async () => (await prisma.booking.findUnique({ where: { id: bookingId } }))?.startTime === 600);
    if (process.env.FIREBASE_SYNC_SERVER_INTEGRATION !== 'true') {
      await waitUntil(async () => events.mock.calls.some(([, event, data, traceId]) =>
        event === 'update' && (data as { id?: string }).id === parentId
        && !!traceId && info.mock.calls.some(([message, details]) =>
          message === '[firebase-sync] snapshot received' && details?.traceId === traceId
          && details.changes?.some((change: { type: string; sourceUpdatedAt?: string }) =>
            change.type === 'modified' && !!change.sourceUpdatedAt))));
    }

    await doc.delete();
    await waitUntil(async () => !await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
  }, 30000);

  it('reconciles series and booking changes received in either order', async () => {
    if (!firestore) throw new Error('Firestore emulator is not initialized');
    const errors = jest.spyOn(console, 'error');
    const recurrence = firestore.collection('recurrence').doc(recurrenceId);
    const parent = firestore.collection('date-car-bookings').doc(parentId);
    await parent.set({
      date: '2031-02-03', car: firestore.collection('cars').doc(carId),
      bookings: [{
        id: bookingId, startTime: 480, endTime: 540, recurrenceId,
        byUser: firestore.collection('users').doc(userId),
      }],
    });
    if (process.env.FIREBASE_SYNC_SERVER_INTEGRATION !== 'true') {
      await waitUntil(async () => errors.mock.calls.some(([, details]) => details?.code === 'MISSING_RECURRENCE'));
    }
    expect(await prisma.booking.findUnique({ where: { id: bookingId } })).toBeNull();
    await recurrence.set({
      isMultiDay: false, recurringStartDate: '2031-02-03', recurringEndDate: '2031-02-10',
      recurringDays: [0], createdAt: new Date('2031-01-01T10:00:00Z'),
    });
    await waitUntil(async () => (await prisma.booking.findUnique({ where: { id: bookingId } }))?.recurrenceId === recurrenceId);
    await recurrence.update({ recurringEndDate: '2031-02-17' });
    await waitUntil(async () => (await prisma.recurrence.findUnique({ where: { id: recurrenceId } }))?.recurringEndDate === '2031-02-17');
    await recurrence.delete();
    await waitUntil(async () => (await prisma.firebaseSyncRecurrenceDocument.findUnique({
      where: { projectId_id: { projectId, id: recurrenceId } },
    }))?.sourcePresent === false);
    expect(await prisma.recurrence.findUnique({ where: { id: recurrenceId } })).not.toBeNull();
    await parent.delete();
    await waitUntil(async () => !await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
    expect(await prisma.recurrence.findUnique({ where: { id: recurrenceId } })).not.toBeNull();
  }, 30000);

  it('reconciles booking and trip changes received in either order', async () => {
    if (!firestore) throw new Error('Firestore emulator is not initialized');
    const errors = jest.spyOn(console, 'error');
    const trip = firestore.collection('trips').doc(tripId);
    const parent = firestore.collection('date-car-bookings').doc(parentId);
    await parent.set({
      date: '2031-02-03', car: firestore.collection('cars').doc(carId),
      bookings: [{
        id: bookingId, startTime: 480, endTime: 540, logged: trip,
        byUser: firestore.collection('users').doc(userId),
      }],
    });
    if (process.env.FIREBASE_SYNC_SERVER_INTEGRATION !== 'true') {
      await waitUntil(async () => errors.mock.calls.some(([, details]) => details?.code === 'MISSING_TRIP'));
    }
    expect(await prisma.booking.findUnique({ where: { id: bookingId } })).toBeNull();
    await trip.set({
      car: firestore.collection('cars').doc(carId),
      byUser: firestore.collection('users').doc(userId),
      users: [firestore.collection('users').doc(userId)],
      odo: 100, distance: 25, cost: 50, timestamp: new Date('2031-02-03T10:00:00Z'),
    });
    await waitUntil(async () => !!await prisma.trip.findUnique({ where: { id: tripId } }));
    await waitUntil(async () => (await prisma.booking.findUnique({ where: { id: bookingId } }))?.logged === tripId);
    await trip.update({ odo: 120 });
    await waitUntil(async () => (await prisma.trip.findUnique({ where: { id: tripId } }))?.odo === 120);
    await trip.delete();
    if (process.env.FIREBASE_SYNC_SERVER_INTEGRATION !== 'true') {
      await waitUntil(async () => errors.mock.calls.some(([, details]) => details?.code === 'TRIP_STILL_REFERENCED'));
    }
    await parent.delete();
    await waitUntil(async () => !await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
    await waitUntil(async () => !await prisma.trip.findUnique({ where: { id: tripId } }));
  }, 30000);

  const standalone = process.env.FIREBASE_SYNC_SERVER_INTEGRATION === 'true' ? it.skip : it;
  standalone('only receives documents at or after the one-year boundary', async () => {
    if (!firestore) throw new Error('Firestore emulator is not initialized');
    const { cutoff, timezone } = syncCalendar(undefined);
    const oldDate = addCalendarDays(cutoff, -1);
    const instant = localTimeInstants(cutoff, 0, timezone)[0];
    if (!instant) throw new Error('Expected a local midnight at the test boundary');
    const collections = ['date-car-bookings', 'trips', 'recurrence'] as const;
    const inIds = collections.map(name => `${prefix}-${name}-in`);
    const oldIds = collections.map(name => `${prefix}-${name}-old`);
    const refs = collections.map(name => firestore!.collection(name));
    const batch = firestore.batch();
    batch.set(refs[0].doc(inIds[0]), { date: cutoff, car: firestore.collection('cars').doc(carId), bookings: [] });
    batch.set(refs[0].doc(oldIds[0]), { date: oldDate, car: firestore.collection('cars').doc(carId), bookings: [] });
    const trip = {
      car: firestore.collection('cars').doc(carId), byUser: firestore.collection('users').doc(userId),
      odo: 100, distance: 25, cost: 50,
    };
    batch.set(refs[1].doc(inIds[1]), { ...trip, timestamp: instant });
    batch.set(refs[1].doc(oldIds[1]), { ...trip, timestamp: new Date(instant.getTime() - 1) });
    batch.set(refs[2].doc(inIds[2]), {
      isMultiDay: false, recurringStartDate: oldDate, recurringEndDate: cutoff, recurringDays: [0],
    });
    batch.set(refs[2].doc(oldIds[2]), {
      isMultiDay: false, recurringStartDate: oldDate, recurringEndDate: oldDate, recurringDays: [0],
    });
    await batch.commit();
    try {
      await waitUntil(async () => collections.every((name, i) => observed.get(name)?.has(inIds[i])));
      for (let i = 0; i < collections.length; i++) {
        expect(observed.get(collections[i])?.has(oldIds[i])).toBe(false);
      }
      await waitUntil(async () =>
        !!await prisma.dateCarBooking.findUnique({ where: { id: inIds[0] } })
        && !!await prisma.trip.findUnique({ where: { id: inIds[1] } })
        && !!await prisma.recurrence.findUnique({ where: { id: inIds[2] } }));
      expect(await prisma.dateCarBooking.findUnique({ where: { id: oldIds[0] } })).toBeNull();
      expect(await prisma.trip.findUnique({ where: { id: oldIds[1] } })).toBeNull();
      expect(await prisma.recurrence.findUnique({ where: { id: oldIds[2] } })).toBeNull();
    } finally {
      const cleanup = firestore.batch();
      collections.forEach((_, i) => {
        cleanup.delete(refs[i].doc(inIds[i]));
        cleanup.delete(refs[i].doc(oldIds[i]));
      });
      await cleanup.commit();
      await waitUntil(async () =>
        !await prisma.dateCarBooking.findUnique({ where: { id: inIds[0] } })
        && !await prisma.trip.findUnique({ where: { id: inIds[1] } }));
      await prisma.firebaseSyncRecurrenceDocument.deleteMany({ where: { projectId, id: inIds[2] } });
      await prisma.recurrence.deleteMany({ where: { id: inIds[2] } });
    }
  }, 30000);

  standalone('ignores old trips and reconciles historical series when repaired', async () => {
    if (!firestore) throw new Error('Firestore emulator is not initialized');
    const date = addCalendarDays(localClock().date, -10);
    const earlier = addCalendarDays(localClock().date, -20);
    const oldTripDate = addCalendarDays(localClock().date, -730);
    const recurrence = firestore.collection('recurrence').doc(recurrenceId);
    const trip = firestore.collection('trips').doc(tripId);
    const parent = firestore.collection('date-car-bookings').doc(parentId);
    await recurrence.set({
      isMultiDay: false, recurringStartDate: date, recurringEndDate: earlier, recurringDays: [0],
    });
    await trip.set({ car: firestore.collection('cars').doc(carId), timestamp: new Date(`${oldTripDate}T12:00:00Z`) });
    await parent.set({
      date, car: firestore.collection('cars').doc(carId),
      bookings: [{ id: bookingId, startTime: 480, endTime: 540,
        byUser: firestore.collection('users').doc(userId), recurrenceId, destination: 'Egen plats' }],
    });
    await waitUntil(async () => !!await prisma.booking.findUnique({ where: { id: bookingId } }));
    let imported = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(imported.recurrenceId).toBeNull();
    expect(imported.destinationText).toBe('Egen plats');
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).toBeNull();

    await recurrence.set({
      isMultiDay: false, recurringStartDate: earlier, recurringEndDate: date, recurringDays: [0],
    });
    await waitUntil(async () => (await prisma.booking.findUnique({ where: { id: bookingId } }))?.recurrenceId === recurrenceId);
    await trip.set({
      car: firestore.collection('cars').doc(carId), byUser: firestore.collection('users').doc(userId),
      odo: 100, distance: 25, cost: 50, timestamp: new Date(`${date}T12:00:00Z`),
    });
    await waitUntil(async () => !!await prisma.trip.findUnique({ where: { id: tripId } }));
    imported = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(imported.destinationText).toBe('Egen plats');
    await parent.delete();
    await waitUntil(async () => !await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
    await recurrence.delete();
    await trip.delete();
    await waitUntil(async () => !await prisma.trip.findUnique({ where: { id: tripId } }));
  }, 30000);

  standalone('selects the later-created Firestore document for a historical overlap', async () => {
    if (!firestore) throw new Error('Firestore emulator is not initialized');
    const first = firestore.collection('date-car-bookings').doc(parentId);
    const second = firestore.collection('date-car-bookings').doc(secondParentId);
    const date = addCalendarDays(localClock().date, -3);
    const booking = {
      id: bookingId, startTime: 480, endTime: 540,
      byUser: firestore.collection('users').doc(userId),
    };
    const fields = { date, car: firestore.collection('cars').doc(carId) };
    await first.set({ ...fields, bookings: [booking] });
    await waitUntil(async () => !!await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
    await second.set({ ...fields, bookings: [{ ...booking, id: `${prefix}-newer-booking` }] });
    await waitUntil(async () => !!await prisma.dateCarBooking.findUnique({ where: { id: secondParentId } }));
    expect(await prisma.dateCarBooking.findUnique({ where: { id: parentId } })).toBeNull();
    await second.delete();
    await waitUntil(async () => !!await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
    await first.delete();
    await waitUntil(async () => !await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
  }, 30000);

  standalone('reconciles an offline deletion on listener restart', async () => {
    if (!firestore || !stop) throw new Error('Standalone listener is not initialized');
    const doc = firestore.collection('date-car-bookings').doc(parentId);
    await doc.set({
      date: '2031-02-03', car: firestore.collection('cars').doc(carId),
      bookings: [{
        id: bookingId, startTime: 480, endTime: 540,
        byUser: firestore.collection('users').doc(userId),
        users: [firestore.collection('users').doc(userId)],
      }],
    });
    await waitUntil(async () => !!await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
    stop();
    stop = undefined;
    await doc.delete();
    stop = listenToBookingChanges(firestore, projectId, dependencies);
    await waitUntil(async () => !await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
  }, 30000);
});
