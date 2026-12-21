// Create a new hook: use-listen-to-bookings.ts
import { useEffect, useRef, useCallback } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import {
  collection,
  query,
  orderBy,
  where,
  onSnapshot,
} from 'firebase/firestore';
import { db } from '@/db/firebase';
import {
  setBookingsLoading,
  setBookingsRange,
  addOrUpdateBooking,
  removeBooking, addMultipleBookings
} from '../store';
import {addDays, format, startOfDay} from "date-fns";
import {recordBookingDiagnostic, recordBookingDiagnosticError} from '@/lib/booking-diagnostics';

const convertBooking = (doc) => {
  const data = doc.data();
  return {
    id: doc.id,
    date: data.date,
    car: { id: data.car.id },
    bookings: data.bookings.map(booking => ({
      ...booking,
      logged: booking.logged?.id,
      users: booking.users.map(user => ({ id: user.id })),
      byUser: { id: booking.byUser.id },
      parent_id: doc.id
    }))
  };
};

export function useListenToBookings() {
  const dispatch = useDispatch();
  const unsubscribeRef = useRef(null);
  // Only subscribe when authenticated; re-subscribe when the user changes.
  const uid = useSelector((state) => state.auth.user?.uid);
  // Perf instrumentation: measure time-to-first-snapshot.
  const subscribeStartRef = useRef(0);
  const firstSnapshotLoggedRef = useRef(false);

  const handleSnapshot = useCallback((snapshot) => {
    recordBookingDiagnostic(
      `Bokningslyssnare: snapshot mottagen (dokument=${snapshot.size}, cache=${snapshot.metadata.fromCache}, väntande skrivningar=${snapshot.metadata.hasPendingWrites})`
    );
    if (!firstSnapshotLoggedRef.current) {
      firstSnapshotLoggedRef.current = true;
      const elapsed = Math.round(performance.now() - subscribeStartRef.current);
      console.log(
        `[perf] bookings first snapshot in ${elapsed}ms ` +
        `(docs=${snapshot.size}, fromCache=${snapshot.metadata.fromCache})`
      );
    }
    dispatch(setBookingsLoading(false));

    const addedBookings = [];
    const modifiedBookings = [];
    const removedBookings = [];

    snapshot.docChanges().forEach((change) => {
      const booking = convertBooking(change.doc);

      switch (change.type) {
        case 'added':
          addedBookings.push(booking);
          break;
        case 'modified':
          modifiedBookings.push(booking);
          break;
        case 'removed':
          removedBookings.push(booking);
          break;
      }
    });

    if (addedBookings.length > 0) {
      dispatch(addMultipleBookings(addedBookings));
    }
    if (modifiedBookings.length > 0) {
      modifiedBookings.forEach(booking => dispatch(addOrUpdateBooking(booking)));
    }
    if (removedBookings.length > 0) {
      removedBookings.forEach(booking => dispatch(removeBooking(booking)));
    }
    recordBookingDiagnostic(
      `Bokningslyssnare: tillstånd uppdaterat (tillagda=${addedBookings.length}, ändrade=${modifiedBookings.length}, borttagna=${removedBookings.length})`
    );
  }, [dispatch]);

  useEffect(() => {
    // Don't subscribe before the user is authenticated. Doing so fires the
    // Firestore query while unauthenticated, which fails with permission-denied
    // and terminates the listener for good (data stays blank until full reload).
    if (!uid) {
      return;
    }

    dispatch(setBookingsLoading(true));
    const daysPerPage = 14;
    const pageCount = 8;
    const pastDays = daysPerPage + 1; // Currently only showing 2 weeks of history
    const totalDays = daysPerPage * pageCount; // About 3 months

    const startDateAsDate = addDays(startOfDay(new Date()), -pastDays);
    const startDate = format(startDateAsDate, 'yyyy-MM-dd');
    const endDate = format(addDays(startDateAsDate, totalDays), 'yyyy-MM-dd');
    dispatch(setBookingsRange({startDate, endDate}));

    const bookingsRef = collection(db, 'date-car-bookings');

    const q = query(
      bookingsRef,
      where('date', '>=', startDate),
      where('date', '<=', endDate),
      orderBy('date', 'asc')
    );

    console.log(`Loading bookings for ${startDate}-${endDate}`);
    subscribeStartRef.current = performance.now();
    firstSnapshotLoggedRef.current = false;
    unsubscribeRef.current = onSnapshot(
      q,
      handleSnapshot,
      (error) => {
        recordBookingDiagnosticError('Bokningslyssnare: fel', error);
        console.error('Error fetching bookings:', error);
        dispatch(setBookingsLoading(false));
      }
    );

    return () => {
      if (unsubscribeRef.current) {
        console.log("Unsubscribing bookings");
        unsubscribeRef.current();
        unsubscribeRef.current = null;
      }
    };
  }, [uid]);
}
