import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import prisma from '../db/prisma';
import { prepareFirebaseReadDatabase } from '../scripts/prepare-firebase-read-db';
import { assertBookingTestDatabase } from './booking-test-database';

const enabled = process.env.FIREBASE_SYNC_TEST_DATABASE === 'true' ? describe : describe.skip;

enabled('Firebase read database preparation', () => {
  const projectId = 'demo-prepare';
  const database = 'ghcarpool_fbsync_test_prepare';
  const prefix = `prepare-${randomUUID()}`;
  const env = {
    NODE_ENV: 'test',
    DATABASE_URL: process.env.DATABASE_URL,
    FIREBASE_SYNC: 'emulator',
    FIREBASE_SYNC_PROJECT_ID: projectId,
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:18574',
  };
  const confirm = ['--confirm-reset', projectId, database];
  let safe = false;

  beforeAll(async () => {
    await assertBookingTestDatabase();
    const url = new URL(process.env.DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '55491' || url.pathname !== `/${database}`) {
      throw new Error('Preparation tests require the dedicated local preparation database');
    }
    safe = true;
    await prisma.user.create({ data: { id: prefix, email: `${prefix}@test.invalid` } });
    await prisma.car.create({ data: { id: prefix, name: prefix } });
    await prisma.destination.create({ data: { id: prefix, name: prefix } });
    await prisma.recurrence.create({
      data: { id: prefix, recurringStartDate: '2031-02-01', recurringEndDate: '2031-02-10', recurringDays: [0] },
    });
    await prisma.dateCarBooking.create({ data: { id: prefix, date: '2031-02-03', carId: prefix } });
    await prisma.booking.create({
      data: {
        id: prefix, parentId: prefix, startTime: 480, endTime: 540,
        byUserId: prefix, recurrenceId: prefix, destinationId: prefix,
        users: { create: { userId: prefix } },
      },
    });
    await prisma.trip.create({
      data: { id: prefix, carId: prefix, byUserId: prefix, odo: 100, distance: 25, cost: 50,
        users: { create: { userId: prefix } } },
    });
  });

  afterAll(async () => {
    if (safe) {
      await prisma.firebaseSyncState.deleteMany({ where: { projectId } });
      await prisma.dateCarBooking.deleteMany({ where: { id: prefix } });
      await prisma.trip.deleteMany({ where: { id: prefix } });
      await prisma.recurrence.deleteMany({ where: { id: prefix } });
      await prisma.destination.deleteMany({ where: { id: prefix } });
      await prisma.car.deleteMany({ where: { id: prefix } });
      await prisma.user.deleteMany({ where: { id: prefix } });
    }
    await prisma.$disconnect();
  });

  it('refuses missing confirmation, active listeners and previously synchronized databases', async () => {
    await expect(prepareFirebaseReadDatabase(env, [])).rejects.toThrow('Confirm');
    const lease = new Client({ connectionString: env.DATABASE_URL });
    await lease.connect();
    try {
      await lease.query("SELECT pg_advisory_lock(hashtextextended('firebase-booking-listener', 0))");
      await expect(prepareFirebaseReadDatabase(env, confirm)).rejects.toThrow('synchronization is running');
    } finally {
      await lease.end();
    }
    await prisma.firebaseSyncState.create({ data: { projectId } });
    await expect(prepareFirebaseReadDatabase(env, confirm)).rejects.toThrow('already contains');
    expect(await prisma.booking.findUnique({ where: { id: prefix } })).not.toBeNull();
    await prisma.firebaseSyncState.delete({ where: { projectId } });
  });

  it('rolls back earlier deletions if a later table is locked', async () => {
    const lease = new Client({ connectionString: env.DATABASE_URL });
    await lease.connect();
    try {
      await lease.query('BEGIN');
      await lease.query('LOCK TABLE "Trip" IN ACCESS EXCLUSIVE MODE');
      await expect(prepareFirebaseReadDatabase(env, confirm)).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await lease.query('ROLLBACK');
      await lease.end();
    }
    expect(await prisma.booking.findUnique({ where: { id: prefix } })).not.toBeNull();
    expect(await prisma.bookingUser.count({ where: { bookingId: prefix } })).toBe(1);
    expect(await prisma.trip.findUnique({ where: { id: prefix } })).not.toBeNull();
  }, 20000);

  it('clears only booking, trip and series data and preserves reference data', async () => {
    await prepareFirebaseReadDatabase(env, confirm);
    expect(await prisma.booking.findUnique({ where: { id: prefix } })).toBeNull();
    expect(await prisma.dateCarBooking.findUnique({ where: { id: prefix } })).toBeNull();
    expect(await prisma.trip.findUnique({ where: { id: prefix } })).toBeNull();
    expect(await prisma.recurrence.findUnique({ where: { id: prefix } })).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: prefix } })).not.toBeNull();
    expect(await prisma.car.findUnique({ where: { id: prefix } })).not.toBeNull();
    expect(await prisma.destination.findUnique({ where: { id: prefix } })).not.toBeNull();
  });
});
