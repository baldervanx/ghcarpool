import { addDays, differenceInCalendarDays, format, parseISO } from 'date-fns';
import {
  collection, doc, refEqual, runTransaction, serverTimestamp,
  type DocumentReference,
} from 'firebase/firestore';
import { db } from '@/db/firebase';
import type { DateCarBooking } from '@/store';
import type { BookingForLogging } from '@/lib/select-booking-to-log';

export class TripSaveError extends Error {}

interface TripData {
  car: DocumentReference;
  users: DocumentReference[];
  odo: number;
  distance: number;
  cost: number;
  comment: string;
  byUser: DocumentReference;
}

export async function saveTrip(
  tripRef: DocumentReference,
  tripData: TripData,
  booking: BookingForLogging | null,
  bookings: DateCarBooking[],
) {
  await runTransaction(db, async transaction => {
    const existingTrip = await transaction.get(tripRef);
    if (existingTrip.exists()) {
      throw new TripSaveError('Den här loggningen kan redan ha sparats. Kontrollera reseloggen innan du försöker igen.');
    }

    const updates: Array<{ ref: DocumentReference; bookings: unknown[] }> = [];
    if (booking) {
      const selectedRef = doc(db, 'date-car-bookings', booking.parent_id);
      const selectedSnapshot = await transaction.get(selectedRef);
      if (!selectedSnapshot.exists() || !refEqual(selectedSnapshot.data().car, tripData.car)) {
        throw new TripSaveError('Bokningsdagen finns inte längre eller tillhör en annan bil. Ladda om sidan.');
      }
      const selectedMatches = selectedSnapshot.data().bookings.filter(b => b.id === booking.id);
      const selected = selectedMatches[0];
      if (selectedMatches.length !== 1 || selectedSnapshot.data().date !== booking.date ||
          selected.startTime !== booking.startTime || selected.endTime !== booking.endTime ||
          (selected.recurrenceId || null) !== (booking.recurrenceId || null)) {
        throw new TripSaveError('Bokningen har ändrats eller tagits bort. Ladda om sidan.');
      }
      if (selected.logged) {
        throw new TripSaveError('Bokningen är redan kopplad till en loggning. Ladda om sidan.');
      }

      let isMultiDay = false;
      if (selected.recurrenceId) {
        const recurrence = await transaction.get(doc(db, 'recurrence', selected.recurrenceId));
        if (!recurrence.exists() || typeof recurrence.data().isMultiDay !== 'boolean') {
          throw new TripSaveError('Bokningsserien kunde inte läsas. Ladda om sidan.');
        }
        isMultiDay = recurrence.data().isMultiDay;
        if (isMultiDay) {
          const data = recurrence.data();
          if (typeof data.recurringStartDate !== 'string' || typeof data.recurringEndDate !== 'string') {
            throw new TripSaveError('Bokningsserien är ofullständig. Ladda om sidan.');
          }
          const start = parseISO(data.recurringStartDate);
          const days = differenceInCalendarDays(parseISO(data.recurringEndDate), start);
          const series = bookings.filter(day =>
            day.car.id === tripData.car.id && day.bookings.some(b => b.recurrenceId === selected.recurrenceId));
          if (!Number.isInteger(days) || days < 1 || days + 1 > 499 || series.length !== days + 1 ||
              booking.date !== data.recurringEndDate ||
              Array.from({ length: days + 1 }, (_, index) => format(addDays(start, index), 'yyyy-MM-dd'))
                .some(date => series.filter(day => day.date === date).length !== 1)) {
            throw new TripSaveError('Hela flerdagarsbokningen är inte laddad. Ingen loggning har sparats.');
          }
          const snapshots = await Promise.all(series.map(day =>
            day.id === booking.parent_id
              ? Promise.resolve(selectedSnapshot)
              : transaction.get(doc(db, 'date-car-bookings', day.id))));
          for (let index = 0; index < snapshots.length; index++) {
            const snapshot = snapshots[index];
            if (!snapshot.exists() || snapshot.data().date !== series[index].date ||
                !refEqual(snapshot.data().car, tripData.car)) {
              throw new TripSaveError('En bokningsdag har ändrats. Ladda om sidan.');
            }
            const current = snapshot.data().bookings.filter(b => b.recurrenceId === selected.recurrenceId);
            if (current.length !== 1 || current[0].logged) {
              throw new TripSaveError('En bokningsdag saknas eller är redan kopplad till en loggning. Ladda om sidan.');
            }
            updates.push({
              ref: snapshot.ref,
              bookings: snapshot.data().bookings.map(b =>
                b.id === current[0].id ? { ...b, logged: tripRef } : b),
            });
          }
        }
      }

      if (!isMultiDay) {
        updates.push({
          ref: selectedSnapshot.ref,
          bookings: selectedSnapshot.data().bookings.map(b =>
            b.id === booking.id ? { ...b, logged: tripRef } : b),
        });
      }
    }

    transaction.set(tripRef, { ...tripData, timestamp: serverTimestamp() });
    for (const update of updates) {
      transaction.update(update.ref, { bookings: update.bookings });
    }
  });
}

export const createTripReference = () => doc(collection(db, 'trips'));
