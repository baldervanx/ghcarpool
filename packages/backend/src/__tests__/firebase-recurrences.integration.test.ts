import { randomUUID } from 'node:crypto';
import prisma from '../db/prisma';
import { importBookingSnapshot } from '../fb-sync/bookings';
import { importRecurrenceSnapshot } from '../fb-sync/recurrences';
import * as sse from '../lib/sse';
import { assertBookingTestDatabase } from './booking-test-database';
import { addCalendarDays, localClock } from '../domain/time';

const prefix = `fb-recurrence-${randomUUID()}`;
const projectId = `demo-${prefix}`;
const userId = `${prefix}-user`;
const carId = `${prefix}-car`;
const recurrenceId = `${prefix}-recurrence`;
const otherId = `${prefix}-other`;
const parentId = `${prefix}-parent`;
const bookingId = `${prefix}-booking`;
const ref = (collection: string, id: string) => ({ id, path: `${collection}/${id}` });
const document = (id = recurrenceId, changes: Record<string, unknown> = {}) => ({
  id,
  data: {
    isMultiDay: false, recurringStartDate: '2031-02-03', recurringEndDate: '2031-02-10',
    recurringDays: [0], createdAt: new Date('2031-01-01T10:00:00Z'), ...changes,
  },
});
const booking = () => ({
  id: parentId,
  data: {
    date: '2031-02-03', car: ref('cars', carId),
    bookings: [{
      id: bookingId, startTime: 480, endTime: 540,
      byUser: ref('users', userId), recurrenceId,
    }],
  },
});

const isolated = process.env.FIREBASE_SYNC_TEST_DATABASE === 'true' ? describe : describe.skip;

