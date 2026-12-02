import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import prisma from '../db/prisma';
import { listenToBookingChanges } from '../fb-sync/booking-listener';
import { assertBookingTestDatabase } from './booking-test-database';

const enabled = process.env.FIREBASE_SYNC_EMULATOR_INTEGRATION === 'true' ? describe : describe.skip;

enabled('Firestore to PostgreSQL integration', () => {
  const projectId = 'demo-carpool';
  const prefix = `emulator-${randomUUID()}`;
  const userId = `${prefix}-user`;
  const carId = `${prefix}-car`;
  const parentId = `${prefix}-parent`;
  const bookingId = `${prefix}-booking`;
  let firebase: ReturnType<typeof initializeApp> | undefined;
  let firestore: ReturnType<typeof getFirestore> | undefined;
  let stop: (() => void) | undefined;
  let safeDatabase = false;

  const waitUntil = async (condition: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Timed out waiting for Firestore import');
  };

  beforeAll(async () => {
    if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:18573') {
      throw new Error('Integration test requires the local Firestore emulator on port 18573');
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
      stop = listenToBookingChanges(firestore, projectId);
    }
  });

  afterAll(async () => {
    stop?.();
    if (firestore) await firestore.collection('date-car-bookings').doc(parentId).delete();
    if (safeDatabase) {
      await prisma.firebaseSyncBookingDocument.deleteMany({ where: { projectId, id: parentId } });
      await prisma.dateCarBooking.deleteMany({ where: { id: parentId } });
      await prisma.car.deleteMany({ where: { id: carId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    if (firebase) await deleteApp(firebase);
    await prisma.$disconnect();
  });

  it('imports real Firestore additions, edits and removals', async () => {
    if (!firestore) throw new Error('Firestore emulator is not initialized');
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

    await doc.delete();
    await waitUntil(async () => !await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
  }, 30000);

  const standalone = process.env.FIREBASE_SYNC_SERVER_INTEGRATION === 'true' ? it.skip : it;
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
    stop = listenToBookingChanges(firestore, projectId);
    await waitUntil(async () => !await prisma.dateCarBooking.findUnique({ where: { id: parentId } }));
  }, 30000);
});
