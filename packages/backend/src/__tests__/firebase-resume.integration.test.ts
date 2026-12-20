import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import prisma from '../db/prisma';
import { startFirebaseListeners, type BookingSnapshotSource } from '../fb-sync/booking-listener';
import { assertBookingTestDatabase } from './booking-test-database';
import { addCalendarDays, localClock } from '../domain/time';
import { startOfLocalDate, syncCutoff } from '../fb-sync/calendar';

const enabled = process.env.FIREBASE_SYNC_EMULATOR_INTEGRATION === 'true' ? describe : describe.skip;

enabled('Firebase initial import and recovery', () => {
  const projectId = `demo-resume-${randomUUID()}`;
  const id = (suffix: string) => `${projectId}-${suffix}`;
  const userId = id('user');
  const carId = id('car');
  const oldParentId = id('old-parent');
  const recentParentId = id('recent-parent');
  const futureParentId = id('future-parent');
  const bookingId = id('booking');
  const oldTripId = id('old-trip');
  const recentTripId = id('recent-trip');
  const oldRecurrenceId = id('old-recurrence');
  const timezone = 'Europe/Stockholm';
  let firebase: ReturnType<typeof initializeApp>;
  let firestore: ReturnType<typeof getFirestore>;
  let stop: (() => void) | undefined;
  let safeDatabase = false;
  const queries: Array<{
    collection: string;
    value: string | Date;
    fail?: (error: Error) => void;
  }> = [];
  const failures: unknown[] = [];

  const waitUntil = async (condition: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Timed out waiting for Firebase recovery');
  };

  beforeAll(async () => {
    if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18574') {
      throw new Error('Recovery tests require the isolated local Firestore emulator');
    }
    await assertBookingTestDatabase();
    const database = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
    if (!database.startsWith('ghcarpool_fbsync_test_')) throw new Error('Recovery tests require an isolated database');
    safeDatabase = true;
    firebase = initializeApp({ projectId }, projectId);
    firestore = getFirestore(firebase);
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.invalid` } });
    await prisma.car.create({ data: { id: carId, name: carId } });
  });

  afterAll(async () => {
    stop?.();
    if (firestore) {
      const batch = firestore.batch();
      for (const [collection, ids] of [
        ['date-car-bookings', [oldParentId, recentParentId, futureParentId]],
        ['trips', [oldTripId, recentTripId]],
        ['recurrence', [oldRecurrenceId]],
      ] as const) {
        for (const docId of ids) batch.delete(firestore.collection(collection).doc(docId));
      }
      await batch.commit();
    }
    if (safeDatabase) {
      await prisma.firebaseSyncBookingDocument.deleteMany({ where: { projectId } });
      await prisma.dateCarBooking.deleteMany({ where: { carId } });
      await prisma.firebaseSyncTripDocument.deleteMany({ where: { projectId } });
      await prisma.trip.deleteMany({ where: { carId } });
      await prisma.firebaseSyncRecurrenceDocument.deleteMany({ where: { projectId } });
      await prisma.recurrence.deleteMany({ where: { id: oldRecurrenceId } });
      await prisma.firebaseSyncState.deleteMany({ where: { projectId } });
      await prisma.car.deleteMany({ where: { id: carId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    if (firebase) await deleteApp(firebase);
    await prisma.$disconnect();
  });

  it('does not mark an incomplete initial import as finished', async () => {
    const incompleteProject = id('incomplete');
    const callbacks = new Map<string, (snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void>();
    const queriesForTest: Array<{ collection: string; value: string | Date }> = [];
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const source: BookingSnapshotSource = {
      collection: collection => ({
        where: (_field, _operator, value) => {
          queriesForTest.push({ collection, value });
          return { onSnapshot: onNext => { callbacks.set(collection, onNext); return () => {}; } };
        },
      }),
    };
    let close = await startFirebaseListeners(source, incompleteProject, timezone, failure => { failures.push(failure); });
    try {
      callbacks.get('recurrence')!({ docs: [] });
      callbacks.get('trips')!({ docs: [] });
      callbacks.get('date-car-bookings')!({ docs: [{ id: id('invalid'), data: () => ({ date: 'invalid' }) }] });
      await waitUntil(async () => error.mock.calls.some(([, details]) => details?.code === 'INVALID_DATE'));
      expect(await prisma.firebaseSyncState.findUnique({ where: { projectId: incompleteProject } })).toBeNull();
      close();
      close = await startFirebaseListeners(source, incompleteProject, timezone, failure => { failures.push(failure); });
      expect(queriesForTest.slice(-3).find(query => query.collection === 'date-car-bookings')?.value)
        .toBe(syncCutoff(timezone, 'initial'));
      expect(failures).toEqual([]);
    } finally {
      close();
      error.mockRestore();
      await prisma.firebaseSyncState.deleteMany({ where: { projectId: incompleteProject } });
    }
  }, 30000);

  it('imports one year once and reconnects using only 30 days, preserving older records', async () => {
    const today = localClock(new Date(), timezone).date;
    const oldDate = addCalendarDays(today, -100);
    const recentDate = addCalendarDays(today, -5);
    const futureDate = addCalendarDays(today, 3);
    const car = firestore.collection('cars').doc(carId);
    const user = firestore.collection('users').doc(userId);
    const batch = firestore.batch();
    batch.set(firestore.collection('recurrence').doc(oldRecurrenceId), {
      isMultiDay: false, recurringStartDate: oldDate, recurringEndDate: oldDate, recurringDays: [0],
    });
    const trip = { car, byUser: user, users: [user], odo: 100, distance: 25, cost: 50 };
    batch.set(firestore.collection('trips').doc(oldTripId), { ...trip, timestamp: new Date(`${oldDate}T12:00:00Z`) });
    batch.set(firestore.collection('trips').doc(recentTripId), { ...trip, timestamp: new Date(`${recentDate}T12:00:00Z`) });
    batch.set(firestore.collection('date-car-bookings').doc(oldParentId), { date: oldDate, car, bookings: [] });
    const booking = {
      id: bookingId, startTime: 480, endTime: 540, byUser: user,
      logged: firestore.collection('trips').doc(oldTripId), recurrenceId: oldRecurrenceId,
    };
    batch.set(firestore.collection('date-car-bookings').doc(recentParentId), { date: recentDate, car, bookings: [booking] });
    batch.set(firestore.collection('date-car-bookings').doc(futureParentId), { date: futureDate, car, bookings: [] });
    await batch.commit();

    const source: BookingSnapshotSource = {
      collection: collection => ({
        where: (field, operator, value) => ({
          onSnapshot: (onNext, onError) => {
            const query = { collection, value, fail: onError };
            queries.push(query);
            return firestore.collection(collection).where(field, operator, value).onSnapshot(onNext, onError);
          },
        }),
      }),
    };
    stop = await startFirebaseListeners(source, projectId, timezone, error => { failures.push(error); });
    const initial = syncCutoff(timezone, 'initial');
    const recent = syncCutoff(timezone, 'recent');
    await waitUntil(async () => !!await prisma.firebaseSyncState.findUnique({ where: { projectId } })
      && queries.length >= 6);
    expect(queries.slice(0, 3).find(query => query.collection === 'date-car-bookings')?.value).toBe(initial);
    expect(queries.slice(3, 6).find(query => query.collection === 'date-car-bookings')?.value).toBe(recent);
    await waitUntil(async () => {
      const item = await prisma.booking.findUnique({ where: { id: bookingId } });
      return item?.recurrenceId === oldRecurrenceId && item.logged === oldTripId;
    });
    expect(await prisma.dateCarBooking.findUnique({ where: { id: oldParentId } })).not.toBeNull();
    expect(await prisma.trip.findUnique({ where: { id: oldTripId } })).not.toBeNull();

    stop();
    const changes = firestore.batch();
    changes.update(firestore.collection('trips').doc(recentTripId), { odo: 111 });
    changes.update(firestore.collection('date-car-bookings').doc(recentParentId), {
      bookings: [{ ...booking, startTime: 600, endTime: 660 }],
    });
    changes.delete(firestore.collection('date-car-bookings').doc(futureParentId));
    await changes.commit();

    const beforeRestart = queries.length;
    stop = await startFirebaseListeners(source, projectId, timezone, error => { failures.push(error); });
    const restarted = queries.slice(beforeRestart);
    expect(restarted).toHaveLength(3);
    expect(restarted.find(query => query.collection === 'date-car-bookings')?.value).toBe(recent);
    expect(restarted.find(query => query.collection === 'recurrence')?.value).toBe(recent);
    expect(restarted.find(query => query.collection === 'trips')?.value)
      .toEqual(startOfLocalDate(recent, timezone));
    await waitUntil(async () =>
      (await prisma.trip.findUnique({ where: { id: recentTripId } }))?.odo === 111
      && (await prisma.booking.findUnique({ where: { id: bookingId } }))?.startTime === 600
      && !await prisma.dateCarBooking.findUnique({ where: { id: futureParentId } }));
    const resumedBooking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(resumedBooking.recurrenceId).toBe(oldRecurrenceId);
    expect(resumedBooking.logged).toBe(oldTripId);
    expect(await prisma.dateCarBooking.findUnique({ where: { id: oldParentId } })).not.toBeNull();

    const bookingQuery = restarted.find(query => query.collection === 'date-car-bookings');
    bookingQuery?.fail?.(new Error('simulated listener interruption'));
    await waitUntil(async () => queries.length > beforeRestart + 3);
    expect(queries.at(-1)).toMatchObject({ collection: 'date-car-bookings', value: recent });
    expect(failures).toEqual([]);
  }, 60000);
});
