import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doc, runTransaction } from 'firebase/firestore';
import * as firestore from 'firebase/firestore';
import { db } from '@/db/firebase';
import { getCollectionDocs, resetMockData } from '@/test/mocks';
import type { DateCarBooking } from '@/store';
import { saveTrip } from './save-trip';

const car = doc(db, 'cars', 'car');
const user = doc(db, 'users', 'user');
const tripRef = doc(db, 'trips', 'trip');
const tripData = { car, byUser: user, users: [user], odo: 100, distance: 10, cost: 10, comment: '' };
const days: DateCarBooking[] = [19, 20, 21].map((date, index) => ({
  id: `day-${index}`, date: `2026-12-${date}`, car: { id: 'car' },
  bookings: [{
    id: `booking-${index}`, users: [{ id: 'user' }], byUser: { id: 'user' },
    startTime: index === 0 ? 480 : 0, endTime: index === 2 ? 600 : 1440,
    distance: index === 2 ? 10 : 0, destination: '', recurrenceId: 'series',
  }],
}));
const chosen = { ...days[2].bookings[0], parent_id: days[2].id, date: days[2].date, car: days[2].car };

async function seedSeries() {
  await runTransaction(db, async transaction => {
    transaction.set(doc(db, 'recurrence', 'series'), {
      isMultiDay: true, recurringStartDate: days[0].date, recurringEndDate: days[2].date,
    });
    days.forEach(day => transaction.set(doc(db, 'date-car-bookings', day.id), { ...day, car }));
  });
}

beforeEach(() => resetMockData());
afterEach(() => vi.restoreAllMocks());

describe('saveTrip', () => {
  it('creates a trip and links every day of a complete multi-day booking atomically', async () => {
    await seedSeries();
    await saveTrip(tripRef, tripData, chosen, days);
    expect(getCollectionDocs('trips')).toHaveLength(1);
    expect(getCollectionDocs('date-car-bookings').every(day =>
      day.bookings[0].logged.id === tripRef.id)).toBe(true);
  });

  it('creates a trip and links one ordinary booking without changing other bookings', async () => {
    const single = { ...chosen, recurrenceId: undefined };
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', chosen.parent_id), {
        date: chosen.date, car, bookings: [single, { ...single, id: 'other' }],
      });
    });
    await saveTrip(tripRef, tripData, single, days);
    expect(getCollectionDocs('trips')).toHaveLength(1);
    const saved = getCollectionDocs('date-car-bookings')[0].bookings;
    expect(saved[0].logged.id).toBe('trip');
    expect(saved[1].logged).toBeUndefined();
  });

  it('links only the selected occurrence of a recurring series', async () => {
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'recurrence', 'series'), { isMultiDay: false });
      days.forEach(day => transaction.set(doc(db, 'date-car-bookings', day.id), { ...day, car }));
    });
    await saveTrip(tripRef, tripData, chosen, days);
    const saved = getCollectionDocs('date-car-bookings');
    expect(saved.find(day => day.id === days[2].id)?.bookings[0].logged.id).toBe('trip');
    expect(saved.find(day => day.id === days[0].id)?.bookings[0].logged).toBeUndefined();
  });

  it('refuses incomplete or already-linked series without saving any part', async () => {
    await seedSeries();
    await expect(saveTrip(tripRef, tripData, chosen, days.slice(1))).rejects.toThrow('inte laddad');
    expect(getCollectionDocs('trips')).toHaveLength(0);
    await runTransaction(db, async transaction => {
      const ref = doc(db, 'date-car-bookings', days[0].id);
      const snapshot = await transaction.get(ref);
      transaction.update(ref, { bookings: [{ ...snapshot.data().bookings[0], logged: doc(db, 'trips', 'other') }] });
    });
    await expect(saveTrip(tripRef, tripData, chosen, days)).rejects.toThrow('redan kopplad');
    expect(getCollectionDocs('trips')).toHaveLength(0);
    expect(getCollectionDocs('date-car-bookings').find(day => day.id === days[2].id)?.bookings[0].logged).toBeUndefined();
  });

  it('rejects a stale or missing selected booking without saving a trip', async () => {
    await seedSeries();
    await expect(saveTrip(tripRef, tripData, { ...chosen, endTime: 615 }, days)).rejects.toThrow('har ändrats');
    await expect(saveTrip(tripRef, tripData, { ...chosen, id: 'missing' }, days)).rejects.toThrow('har ändrats');
    expect(getCollectionDocs('trips')).toHaveLength(0);
  });

  it('does not duplicate a trip when a save is retried using the same reference', async () => {
    await saveTrip(tripRef, tripData, null, []);
    await expect(saveTrip(tripRef, tripData, null, [])).rejects.toThrow('redan ha sparats');
    expect(getCollectionDocs('trips')).toHaveLength(1);
  });

  it('does not persist any writes if the transaction fails before commit', async () => {
    await seedSeries();
    const original = firestore.runTransaction;
    vi.spyOn(firestore, 'runTransaction').mockImplementationOnce((database, callback) =>
      original(database, async transaction => {
        await callback(transaction);
        throw new Error('transaction failed');
      }));
    await expect(saveTrip(tripRef, tripData, chosen, days)).rejects.toThrow('transaction failed');
    expect(getCollectionDocs('trips')).toHaveLength(0);
    expect(getCollectionDocs('date-car-bookings').every(day => !day.bookings[0].logged)).toBe(true);
  });
});
