import React, {useEffect, useState, useMemo, useRef} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import {db} from '@/db/firebase';
import {
  collection,
  doc,
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  getDoc,
  getDocsFromServer,
  query,
  refEqual,
  runTransaction,
  serverTimestamp,
  Transaction,
  where,
} from 'firebase/firestore';
import {Card} from '@/components/ui/card';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Label} from '@/components/ui/label';
import {Checkbox} from '@/components/ui/checkbox';
import {CarSelector} from '@/components/CarSelector';
import {useDispatch, useSelector} from 'react-redux';
import UserSelector from '@/components/UserSelector';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type {AppStore, DateCarBooking, Booking} from '@/store';
import {setSelectedCar, setSelectedUsers} from '@/store';
import {addDays, differenceInCalendarDays, format, parseISO} from 'date-fns';
import {Info, OctagonAlert, TriangleAlert} from 'lucide-react';
import ConfirmationDialog from '@/components/confirmation-dialog';
import {TimeSelector} from "@/components/time-selector";
import {DestinationSelector} from "@/components/destination-selector";
import { startBookingTrace, type BookingTrace } from '@/lib/booking-diagnostics';

type BookingSaveStatus = { pending: boolean; notice: string | null };
let bookingSaveStatus: BookingSaveStatus = { pending: false, notice: null };
const bookingSaveListeners = new Set<(status: BookingSaveStatus) => void>();

function setBookingSaveStatus(status: BookingSaveStatus) {
  bookingSaveStatus = status;
  bookingSaveListeners.forEach(listener => listener(status));
}

async function runBookingTransaction<T>(trace: BookingTrace, callback: (transaction: Transaction) => Promise<T>): Promise<T> {
  trace.log('Transaktion startar');
  let attempt = 0;
  try {
    const result = await runTransaction(db, async transaction => {
      trace.log(`Försök ${++attempt}: transaktionsfunktion startar`);
      const value = await callback(transaction);
      trace.log(`Försök ${attempt}: transaktionsfunktion klar, väntar på Firestore`);
      return value;
    });
    trace.log('Transaktion bekräftad');
    return result;
  } catch (error) {
    trace.error('Transaktion misslyckades', error);
    throw error;
  }
}

async function readBookingDocument<AppModel, DbModel extends DocumentData>(
  transaction: Transaction,
  ref: DocumentReference<AppModel, DbModel>,
  trace: BookingTrace,
  label: string,
): Promise<DocumentSnapshot<AppModel, DbModel>> {
  trace.log(`${label}: läsning startar`);
  try {
    const result = await transaction.get(ref);
    trace.log(`${label}: läsning klar`);
    return result;
  } catch (error) {
    trace.error(`${label}: läsning misslyckades`, error);
    throw error;
  }
}

