import {
  collection, doc, getDocsFromServer, query, refEqual, runTransaction, where
} from 'firebase/firestore';
import { db } from '@/db/firebase';

export async function deleteLatestTrip(carId: string, tripId: string, userId: string) {
  const carRef = doc(db, 'cars', carId);
  const tripRef = doc(db, 'trips', tripId);
  const userRef = doc(db, 'users', userId);
  const [trips, bookings] = await Promise.all([
    getDocsFromServer(query(collection(db, 'trips'), where('car', '==', carRef))),
    getDocsFromServer(query(collection(db, 'date-car-bookings'), where('car', '==', carRef)))
  ]);

  const trip = trips.docs.find(snapshot => snapshot.id === tripId);
  if (!trip || !trip.data().byUser || !refEqual(trip.data().byUser, userRef)) {
    throw new Error('Resan finns inte längre eller tillhör inte dig.');
  }
  const odometer = trip.data().odo;
  if (typeof odometer !== 'number' || trips.docs.some(snapshot =>
    snapshot.id !== tripId && snapshot.data().odo >= odometer
  )) {
    throw new Error('Resan är inte längre bilens senaste loggning. Uppdatera sidan och försök igen.');
  }

  const linkedBookings = bookings.docs.filter(snapshot =>
    snapshot.data().bookings.some(booking => booking.logged && refEqual(booking.logged, tripRef))
  );

  await runTransaction(db, async transaction => {
    const [currentTrip, ...currentBookings] = await Promise.all([
      transaction.get(tripRef),
      ...linkedBookings.map(snapshot => transaction.get(snapshot.ref))
    ]);

    if (!currentTrip.exists() || !currentTrip.data().byUser ||
        !refEqual(currentTrip.data().byUser, userRef) ||
        !refEqual(currentTrip.data().car, carRef) || currentTrip.data().odo !== odometer) {
      throw new Error('Resan har ändrats. Uppdatera sidan och försök igen.');
    }

    for (const snapshot of currentBookings) {
      if (!snapshot.exists()) {
        throw new Error('En kopplad bokning har ändrats. Uppdatera sidan och försök igen.');
      }
      const updatedBookings = snapshot.data().bookings.map(booking => {
        if (!booking.logged || !refEqual(booking.logged, tripRef)) return booking;
        const { logged, ...unlinkedBooking } = booking;
        return unlinkedBooking;
      });
      transaction.update(snapshot.ref, { bookings: updatedBookings });
    }
    transaction.delete(tripRef);
  });
}