isolated('Firebase recurrence import with isolated PostgreSQL', () => {
  let safeDatabase = false;
  beforeAll(async () => {
    await assertBookingTestDatabase();
    const database = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
    if (!database.startsWith('ghcarpool_fbsync_test_')) {
      throw new Error('Firebase import tests require their own ghcarpool_fbsync_test_ database');
    }
    safeDatabase = true;
    await prisma.user.create({ data: { id: userId, email: `${userId}@test.invalid` } });
    await prisma.car.create({ data: { id: carId, name: carId } });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (!safeDatabase) return;
    await prisma.firebaseSyncBookingDocument.deleteMany({ where: { projectId } });
    await prisma.dateCarBooking.deleteMany({ where: { carId } });
    await prisma.firebaseSyncRecurrenceDocument.deleteMany({ where: { projectId } });
    await prisma.recurrence.deleteMany({ where: { id: { in: [recurrenceId, otherId] } } });
  });

  afterAll(async () => {
    if (safeDatabase) {
      await prisma.car.deleteMany({ where: { id: carId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    await prisma.$disconnect();
  });

  it('updates linked bookings and retains deleted series for reconciliation', async () => {
    await importRecurrenceSnapshot(projectId, [document(), document(otherId)]);
    await importBookingSnapshot(projectId, [booking()]);
    const events = jest.spyOn(sse, 'sendEvent');
    await importRecurrenceSnapshot(projectId, [document(), document(otherId)]);
    expect(events).not.toHaveBeenCalled();

    await importRecurrenceSnapshot(projectId, [document(recurrenceId, {
      isMultiDay: true, recurringEndDate: '2031-02-11', recurringDays: [1, 0],
    }), document(otherId)]);
    expect(events).toHaveBeenCalledWith(
      `bookings:${userId}`, 'update',
      expect.objectContaining({
        id: parentId,
        bookings: [expect.objectContaining({ id: bookingId, isMultiDay: true })],
      }),
    );
    const changed = await prisma.recurrence.findUniqueOrThrow({ where: { id: recurrenceId } });
    expect(changed.recurringDays).toEqual([0, 1]);
    expect(changed.recurringEndDate).toBe('2031-02-11');

    await importRecurrenceSnapshot(projectId, [document(otherId, { recurringEndDate: '2031-02-17' })]);
    expect(await prisma.recurrence.findUnique({ where: { id: recurrenceId } })).not.toBeNull();
    expect(await prisma.firebaseSyncRecurrenceDocument.findUnique({
      where: { projectId_id: { projectId, id: recurrenceId } },
    })).toMatchObject({ sourcePresent: false });
    expect((await prisma.recurrence.findUniqueOrThrow({ where: { id: otherId } })).recurringEndDate)
      .toBe('2031-02-17');

    await importBookingSnapshot(projectId, []);
    expect(await prisma.recurrence.findUnique({ where: { id: recurrenceId } })).not.toBeNull();
    expect(await prisma.firebaseSyncRecurrenceDocument.findUnique({
      where: { projectId_id: { projectId, id: recurrenceId } },
    })).toMatchObject({ sourcePresent: false });
    expect(await prisma.recurrence.findUnique({ where: { id: otherId } })).not.toBeNull();
  });

  it('does not suppress updates when linked recurrence content changes', async () => {
    const diagnostics = { traceId: 'fbsync-test', publishedParents: new Map<string, string>() };
    const importCached = () => importBookingSnapshot(
      projectId, [booking()], undefined, undefined, undefined, undefined, false, undefined, 'initial', diagnostics,
    );
    await importRecurrenceSnapshot(projectId, [document()]);
    await importCached();
    const events = jest.spyOn(sse, 'sendEvent');
    await importCached();
    expect(events).not.toHaveBeenCalled();
    await importRecurrenceSnapshot(projectId, [document(recurrenceId, { isMultiDay: true })], undefined, 'initial', diagnostics.traceId);
    expect(events).toHaveBeenCalledWith(
      `bookings:${userId}`, 'update',
      expect.objectContaining({ bookings: [expect.objectContaining({ isMultiDay: true })] }),
      diagnostics.traceId,
    );
    events.mockClear();
    await importCached();
    expect(events).toHaveBeenCalledWith(
      `bookings:${userId}`, 'update',
      expect.objectContaining({ bookings: [expect.objectContaining({ isMultiDay: true })] }),
      diagnostics.traceId,
    );
  });

  it('rejects invalid metadata and does not adopt an unrelated local series', async () => {
    await importRecurrenceSnapshot(projectId, [document()]);
    await expect(importRecurrenceSnapshot(projectId, [document(recurrenceId, { recurringDays: [0, 0] })]))
      .rejects.toMatchObject({ code: 'INVALID_RECURRENCE' });
    await expect(importRecurrenceSnapshot(projectId, [document(recurrenceId, { createdAt: null })]))
      .rejects.toMatchObject({ code: 'INVALID_TIMESTAMP' });
    expect((await prisma.recurrence.findUniqueOrThrow({ where: { id: recurrenceId } })).recurringDays)
      .toEqual([0]);
    await importRecurrenceSnapshot(projectId, []);
    await prisma.firebaseSyncRecurrenceDocument.delete({ where: { projectId_id: { projectId, id: recurrenceId } } });
    await prisma.recurrence.delete({ where: { id: recurrenceId } });
    await prisma.recurrence.create({
      data: { id: recurrenceId, recurringStartDate: '2030-01-01', recurringEndDate: '2030-01-02', recurringDays: [] },
    });
    await expect(importRecurrenceSnapshot(projectId, [document()]))
      .rejects.toMatchObject({ code: 'UNMANAGED_RECURRENCE' });
    await expect(importBookingSnapshot(projectId, [booking()]))
      .rejects.toMatchObject({ code: 'UNMANAGED_RECURRENCE' });
    expect((await prisma.recurrence.findUniqueOrThrow({ where: { id: recurrenceId } })).recurringStartDate)
      .toBe('2030-01-01');
  });

  it('quarantines only historical invalid series and blocks current bookings from using stale metadata', async () => {
    const today = localClock().date;
    const past = addCalendarDays(today, -10);
    const earlier = addCalendarDays(today, -20);
    const older = document(recurrenceId, { recurringStartDate: earlier, recurringEndDate: past });
    await importRecurrenceSnapshot(projectId, [older]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const invalid = document(recurrenceId, { recurringStartDate: past, recurringEndDate: earlier });
    await importRecurrenceSnapshot(projectId, [invalid, document(otherId)]);
    expect(warn).toHaveBeenCalledWith(
      '[firebase-sync] historical recurrence quarantined',
      { documentId: recurrenceId, code: 'INVALID_RECURRENCE' },
    );
    expect((await prisma.recurrence.findUniqueOrThrow({ where: { id: recurrenceId } })).recurringStartDate).toBe(earlier);
    expect(await prisma.recurrence.findUnique({ where: { id: otherId } })).not.toBeNull();
    await importRecurrenceSnapshot(projectId, [
      document(recurrenceId, { recurringStartDate: undefined, recurringEndDate: past }), document(otherId),
    ]);
    expect((await prisma.recurrence.findUniqueOrThrow({ where: { id: recurrenceId } })).recurringStartDate).toBe(earlier);
    await expect(importBookingSnapshot(projectId, [booking()], new Set([recurrenceId]), new Set([recurrenceId])))
      .rejects.toMatchObject({ code: 'INVALID_RECURRENCE' });
    const historical = booking();
    historical.data.date = past;
    await importBookingSnapshot(projectId, [historical], new Set([recurrenceId]), new Set([recurrenceId]));
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).recurrenceId).toBeNull();
    await expect(importRecurrenceSnapshot(projectId, [
      document(recurrenceId, { recurringStartDate: today, recurringEndDate: past }),
    ])).rejects.toMatchObject({ code: 'INVALID_RECURRENCE' });
  });

  it('rejects booking references until their series can be represented', async () => {
    await expect(importBookingSnapshot(projectId, [booking()]))
      .rejects.toMatchObject({ code: 'MISSING_RECURRENCE' });
    expect(await prisma.dateCarBooking.findUnique({ where: { id: parentId } })).toBeNull();
    await importRecurrenceSnapshot(projectId, [document()]);
    await importBookingSnapshot(projectId, [booking()]);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).recurrenceId)
      .toBe(recurrenceId);
  });

  it('does not use stale series metadata when it is outside the source query', async () => {
    await importRecurrenceSnapshot(projectId, [document()]);
    await expect(importBookingSnapshot(projectId, [booking()], new Set()))
      .rejects.toMatchObject({ code: 'MISSING_RECURRENCE' });
    const historical = booking();
    historical.data.date = addCalendarDays(localClock().date, -1);
    await importBookingSnapshot(projectId, [historical], new Set());
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).recurrenceId).toBeNull();
  });

  it('ignores and retains series that ended before the query window', async () => {
    const old = addCalendarDays(localClock().date, -400);
    await importRecurrenceSnapshot(projectId, [document(recurrenceId, {
      recurringStartDate: old, recurringEndDate: old,
    })]);
    expect(await prisma.recurrence.findUnique({ where: { id: recurrenceId } })).toBeNull();
    await prisma.recurrence.create({
      data: { id: recurrenceId, recurringStartDate: old, recurringEndDate: old, recurringDays: [0] },
    });
    await prisma.firebaseSyncRecurrenceDocument.create({ data: { projectId, id: recurrenceId } });
    await importRecurrenceSnapshot(projectId, []);
    expect(await prisma.firebaseSyncRecurrenceDocument.findUnique({
      where: { projectId_id: { projectId, id: recurrenceId } },
    })).toMatchObject({ sourcePresent: true });
  });

  it('keeps metadata when a deletion arrives before a historical booking', async () => {
    await importRecurrenceSnapshot(projectId, [document()]);
    await importRecurrenceSnapshot(projectId, []);
    await importBookingSnapshot(projectId, [booking()]);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).recurrenceId)
      .toBe(recurrenceId);
    await importRecurrenceSnapshot(projectId, [document(recurrenceId, { recurringEndDate: '2031-02-17' })]);
    expect(await prisma.firebaseSyncRecurrenceDocument.findUnique({
      where: { projectId_id: { projectId, id: recurrenceId } },
    })).toMatchObject({ sourcePresent: true });
    expect((await prisma.recurrence.findUniqueOrThrow({ where: { id: recurrenceId } })).recurringEndDate)
      .toBe('2031-02-17');
  });
});