const BookTrip = () => {
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const location = useLocation();
  const {selectedCar, cars} = useSelector((state: AppStore) => state.car);
  const {user} = useSelector((state: AppStore) => state.auth);
  const {selectedUsers, users} = useSelector((state: AppStore) => state.user);
  const {bookings, loading: bookingsLoading} = useSelector((state: AppStore) => state.booking);
  const {trips} = useSelector((state: AppStore) => state.trip);
  const [bookingDate, setBookingDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [bookingStartTime, setBookingStartTime] = useState('');
  const [bookingEndTime, setBookingEndTime] = useState('');
  const [isRecurring, setIsRecurring] = useState(false);
  const [isMultiDay, setIsMultiDay] = useState(false);
  const [recurringDays, setRecurringDays] = useState([]);
  const [recurringEndDate, setRecurringEndDate] = useState('');
  const [distance, setDistance] = useState('');
  const [destination, setDestination] = useState('');
  const [comment, setComment] = useState<string>('');
  const [alerts, setAlerts] = useState([]);
  const [isEditing, setIsEditing] = useState(false);
  const [existingBooking, setExistingBooking] = useState<string>(null);
  const [storedDateCarBooking, setStoredDateCarBooking] = useState<DateCarBooking>(null);
  const [recurrenceId, setRecurrenceId] = useState(null);
  const [dialogState, setDialogState] = useState({
    isOpen: false,
    title: '',
    description: '',
    onConfirm: null,
    onCancel: null
  });
  const [isComitting, setIsComitting] = useState(false);
  const [saveStatus, setSaveStatus] = useState(bookingSaveStatus);
  const mounted = useRef(false);
  const [bookingToSwap, setBookingToSwap] = useState<Booking>(null);
  const [selectedTrip, setSelectedTrip] = useState<string>(null);
  const [editSource, setEditSource] = useState<{
    key: string;
    dateCarBooking: DateCarBooking;
    booking: Booking;
    bookings: DateCarBooking[];
  } | null>(null);
  const [editLoad, setEditLoad] = useState<{key: string; error: string | null} | null>(null);
  const editKey = location.state?.parent_id
    ? JSON.stringify([location.state.parent_id, location.state.booking_id])
    : null;

  const today = format(new Date(), 'yyyy-MM-dd');

  useEffect(() => {
    mounted.current = true;
    bookingSaveListeners.add(setSaveStatus);
    setSaveStatus(bookingSaveStatus);
    return () => {
      mounted.current = false;
      bookingSaveListeners.delete(setSaveStatus);
    };
  }, []);

  // Filter trips for current car
  const relevantTrips = useMemo(() => {
    if (!selectedCar || !trips) return [];
    return trips
        .filter(trip => trip.car.id === selectedCar)
        .sort((a, b) => b.odo - a.odo);
  }, [selectedCar, trips]);

  useEffect(() => {
    if (editKey) {
      if (editSource?.key === editKey || bookingsLoading) return;
      const {parent_id, booking_id} = location.state;
      const dateCarBooking = bookings.find(dcb => dcb.id === parent_id);
      const booking = dateCarBooking?.bookings.find(b => b.id === booking_id);
      if (dateCarBooking && booking) {
        setEditSource({key: editKey, dateCarBooking, booking, bookings});
      }
    } else if (location.state?.car) {
      const {car, date} = location.state;
      dispatch(setSelectedCar(car));
      setBookingDate(format(date, 'yyyy-MM-dd'));
      dispatch(setSelectedUsers([user.user_id]));
    } else {
      dispatch(setSelectedUsers([user.user_id]));
    }
  }, [editKey, editSource, location.state, bookings, bookingsLoading, user.user_id, dispatch]);

  useEffect(() => {
    if (!editSource || editSource.key !== editKey) return;
    let active = true;
    const {dateCarBooking, booking, bookings: sourceBookings} = editSource;

    setExistingBooking(booking.id);
    setStoredDateCarBooking(dateCarBooking);
    setIsEditing(true);
    setAlerts(booking.byUser.id !== user.user_id
      ? [{type: "warn", message: "Du håller på att ändra bokning av " + booking.byUser.id}]
      : []);
    dispatch(setSelectedCar(dateCarBooking.car.id));
    dispatch(setSelectedUsers(booking.users.map(u => u.id)));
    setBookingDate(dateCarBooking.date);
    setBookingStartTime(timeToString(booking.startTime));
    setBookingEndTime(timeToString(booking.endTime));
    setDistance(booking.distance.toString());
    setDestination(booking.destination || '');
    setComment(booking.comment || '');
    setSelectedTrip(booking.logged || null);
    setRecurrenceId(booking.recurrenceId || null);
    setIsMultiDay(false);
    setIsRecurring(false);

    const loadRecurrence = async () => {
      try {
        if (booking.recurrenceId) {
          const recurrenceDoc = await getDoc(doc(db, 'recurrence', booking.recurrenceId));
          if (!recurrenceDoc.exists()) throw new Error('Bokningsserien saknas.');
          const recurrenceData = recurrenceDoc.data();
          if (recurrenceData.isMultiDay) {
            const findSeriesBooking = (date: string) => sourceBookings
              .filter(b => b.date === date && b.car.id === dateCarBooking.car.id)
              .flatMap(b => b.bookings)
              .find(b => b.recurrenceId === booking.recurrenceId);
            const start = parseISO(recurrenceData.recurringStartDate);
            const days = differenceInCalendarDays(parseISO(recurrenceData.recurringEndDate), start);
            const first = findSeriesBooking(recurrenceData.recurringStartDate);
            const last = findSeriesBooking(recurrenceData.recurringEndDate);
            if (!Number.isInteger(days) || days < 1 || days + 1 > sourceBookings.length ||
                !first || !last ||
                Array.from({length: days + 1}, (_, day) => format(addDays(start, day), 'yyyy-MM-dd'))
                  .some(date => !findSeriesBooking(date))) {
              throw new Error('Hela flerdagarsbokningen finns inte bland de laddade bokningarna.');
            }
            if (!active) return;
            setIsMultiDay(true);
            setBookingDate(recurrenceData.recurringStartDate);
            setBookingStartTime(timeToString(first.startTime));
            setBookingEndTime(timeToString(last.endTime));
            setDistance(last.distance.toString());
          } else {
            if (!active) return;
            setIsRecurring(true);
            setRecurringDays(recurrenceData.recurringDays);
          }
          setRecurringEndDate(recurrenceData.recurringEndDate);
        }
        if (active) setEditLoad({key: editSource.key, error: null});
      } catch (error) {
        console.error('Error loading booking:', error);
        if (active) setEditLoad({
          key: editSource.key,
          error: error instanceof Error ? error.message : 'Bokningen kunde inte laddas.',
        });
      }
    };
    setEditLoad(null);
    void loadRecurrence();
    return () => { active = false; };
  }, [editSource, editKey, user.user_id, dispatch]);

  function timeToString(minutes: number): string {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return `${hours.toString().padStart(2, '0') + ':' + mins.toString().padStart(2, '0')}`;
  }

  function timeToNumber(time: string): number {
    const [hours, minutes] = time.split(':').map(Number);
    return hours * 60 + minutes;
  }

  interface BookingTimes {
    startTime: number;
    endTime: number;
  }

  interface OverlappingBooking {
    type: string;
    booking?: Booking;
  }

  function findOverlappingBooking(bookings: Booking[], newBooking: BookingTimes, existingBookingId?: string, recurrenceId?: string): OverlappingBooking {
    // Filter out any old version of the booking, add the new one and sort.
    const sortedBookings = bookings
        .filter(b => b.id !== existingBookingId && (recurrenceId === undefined || b.recurrenceId !== recurrenceId))
        .sort((a, b) => a.startTime - b.startTime);

    // Håll separerad från sorteringen för att kunna hitta överlappningar korrekt
    const onlyExistingBookings = [...sortedBookings];

    // Hitta alla överlappande bokningar
    const overlappingBookings: OverlappingBooking[] = [];

    for (const booking of onlyExistingBookings) {
      // Kontrollera om den nya bokningen överlappar med den befintliga bokningen
      if (
          (newBooking.startTime < booking.endTime && newBooking.endTime > booking.startTime) ||
          (booking.startTime < newBooking.endTime && booking.endTime > newBooking.startTime)
      ) {
        let type = "";

        // Bestäm typ av överlappning
        if (newBooking.startTime < booking.startTime && newBooking.endTime > booking.endTime) {
          // Nya bokningen omsluter helt den befintliga
          type = "complete";
        } else if (newBooking.startTime < booking.endTime && newBooking.startTime >= booking.startTime) {
          // Start-tiden överlappar
          type = "startTime";
        } else {
          // End-tiden överlappar
          type = "endTime";
        }

        overlappingBookings.push({booking, type});
      }
    }

    // Returnera rätt resultat baserat på antal överlappningar
    if (overlappingBookings.length === 0) {
      return {type: "none"};
    } else if (overlappingBookings.length === 1) {
      return overlappingBookings[0];
    } else {
      return {type: "multiple", booking: overlappingBookings[0].booking};
    }
  }

  function checkBookingOverlapping(bookings: Booking[], newBooking: BookingTimes, existingBookingId: string, recurrenceId: string, date = null) {
    const overlappingBooking = findOverlappingBooking(bookings, newBooking, existingBookingId, recurrenceId);
    if (overlappingBooking.type === "none") return;
    if (overlappingBooking.type !== "multiple") {
      if (overlappingBooking.type === "startTime") {
        throw new Error(`${date ? date + ": " : ""}Vald starttid krockar med bokning som slutar ${timeToString(overlappingBooking.booking?.endTime)}`);
      } else if (overlappingBooking.type === "endTime") {
        throw new Error(`${date ? date + ": " : ""}Vald sluttid krockar med bokning som börjar ${timeToString(overlappingBooking.booking?.startTime)}`);
      } else {
        throw new Error(`${date ? date + ": " : ""}Bokningen krockar fullständigt med bokning ${timeToString(overlappingBooking.booking?.startTime)}-${timeToString(overlappingBooking.booking?.endTime)}`);
      }
    } else {
      throw new Error(`${date ? date + ": " : ""}Bokningen krockar med flera bokningar`);
    }
  }

  const dayToIndex = (date: Date): number => {
    const index = date.getDay() - 1; // Must change place on sunday
    return index >= 0 ? index : 6;
  };

  const validateSelectedTrip = async (transaction: Transaction, trace: BookingTrace) => {
    if (!selectedTrip) return;
    const snapshot = await readBookingDocument(transaction, doc(db, 'trips', selectedTrip), trace, 'Loggad resa');
    if (!snapshot.exists() || !snapshot.data().car || !refEqual(snapshot.data().car, doc(db, 'cars', selectedCar))) {
      throw new Error('Den valda loggningen finns inte längre för bilen. Ladda om sidan.');
    }
  };

  const loadBookingDays = async (start: string, end: string, trace: BookingTrace, wantedDates?: Set<string>) => {
    trace.log('Bokningsdagar: serverläsning startar');
    const snapshot = await getDocsFromServer(query(
      collection(db, 'date-car-bookings'),
      where('date', '>=', start),
      where('date', '<=', end),
    )).catch(error => {
      trace.error('Bokningsdagar: serverläsning misslyckades', error);
      console.error('Error reading booking days from server:', error);
      throw new Error('Kunde inte läsa aktuella bokningar från servern. Kontrollera anslutningen och försök igen.');
    });
    const carRef = doc(db, 'cars', selectedCar);
    const days = new Map<string, DocumentReference>();
    for (const day of snapshot.docs) {
      const data = day.data();
      if (data.car?.id !== selectedCar || (wantedDates && !wantedDates.has(data.date))) continue;
      if (!refEqual(data.car, carRef) || days.has(data.date)) {
        throw new Error('Bokningsdagen är inte entydig. Kontrollera bokningsöversikten innan du försöker igen.');
      }
      days.set(data.date, day.ref);
    }
    trace.log('Bokningsdagar: serverläsning klar');
    return days;
  };

  const newBookingDayRef = (date: string) =>
    doc(db, 'date-car-bookings', `dcb_${date}_${encodeURIComponent(selectedCar)}`);

  const createOrUpdateBookings = async (trace: BookingTrace) => {
    if (!isRecurring && !isMultiDay) {
      return await createSingleBooking(bookingStartTime, bookingEndTime, distance, trace);
    }

    try {
      if (isEditing && isRecurring) {
        return await runBookingTransaction(trace, async transaction => {
          const ref = doc(db, 'date-car-bookings', storedDateCarBooking.id);
          const snapshot = await readBookingDocument(transaction, ref, trace, 'Bokningsdag');
          if (!snapshot.exists()) throw new Error('Bokningen finns inte längre. Ladda om sidan.');
          const currentBookings = snapshot.data().bookings;
          const current = currentBookings.find(b => b.id === existingBooking && b.recurrenceId === recurrenceId);
          if (!current) throw new Error('Bokningen har ändrats. Ladda om sidan.');
          if ((current.logged?.id || null) !== (editSource?.booking.logged || null)) {
            throw new Error('Bokningens loggkoppling har ändrats. Ladda om sidan.');
          }
          await validateSelectedTrip(transaction, trace);
          const updatedBookings = currentBookings.map(b => {
            if (b.id !== existingBooking) return b;
            const { logged, ...rest } = b;
            return selectedTrip ? { ...rest, logged: doc(db, 'trips', selectedTrip) } : rest;
          });
          transaction.update(ref, { bookings: updatedBookings });
          return true;
        });
      }

      // Collect all dates that need booking before starting transaction
      const start = new Date(bookingDate);
      const end = new Date(recurringEndDate);
      const numDays = differenceInCalendarDays(end, start);
      const wantedDates = new Set<string>();
      for (let dayOffset = 0; dayOffset <= numDays; dayOffset++) {
        const date = addDays(start, dayOffset);
        if (isMultiDay || recurringDays.includes(dayToIndex(date))) {
          wantedDates.add(format(date, 'yyyy-MM-dd'));
        }
      }
      const serverDays = await loadBookingDays(bookingDate, recurringEndDate, trace, wantedDates);

      const bookingValidations = [];

      for (let dayOffset = 0; dayOffset <= numDays; dayOffset++) {
        const currentDate = addDays(start, dayOffset);
        if (isMultiDay || recurringDays.includes(dayToIndex(currentDate))) {
          let startTime = bookingStartTime;
          let endTime = bookingEndTime;
          let dist = distance;

          if (isMultiDay) {
            if (dayOffset === 0) {
              endTime = "24:00";
              dist = '';
            } else if (dayOffset === numDays) {
              startTime = "00:00";
              endTime = bookingEndTime;
              dist = distance;
            } else {
              startTime = "00:00";
              endTime = "24:00";
              dist = '';
            }
          }

          const dateStr = format(currentDate, 'yyyy-MM-dd');
          bookingValidations.push({
            date: dateStr,
            startTime,
            endTime,
            distance: dist,
            docRef: serverDays.get(dateStr) || newBookingDayRef(dateStr),
            existed: serverDays.has(dateStr),
          });
        }
      }

      return await runBookingTransaction(trace, async (transaction) => {
        // Check all dates for conflicts within the transaction
        for (const validation of bookingValidations) {
          const dateBookingsDoc = await readBookingDocument<DocumentData, DocumentData>(transaction, validation.docRef, trace, 'Bokningsdag');
          if (validation.existed && !dateBookingsDoc.exists()) {
            throw new Error('Bokningsdagen har ändrats. Ladda om sidan och försök igen.');
          }
          validation.bookings = undefined;
          if (dateBookingsDoc.exists()) {
            const data = dateBookingsDoc.data();
            if (data.date !== validation.date || !refEqual(data.car, doc(db, 'cars', selectedCar))) {
              throw new Error('Bokningsdagen har ändrats. Ladda om sidan och försök igen.');
            }
            const bookingsFromDb = data.bookings;
            validation.bookings = bookingsFromDb;
            const newBooking = {
              startTime: timeToNumber(validation.startTime),
              endTime: timeToNumber(validation.endTime)
            };
            checkBookingOverlapping(bookingsFromDb, newBooking, existingBooking, recurrenceId, validation.date);
          }
        }

        // If we get here, all validations passed.
        // IMPORTANT: Perform all reads before any writes in this transaction
        let allRecurrenceBookings = [] as DateCarBooking[];
        if (recurrenceId) {
          allRecurrenceBookings = await getAllRecurrenceBookings(transaction, trace);
        }
        await validateSelectedTrip(transaction, trace);

        // Create or update the recurrence document (writes begin after all reads completed)
        let recurrenceRef: DocumentReference<DocumentData, DocumentData>;
        if (recurrenceId) {
          // Update existing recurrence document with new range/settings
          const recurrenceDocRef = doc(db, 'recurrence', recurrenceId);
          transaction.update(recurrenceDocRef, {
            isMultiDay,
            recurringDays,
            recurringStartDate: bookingDate,
            recurringEndDate,
            updatedAt: serverTimestamp()
          });
          recurrenceRef = recurrenceDocRef;
        } else {
          // Create new
          recurrenceRef = doc(collection(db, 'recurrence'));
          transaction.set(recurrenceRef, {
            isMultiDay,
            recurringDays,
            recurringStartDate: bookingDate,
            recurringEndDate,
            createdAt: serverTimestamp()
          });
        }

        // Create or update all bookings for dates within the selected range
        for (const bookingData of bookingValidations) {
          // Check if the booking is already present
          const currentBooking = bookingData.bookings?.find(b => b.recurrenceId === recurrenceId);
          const currentBookingInData = currentBooking?.id;
          const linkChanged = isEditing && selectedTrip !== (editSource?.booking.logged || null);
          if (linkChanged && currentBooking?.logged && currentBooking.logged.id !== selectedTrip) {
            throw new Error('En bokningsdag är redan kopplad till en annan resa.');
          }
          if (currentBooking?.logged) {
            const currentUsers = currentBooking.users.map(u => u.id).sort();
            const requestedUsers = [...selectedUsers].sort();
            if (currentBooking.startTime !== timeToNumber(bookingData.startTime) ||
                currentBooking.endTime !== timeToNumber(bookingData.endTime) ||
                currentBooking.distance !== Number(bookingData.distance) ||
                (currentBooking.destination || '') !== destination ||
                (currentBooking.comment || '') !== comment ||
                JSON.stringify(currentUsers) !== JSON.stringify(requestedUsers)) {
              throw new Error('En loggad bokningsdag kan inte ändras.');
            }
          }
          const newBooking = currentBooking?.logged ? currentBooking : {
            id: currentBookingInData || doc(collection(db, 'date-car-bookings')).id,
            users: selectedUsers.map(u => doc(db, 'users', u)),
            startTime: timeToNumber(bookingData.startTime),
            endTime: timeToNumber(bookingData.endTime),
            distance: Number(bookingData.distance),
            destination,
            comment,
            byUser: doc(db, 'users', user.user_id),
            recurrenceId: recurrenceRef.id,
            ...(linkChanged && selectedTrip ? { logged: doc(db, 'trips', selectedTrip) } : {})
          };

          if (bookingData.bookings) {
            const existingBookings = bookingData.bookings;

            const updatedBookings = currentBookingInData
                ? existingBookings.map(b => b.id === newBooking.id ? newBooking : b)
                : [...existingBookings, newBooking];

            transaction.update(bookingData.docRef, {bookings: updatedBookings});
          } else {
            const carRef = doc(db, 'cars', selectedCar);
            transaction.set(bookingData.docRef, {
              date: bookingData.date,
              car: carRef,
              bookings: [newBooking]
            });
          }
        }

        // Remove any existing recurrence bookings outside the newly selected range
        if (recurrenceId) {
          const targetDates = new Set(bookingValidations.map(b => b.date));
          for (const dateBooking of allRecurrenceBookings) {
            if (!targetDates.has(dateBooking.date)) {
              if (dateBooking.bookings.some(b => b.recurrenceId === recurrenceId && b.logged)) {
                throw new Error('En loggad bokningsdag kan inte tas bort från serien.');
              }
              const remaining = dateBooking.bookings.filter(b => b.recurrenceId !== recurrenceId);
              updateOrDeleteDateBooking(transaction, doc(db, 'date-car-bookings', dateBooking.id), remaining);
            }
          }
        }

        return true;
      });
    } catch (error) {
      console.error('Transaction failed:', error);
      setAlerts([{type: 'error', message: error.message}]);
      return false;
    }
  };

  const createSingleBooking = async (startTime: string, endTime: string, dist: string, trace: BookingTrace) => {
    // If the car or date has changed in editing mode we need to do things a little differently
    // otherwise it will leave the old booking and create the new one with the same id.
    let movingBooking = storedDateCarBooking &&
        (storedDateCarBooking.car.id != selectedCar || storedDateCarBooking.date !== bookingDate);
    let sourceDateBooking = storedDateCarBooking;

    try {
      const serverDays = await loadBookingDays(bookingDate, bookingDate, trace);
      const targetRef = serverDays.get(bookingDate) || newBookingDayRef(bookingDate);
      if (isEditing && !movingBooking && targetRef.id !== storedDateCarBooking.id) {
        throw new Error('Bokningsdagen har ändrats. Ladda om sidan och försök igen.');
      }
      return await runBookingTransaction(trace, async (transaction) => {
        // Fetching these docs within the transaction, to both read and update within the transaction.
        const targetDateBookingsDoc = await readBookingDocument(transaction, targetRef, trace, 'Måldag');
        let sourceDateBookingsDoc = (movingBooking || bookingToSwap) ? await readBookingDocument(transaction, doc(db, 'date-car-bookings', sourceDateBooking.id), trace, 'Ursprungsdag') : undefined;
        await validateSelectedTrip(transaction, trace);

        if (serverDays.has(bookingDate) && !targetDateBookingsDoc.exists()) {
          throw new Error('Bokningsdagen har ändrats. Ladda om sidan och försök igen.');
        }
        if (targetDateBookingsDoc.exists() &&
            (targetDateBookingsDoc.data().date !== bookingDate ||
             !refEqual(targetDateBookingsDoc.data().car, doc(db, 'cars', selectedCar)))) {
          throw new Error('Bokningsdagen har ändrats. Ladda om sidan och försök igen.');
        }

        if (isEditing) {
          const sourceSnapshot = movingBooking || bookingToSwap ? sourceDateBookingsDoc : targetDateBookingsDoc;
          if (!sourceSnapshot?.exists()) throw new Error('Bokningsdagen finns inte längre. Ladda om sidan.');
          const current = sourceSnapshot.data().bookings.find(b => b.id === existingBooking);
          if (!current || (current.logged?.id || null) !== (editSource?.booking.logged || null)) {
            throw new Error('Bokningen eller dess loggkoppling har ändrats. Ladda om sidan.');
          }
        }

        const newBooking = {
          id: existingBooking || doc(collection(db, 'date-car-bookings')).id,
          users: selectedUsers.map(u => doc(db, 'users', u)),
          startTime: timeToNumber(startTime),
          endTime: timeToNumber(endTime),
          distance: Number(dist),
          destination,
          comment,
          byUser: doc(db, 'users', user.user_id),
          ...(selectedTrip && { logged: doc(db, 'trips', selectedTrip) })
        };

        if (targetDateBookingsDoc.exists()) {
          let existingBookings: Booking[] = targetDateBookingsDoc.data().bookings;
          // The swapped booking must be removed from target bookings before checking the overlap
          if (bookingToSwap) {
            const currentSwap = existingBookings.find(b => b.id === bookingToSwap.id);
            if (!currentSwap || currentSwap.logged || currentSwap.startTime !== bookingToSwap.startTime ||
                currentSwap.endTime !== bookingToSwap.endTime) {
              throw new Error('Bokningen som skulle byta bil har ändrats eller loggats. Ladda om sidan.');
            }
            existingBookings = existingBookings.filter(b => b.id !== bookingToSwap.id);
          }

          // Check for overlapping bookings
          checkBookingOverlapping(existingBookings, newBooking, existingBooking, null);

          // Update existing document
          const updatedBookings = existingBooking && !movingBooking
              ? existingBookings.map(b => b.id === existingBooking ? newBooking : b)
              : [...existingBookings, newBooking];

          transaction.update(targetDateBookingsDoc.ref, {bookings: updatedBookings});
        } else {
          // Create new document
          const carRef = doc(db, 'cars', selectedCar);
          transaction.set(targetRef, {
            date: bookingDate,
            car: carRef,
            bookings: [newBooking]
          });
        }
        // Now it is safe to delete the old booking, if moving
        if (movingBooking || bookingToSwap) {
          let sourceBookings = sourceDateBookingsDoc.data().bookings;
          if (bookingToSwap) {
            sourceBookings.push(targetDateBookingsDoc.data().bookings.find(b => b.id === bookingToSwap.id));
          }
          const updatedSourceBookings = sourceBookings.filter(b => b.id !== existingBooking);
          updateOrDeleteDateBooking(transaction, sourceDateBookingsDoc.ref, updatedSourceBookings);
        }

        return true;
      });
    } catch (error) {
      console.error('Transaction failed:', error);
      setAlerts([{type: 'error', message: error.message}]);
      return false;
    }
  };

  const updateOrDeleteDateBooking = (transaction: Transaction, dateBookingRef: DocumentReference, updatedBookings: string | any[])=> {
    if (updatedBookings.length === 0) {
      transaction.delete(dateBookingRef);
    } else {
      transaction.update(dateBookingRef, { bookings: updatedBookings });
    }
  };

  const showConfirmDialog = async (title: string, description: string): Promise<boolean> => {
    return new Promise((resolve) => {
      setDialogState({
        isOpen: true,
        title,
        description,
        onConfirm: () => {
          setDialogState(prev => ({ ...prev, isOpen: false }));
          resolve(true);
        },
        onCancel: () => {
          setDialogState(prev => ({ ...prev, isOpen: false }));
          resolve(false);
        }
      });
    });
  };

  const confirmChangeByOther = async (type: string): Promise<boolean> => {
    // This confirmation is currently only about editing a booking made by someone else
    if (!isEditing) return true;
    const bookingData = storedDateCarBooking.bookings.find(b => b.id === existingBooking);
    let otherUser: string;
    let action: string;
    if (bookingData.byUser.id !== user.user_id) {
      otherUser = bookingData.byUser.id;
      action = type === "delete" ? "Raderar" : "Ändrar";
    } else if (bookingToSwap && bookingToSwap.byUser.id !== user.user_id) {
      otherUser = bookingToSwap.byUser.id;
      action = "Flyttar";
    } else {
      return true;
    }
    const name = users.find(u => u.id === otherUser)?.shortName || otherUser;
    return await showConfirmDialog(
        `${action} bokning av ${name}`,
        `Har du bekräftat med ${name} att du kan göra denna åtgärd?`
    );
  }

  const getRecurrenceBookings = async (transaction: Transaction, trace: BookingTrace): Promise<DateCarBooking[]> => {
    const relevantBookingIds = bookings
        .filter(b =>
            b.car.id === selectedCar &&
            b.bookings.some(b2 => b2.recurrenceId === recurrenceId)
        )
        .map(b => b.id);

    if (relevantBookingIds.length === 0) {
      return [];
    }
    const bookingsRef = collection(db, 'date-car-bookings');
    const fetchedBookings: DateCarBooking[] = [];

    for (const bookingId of relevantBookingIds) {
      const bookingDocRef = doc(bookingsRef, bookingId);
      const bookingSnapshot = await readBookingDocument(transaction, bookingDocRef, trace, 'Seriedag');

      if (bookingSnapshot.exists()) {
        fetchedBookings.push({
          id: bookingSnapshot.id,
          ...bookingSnapshot.data(),
        } as DateCarBooking);
      }
    }
    return fetchedBookings;
  }

  const getAllRecurrenceBookings = async (transaction: Transaction, trace: BookingTrace): Promise<DateCarBooking[]> => {
    const relevantBookingIds = bookings
        .filter(b =>
            b.car.id === selectedCar &&
            b.bookings.some(b2 => b2.recurrenceId === recurrenceId)
        )
        .map(b => b.id);

    if (relevantBookingIds.length === 0) {
      return [];
    }
    const bookingsRef = collection(db, 'date-car-bookings');
    const fetchedBookings: DateCarBooking[] = [];

    for (const bookingId of relevantBookingIds) {
      const bookingDocRef = doc(bookingsRef, bookingId);
      const bookingSnapshot = await readBookingDocument(transaction, bookingDocRef, trace, 'Seriedag');

      if (bookingSnapshot.exists()) {
        fetchedBookings.push({
          id: bookingSnapshot.id,
          ...bookingSnapshot.data(),
        } as DateCarBooking);
      }
    }
    return fetchedBookings;
  }

  const deleteBooking = async (single:boolean = false) => {
    const trace = startBookingTrace('Radering');
    try {
      setIsComitting(true);
      // Should not happen, but an extra check
      if (!isEditing || (!recurrenceId && !existingBooking)) {
        trace.log('Avbruten: ingen bokning vald');
        return;
      }

      if (!await confirmChangeByOther("delete")) {
        trace.log('Avbruten: bekräftelse nekades');
        return;
      }

      await runBookingTransaction(trace, async (transaction) => {
        if (recurrenceId && !single) {
          // Get all bookings with this recurrence ID
          // Must fetch all real DateCarBookings before updating/deleting all of them.
           const recurrenceBookings = await getRecurrenceBookings(transaction, trace);
          recurrenceBookings.forEach(book => {
            const bookings = book.bookings;
            updateOrDeleteDateBooking(transaction, doc(db, 'date-car-bookings', book.id), bookings.filter(
                b => b.recurrenceId !== recurrenceId || b.logged
            ));
          });
           // Keep the recurrence document because historical/logged bookings may
           // still reference it after the unlogged future bookings are removed.
        } else {
          const dateBooking = bookings.find(dcb =>
              dcb.car.id === selectedCar && dcb.date === bookingDate
          );
          if (dateBooking) {
            const dateBookingsDoc = await readBookingDocument(transaction, doc(db, 'date-car-bookings', dateBooking.id), trace, 'Bokningsdag');
            updateOrDeleteDateBooking(transaction, doc(db, 'date-car-bookings', dateBooking.id), dateBookingsDoc.data().bookings.filter(
                b => b.id !== existingBooking || b.logged
            ));
          }
        }
      });

      navigate('/booking-overview');
    } catch (error) {
      trace.error('Radering misslyckades', error);
      console.error('Delete transaction failed:', error);
      setAlerts([{ type: 'error', message: 'Ett fel uppstod när bokningen skulle tas bort' }]);
    } finally {
      setIsComitting(false);
    }
  };

  const validateAllFields = async () => {
    let validations = [];
    const distanceReq = isDistanceRequired();
    if (!selectedCar || selectedUsers.length === 0 || !bookingDate || !bookingStartTime || !bookingEndTime || (!distance && distanceReq)) {
      validations.push({ type: 'error', message: `Vänligen fyll i alla obligatoriska fält: bil, användare, datum, start- och sluttid${distanceReq?", samt distans":""}.` });
    } else {
      const validTime = (time: string, allowMidnight: boolean) => {
        const match = /^(\d{2}):(\d{2})$/.exec(time);
        if (!match) return false;
        const hours = Number(match[1]);
        const minutes = Number(match[2]);
        return minutes < 60 && (hours < 24 || (allowMidnight && hours === 24 && minutes === 0));
      };
      if (!validTime(bookingStartTime, false) || !validTime(bookingEndTime, true)) {
        validations.push({ type: 'error', message: 'Ange giltiga tider. Efter 24:00 får inga minuter anges.' });
      } else if (!isMultiDay && bookingStartTime >= bookingEndTime) {
        validations.push({ type: 'error', message: 'Sluttid måste vara större än starttid' });
      } else if (isMultiDay && bookingEndTime === '00:00') {
        validations.push({ type: 'error', message: 'En flerdagarsbokning måste sluta efter 00:00 på slutdagen.' });
      }
    }

    if (distance !== '' &&
        (!Number.isInteger(Number(distance)) || Number(distance) < 0 || Number(distance) > 2147483647)) {
      validations.push({ type: 'error', message: 'Distansen måste vara ett heltal mellan 0 och 2147483647 km.' });
    }

    if (isRecurring && (!recurringEndDate || recurringDays.length === 0)) {
      validations.push({ type: 'error', message: 'Välj veckodagar och slutdatum för återkommande bokning' });
    }

    if (isMultiDay && !recurringEndDate) {
      validations.push({ type: 'error', message: 'Välj slutdatum för flerdags bokning' });
    }

    if ((isRecurring || isMultiDay) && bookingDate && recurringEndDate && recurringEndDate <= bookingDate) {
      validations.push({ type: 'error', message: 'Slutdatum måste vara efter startdatum.' });
    }

    setAlerts(validations);
    return validations.length === 0;
  }

  const handleBooking = async () => {
    if (bookingSaveStatus.pending) {
      setAlerts([{type: 'error', message: 'En bokning sparas redan. Vänta tills den är klar.'}]);
      return;
    }
    const trace = startBookingTrace(isEditing ? 'Ändring' : 'Bokning');
    setBookingSaveStatus({pending: true, notice: null});
    try {
      setIsComitting(true);
      trace.log('Validering och eventuell bekräftelse startar');
      if (!await validateAllFields() || !await confirmChangeByOther("update")) {
        trace.log('Avbruten vid validering eller bekräftelse');
        return;
      }
      trace.log('Validering och eventuell bekräftelse klar');

      const saved = await createOrUpdateBookings(trace);
      if (saved && mounted.current) {
        navigate('/booking-overview', {state: {date: new Date(bookingDate)}});
      } else if (!mounted.current) {
        setBookingSaveStatus({
          pending: true,
          notice: saved ? 'Den tidigare bokningen har sparats. Kontrollera bokningsöversikten.'
            : 'Den tidigare sparningen kunde inte bekräftas. Kontrollera bokningsöversikten innan du försöker igen.',
        });
      }
    } catch (error) {
      trace.error('Bokning misslyckades', error);
      console.error('Error saving booking:', error);
      setAlerts([{ type: 'error', message: 'Ett fel uppstod när bokningen skulle sparas' }]);
      if (!mounted.current) {
        setBookingSaveStatus({
          pending: true,
          notice: 'Den tidigare sparningen kunde inte bekräftas. Kontrollera bokningsöversikten innan du försöker igen.',
        });
      }
    } finally {
      setIsComitting(false);
      setBookingSaveStatus({pending: false, notice: bookingSaveStatus.notice});
    }
  };

  function getBookingDate(bookingDate: string = undefined, plusDays: number = 0) {
    let date = bookingDate ? new Date(bookingDate) : new Date();
    date.setDate(date.getDate() + plusDays);
    return format(date, 'yyyy-MM-dd');
  }

  function acceptCarChange(currentCar: string, newCar: string): boolean {
    if (isEditing) {
      // If changing car selection again, we need to reset the swapping setting.
      setBookingToSwap(null);
      if (isRecurring || isMultiDay) {
        // Currently not supported, complex scenario
        setAlerts([{ type: 'info', message: 'Byte av bil på en upprepande bokning stöds ej' }]);
        return false;
      }
      // Note that "swap" scenario is (of course) only possible for the same date, if the
      // date has been changed before the car-change, then we should just accept here.
      if (storedDateCarBooking.date !== bookingDate) return true;
      // Check if newCar is available at the selected date and time
      const dateBooking = bookings.find(dcb =>
          dcb.car.id === newCar && dcb.date === bookingDate
      );
      if (dateBooking) {
        const newBooking = {
          startTime: timeToNumber(bookingStartTime),
          endTime: timeToNumber(bookingEndTime),
        };

        const {booking, type} = findOverlappingBooking(dateBooking.bookings, newBooking);
        // Overlap found - check if it would be possible to swap bookings
        // swap is only possible if
        // - the newCar booking fits without overlaps in the currentCar
        // - the newCar booking is not multi-day (if it is recurring it must be disconnected)
        // - there is only a single overlapping booking in newCar
        if (type === "multiple") {
          setAlerts([{type: 'info', message: 'Byte av bil krockar med flera bokningar'}]);
          return false;
        } else if (type !== "none") {
          if (booking.logged) {
            setAlerts([{type: 'info', message: 'En loggad bokning kan inte byta bil'}]);
            return false;
          }
          if (booking.recurrenceId) {
            // Should check if the recurrence is multi-day, we can support moving a normal recurring booking.
            setAlerts([{type: 'info', message: 'Byte av bil krockar med upprepande bokning'}]);
            return false;
          }
          // Check if the booking would fit if moved.
          const currentDateBooking = bookings.find(dcb =>
              dcb.car.id === currentCar && dcb.date === bookingDate
          );
          const {type: type2} = findOverlappingBooking(currentDateBooking.bookings, booking, existingBooking);
          if (type2 === "none") {
            setAlerts([{type: 'info', message: 'Byte av bil innebär att bokningar byter plats'}]);
            setBookingToSwap(booking);
          } else {
            setAlerts([{type: 'info', message: 'Byte av bil krockar med bokning som inte får plats'}]);
            return false;
          }
        }
      }
    }
    // If not editing it should always be OK to change
    return true;
  }

  function isDistanceRequired(): boolean {
    const range = cars.find(c => c.id == selectedCar)?.range;
    return range && range > 0 && !comment;
  }

  function updateBookingStartTime(value: string) {
    setBookingStartTime(value);
    if (!isMultiDay && (!bookingEndTime || (timeToNumber(bookingEndTime) < timeToNumber(value)))) {
      setBookingEndTime(value);
    }
  }

  if (editKey) {
    const sourceMatches = editSource?.key === editKey;
    const bookingMissing = !bookingsLoading && !sourceMatches &&
      !bookings.some(dcb => dcb.id === location.state.parent_id &&
        dcb.bookings.some(b => b.id === location.state.booking_id));
    const error = bookingMissing ? 'Bokningen finns inte bland de laddade bokningarna.'
      : editLoad?.key === editKey ? editLoad.error : null;
    if (error || !sourceMatches || editLoad?.key !== editKey) {
      return (
        <Card className="max-w-md mx-auto p-6 space-y-4">
          {error ? (
            <>
              <p role="alert">{error} Gå tillbaka och försök igen.</p>
              <Button variant="outline" onClick={() => navigate('/booking-overview')}>Tillbaka</Button>
            </>
          ) : <p role="status">Laddar bokning...</p>}
        </Card>
      );
    }
  }

  return (
      <Card className="max-w-md mx-auto p-6 space-y-4">
        <ConfirmationDialog
            isOpen={dialogState.isOpen}
            title={dialogState.title}
            description={dialogState.description}
            onConfirm={dialogState.onConfirm}
            onCancel={dialogState.onCancel}
        />

        <div className="space-y-3">
        <CarSelector acceptChange={acceptCarChange} disabled={(isEditing && isRecurring) || isComitting}/>
        {bookingToSwap && (
            <Label className="indent-9 flex">Växlar bil på bokning {timeToString(bookingToSwap.startTime)}-{timeToString(bookingToSwap.endTime)} av {bookingToSwap.byUser.id}</Label>
        )}
        </div>
        <UserSelector disabled={isEditing && isRecurring}/>

        <div className="flex gap-2">
          <div className="space-y-2 flex-1 min-w-[10rem]">
            <Label>{isMultiDay ? 'Startdatum' : 'Datum'}</Label>
            <Input
                type="date"
                value={bookingDate}
                onChange={(e) => setBookingDate(e.target.value)}
                min={isEditing ? undefined : getBookingDate()}
                max={getBookingDate(undefined, 96)}
                disabled={isEditing && isRecurring}
                className="px-1.5 w-full appearance-none"
            />
          </div>
          <div className="flex-1 min-w-0">
            <TimeSelector
                label="Starttid"
                value={bookingStartTime}
                onChange={updateBookingStartTime}
                disabled={isEditing && isRecurring}
            />
          </div>
          {!isMultiDay && (
            <div className="flex-1 min-w-0">
              <TimeSelector
                  label="Sluttid"
                  value={bookingEndTime}
                  onChange={setBookingEndTime}
                  disabled={isEditing && isRecurring}
                  hourCount={25}
              />
            </div>
          )}
        </div>

        <div className="flex items-center space-x-8">
          <div className="flex items-center space-x-2">
            <Checkbox
                id="recurring"
                checked={isRecurring}
                disabled={isComitting || isEditing}
                onCheckedChange={(checked) => {
                  setIsRecurring(checked === true);
                  if (checked) setIsMultiDay(false)
                }}
            />
            <Label htmlFor="recurring" className="text-sm">
              Återkommande
            </Label>
          </div>
          <div className="flex items-center space-x-2">
            <Checkbox
                id="multiday"
                checked={isMultiDay}
                disabled={isEditing}
                onCheckedChange={(checked) => {
                  setIsMultiDay(checked === true);
                  if (checked) setIsRecurring(false)
                }}
            />
            <Label htmlFor="multiday" className="text-sm">
              Flerdagars
            </Label>
          </div>
        </div>

          {(isRecurring || isMultiDay) && (
              <div className="space-y-4">
                {isRecurring && (
                    <div className="flex flex-wrap gap-2">
                      {['Mån', 'Tis', 'Ons', 'Tor', 'Fre', 'Lör', 'Sön'].map((day, index) => (
                          <div key={index} className="flex items-center space-x-2">
                            <Checkbox
                                id={`day-${index}`}
                                checked={recurringDays.includes(index)}
                                disabled={isEditing}
                                onCheckedChange={(checked) => {
                                  if (checked) {
                                    setRecurringDays([...recurringDays, index]);
                                  } else {
                                    setRecurringDays(recurringDays.filter((d) => d !== index));
                                  }
                                }}
                            />
                            <Label htmlFor={`day-${index}`} className="text-sm">
                              {day}
                            </Label>
                          </div>
                      ))}
                    </div>
                )}

                <div className="flex gap-2">
                  <div className="space-y-2 flex-1 min-w-[10rem]">
                    <Label>Slutdatum</Label>
                    <Input
                        type="date"
                        value={recurringEndDate}
                        disabled={!isMultiDay && isEditing}
                        onChange={(e) => setRecurringEndDate(e.target.value)}
                        min={getBookingDate(bookingDate, 1)}
                        max={getBookingDate(undefined, 96)}
                        className="px-1.5 w-full appearance-none"
                    />
                  </div>
                  {isMultiDay && (
                    <div className="flex-1 min-w-0">
                      <TimeSelector
                          label="Sluttid"
                          value={bookingEndTime}
                          onChange={setBookingEndTime}
                          hourCount={25}
                      />
                    </div>
                  )}
                </div>
              </div>
          )}

          <div className="flex gap-2">
            <DestinationSelector
                value={destination}
                onChange={setDestination}
                onDistanceChange={setDistance}
                disabled={isEditing && isRecurring}
            />

            <div className="flex flex-col space-y-2">
              <Label>Distans(km)</Label>
              <Input
                  type="number"
                  value={distance}
                  disabled={isEditing && isRecurring}
                  onChange={(e) => setDistance(e.target.value)}
                  required={isDistanceRequired()}
                  className="w-20"
              />
            </div>
          </div>

          {/* TODO: Use proper Alert elements */}
          {alerts.map((alert, index) => (
              <div
                  key={index}
                  className={`bg-${alert.type === 'error' ? 'red' : 'green'}-100 text-${alert.type === 'error' ? 'red' : 'green'}-800 flex gap-2`}
              >
                {alert.type === 'info' && (<Info size={32}/>)}
                {alert.type === 'warn' && (<TriangleAlert size={32}/>)}
                {alert.type === 'error' && (<OctagonAlert size={32}/>)}
                <span>{alert.message}</span>
              </div>
          ))}

           <div className="space-y-2">
             <Label>Kommentar</Label>
             <Input
                 value={comment}
                 disabled={isEditing && isRecurring}
                 onChange={e => setComment(e.target.value)}
                 className="w-full"
             />
           </div>

           {isEditing && bookingDate < today && relevantTrips.length > 0 && (
             <div className="space-y-2">
               <Label htmlFor="trip-select">Koppla till loggad resa</Label>
               <Select value={selectedTrip || ''} onValueChange={(value) => setSelectedTrip(value || null)}>
                 <SelectTrigger id="trip-select">
                   <SelectValue placeholder="-- Välj resa --" />
                 </SelectTrigger>
                  <SelectContent>
                    {relevantTrips.map(trip => (
                        <SelectItem key={trip.id} value={trip.id}>
                          {trip.odo} - {trip.timestamp} {trip.distance}km
                        </SelectItem>
                    ))}
                  </SelectContent>
               </Select>
             </div>
           )}

          {saveStatus.pending && (
            <p role="status">
              {isComitting ? 'Bokningen sparas.' : 'En bokning sparas fortfarande.'} Vänta tills den är klar.
              Om det dröjer, ladda om och kontrollera bokningsöversikten innan du försöker igen.
            </p>
          )}
          {saveStatus.notice && <p role="status">{saveStatus.notice}</p>}
          <Button
              className="w-full"
              onClick={handleBooking}
              disabled={isComitting || saveStatus.pending || !selectedCar || selectedUsers.length === 0 || !bookingStartTime || !bookingEndTime || (!distance && isDistanceRequired())}
          >
            {isComitting ? 'Sparar ...' : isEditing ? 'Spara ändringar' : 'Boka resa'}
          </Button>

          {isEditing && isRecurring && (
              <div className="space-y-2">
                <Button
                    variant="destructive"
                    onClick={() => deleteBooking(false)}
                    disabled={isComitting}
                    className="w-full mt-2"
                >
                  Radera alla
                </Button>
                <Button
                    variant="destructive"
                    onClick={() => deleteBooking(true)}
                    disabled={isComitting}
                    className="w-full mt-2"
                >
                  Radera vald
                </Button>
              </div>
          )}

          {isEditing && !isRecurring && (
              <Button
                  variant="destructive"
                  onClick={() => deleteBooking(false)}
                  disabled={isComitting}
                  className="w-full mt-2"
              >
                Radera bokning
              </Button>
          )}
      </Card>
);
};

export default BookTrip;
