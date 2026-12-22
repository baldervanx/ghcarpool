// pages/RegisterTrip.jsx

import React, { useState, useEffect, useRef } from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import { db } from '@/db/firebase';
import { doc, updateDoc, getDoc, serverTimestamp, type DocumentReference } from 'firebase/firestore';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AlertTriangle } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Card } from '@/components/ui/card';
import { CarSelector } from '@/components/CarSelector';
import UserSelector from '@/components/UserSelector';
import { setSelectedUsers, setSelectedCar } from '@/store';
import { format, addDays } from 'date-fns';
import { sv } from 'date-fns/locale';
import type { AppStore } from '@/store';
import { isOnline } from '@/lib/utils';
import ConfirmationDialog from "@/components/confirmation-dialog";
import { deleteLatestTrip } from '@/db/delete-trip';
import { createTripReference, saveTrip, TripSaveError } from '@/db/save-trip';
import { selectBookingToLog, type BookingForLogging, type BookingRecurrence } from '@/lib/select-booking-to-log';

const MAX_DIST = 9999;
const LONG_DIST: number = 500;
let COST_PER_KM: number = 1;


export function RegisterTrip() {
  const navigate = useNavigate();
  const location = useLocation();
  const dispatch = useDispatch();
  const { selectedCar } = useSelector((state: AppStore) => state.car);
  const { user } = useSelector((state: AppStore) => state.auth);
  const { selectedUsers, users } = useSelector((state: AppStore) => state.user);
  const { data } = useSelector((state: AppStore) => state.settings);
  const { bookings, loading: bookingsLoading } = useSelector((state: AppStore) => state.booking);
  const { trips, loading: tripsLoading } = useSelector((state: AppStore) => state.trip);
  const [lastOdometer, setLastOdometer] = useState('');
  const [tripDistance, setTripDistance] = useState(0);
  const [cost, setCost] = useState('');
  const [newOdometer, setNewOdometer] = useState('');
  const [editOdometer, setEditOdometer] = useState('');
  const [comment, setComment] = useState('');
  const [isEditMode, setIsEditMode] = useState(false);
  const [lastTrip, setLastTrip] = useState(null);
  const [previousTrip, setPreviousTrip] = useState(null);
  const [canEdit, setCanEdit] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isConnectedBooking, setIsConnectedBooking] = useState(false);
  const [connectedBooking, setConnectedBooking] = useState<BookingForLogging | null>(null);
  const [bookingSelectionLoading, setBookingSelectionLoading] = useState(true);
  const [bookingSelectionError, setBookingSelectionError] = useState('');
  const suggestedBookingKey = useRef<string | null>(null);
  const initialBookingCar = useRef<string | null>(location.state?.booking?.car.id || null);
  const pendingTripRef = useRef<DocumentReference | null>(null);
  const submitting = useRef(false);
  const [dialogState, setDialogState] = useState({
    isOpen: false,
    title: '',
    description: '',
    onConfirm: null,
    onCancel: null
  });

  useEffect(() => {
    COST_PER_KM = data.cost_per_km;
  }, [data.cost_per_km]);

  useEffect(() => {
    // TODO: This should just be set once when user logs on.
    dispatch(setSelectedUsers([user.user_id]));
  }, [dispatch, user.user_id]);

  useEffect(() => {
    const handleOnlineStatus = () => {
      if (!isOnline()) {
        setErrorMessage('Du är offline. Aktivera nätverk för att logga.');
        setIsProcessing(true);
      } else {
        setErrorMessage(previous => previous === 'Du är offline. Aktivera nätverk för att logga.' ? null : previous);
        if (!submitting.current) setIsProcessing(false);
      }
    };
    window.addEventListener('online', handleOnlineStatus);
    window.addEventListener('offline', handleOnlineStatus);

    return () => {
      window.removeEventListener('online', handleOnlineStatus);
      window.removeEventListener('offline', handleOnlineStatus);
    };
  }, []);

  useEffect(() => {
    if (location.state && location.state.booking) {
       const booking = location.state.booking;
       dispatch(setSelectedCar(booking.car.id));
    }
  }, [location.state]);

  const clearConnectedBooking = () => {
    setIsConnectedBooking(false);
    setConnectedBooking(null);
  };

  useEffect(() => {
    if (initialBookingCar.current) {
      if (initialBookingCar.current !== selectedCar) {
        setBookingSelectionLoading(true);
        return;
      }
      initialBookingCar.current = null;
    }
    if (!selectedCar) {
      if (suggestedBookingKey.current && !isEditMode) {
        dispatch(setSelectedUsers([user.user_id]));
      }
      suggestedBookingKey.current = null;
      clearConnectedBooking();
      setBookingSelectionLoading(false);
      setBookingSelectionError('');
      return;
    }
    let active = true;
    setBookingSelectionLoading(true);
    setBookingSelectionError('');
    if (bookingsLoading) return () => { active = false; };

    const loadSuggestion = async () => {
      try {
        const today = format(new Date(), 'yyyy-MM-dd');
        const earliest = format(addDays(new Date(), -14), 'yyyy-MM-dd');
        const recurrenceIds = Array.from(new Set(bookings
          .filter(day => day.car.id === selectedCar && day.date >= earliest && day.date <= today)
          .flatMap(day => day.bookings.map(booking => booking.recurrenceId))
          .filter((id): id is string => Boolean(id))));
        const entries = await Promise.all(recurrenceIds.map(async id => {
          const snapshot = await getDoc(doc(db, 'recurrence', id));
          if (!snapshot.exists()) throw new Error('Bokningsserien saknas.');
          const data = snapshot.data();
          if (typeof data.isMultiDay !== 'boolean' ||
              (data.isMultiDay && typeof data.recurringEndDate !== 'string')) {
            throw new Error('Bokningsserien är ofullständig.');
          }
          return [id, { isMultiDay: data.isMultiDay, recurringEndDate: data.recurringEndDate }] as const;
        }));
        const recurrences: Record<string, BookingRecurrence> = Object.fromEntries(entries);
        const chosen = selectBookingToLog(bookings, selectedCar, recurrences, new Date());
        if (!active) return;
        const key = chosen
          ? `${user.user_id}:${selectedCar}:${chosen.parent_id}:${chosen.id}`
          : `${user.user_id}:${selectedCar}:none`;
        if (key !== suggestedBookingKey.current) {
          setIsConnectedBooking(Boolean(chosen));
          if (!isEditMode) {
            dispatch(setSelectedUsers(chosen ? chosen.users.map(u => u.id) : [user.user_id]));
          }
        }
        suggestedBookingKey.current = key;
        setConnectedBooking(chosen);
      } catch (error) {
        console.error('Error selecting booking:', error);
        if (!active) return;
        suggestedBookingKey.current = null;
        clearConnectedBooking();
        if (!isEditMode) dispatch(setSelectedUsers([user.user_id]));
        setBookingSelectionError('Kunde inte avgöra vilken bokning som ska loggas. Försök igen genom att ladda om sidan.');
      } finally {
        if (active) setBookingSelectionLoading(false);
      }
    };
    void loadSuggestion();
    return () => { active = false; };
  }, [selectedCar, bookings, bookingsLoading, isEditMode, dispatch, user.user_id]);

  useEffect(() => {
    if (selectedCar) {
      const relevantTrips = trips.filter(trip => trip.car.id === selectedCar);
      if (relevantTrips.length > 0) {
        setErrorMessage(previous => previous === 'Kan inte hämta senaste mätarställning för vald bil.' ? null : previous);
        const [latestTrip, prevTrip] = relevantTrips;
        setLastTrip(latestTrip);
        setPreviousTrip(prevTrip);

        const canEditTrip = latestTrip.byUser?.id === user.user_id;
        setCanEdit(canEditTrip);

        if (isEditMode && canEditTrip) {
          setLastOdometer(prevTrip ? prevTrip.odo.toString() : '0');
          dispatch(setSelectedUsers(latestTrip.users.map(u => u.id)));
          setNewOdometer(latestTrip.odo.toString());
          setTripDistance(latestTrip.distance);
          setEditOdometer(calculateEditOdometer(latestTrip.odo.toString(), latestTrip.distance.toString()));
          setCost(latestTrip.cost.toFixed(2));
          setComment(latestTrip.comment || '');
        } else {
          setLastOdometer(latestTrip.odo.toString());
          resetAllFields(latestTrip.odo.toString());
        }
      } else {
        setErrorMessage('Kan inte hämta senaste mätarställning för vald bil.');
        setLastOdometer('');
        resetAllFields('');
      }
    }
  }, [selectedCar, trips]);

  const resetAllFields = (lastOdo: string) => {
    setEditOdometer('');
    setTripDistance(0);
    setCost('');
    setNewOdometer(lastOdo);
    setComment(connectedBooking?.destination || '');
  };

  const handleOdometerChange = (value: string) => {
    setEditOdometer(value);
    let newOdo = lastOdometer;
    if (value.length > 0) {
      let prefix = lastOdometer.slice(0, -value.length);
      newOdo = prefix + value;
      if (newOdo < lastOdometer && prefix.length > 0) {
        newOdo = (parseInt(prefix) + 1).toString() + value;
      }
    }
    let dist: number = parseInt(newOdo) - parseInt(lastOdometer);
    if (dist <= 0 || dist > MAX_DIST || isNaN(dist)) dist = 0;
    setTripDistance(dist);
    setCost(dist !== 0 ? (dist * COST_PER_KM).toFixed(2) : '');
    setNewOdometer(newOdo);
  };

  function timeToString(minutes: number): string {
    const hours = Math.floor(minutes / 60).toString().padStart(2, '0');
    const mins = (minutes % 60).toString().padStart(2, '0');
    return `${hours}:${mins}`;
  }

  function connectedBookingLabel(): string {
    const today = format(new Date(), 'yyyy-MM-dd');
    const isToday = !connectedBooking.date || connectedBooking.date === today;
    const datePart = isToday
      ? ''
      : ` (${format(new Date(connectedBooking.date + 'T00:00:00'), 'EEE d MMM', { locale: sv })})`;
    if (connectedBooking?.endTime === undefined) return `För bokning${datePart}`;
    const endStr = timeToString(connectedBooking.endTime);
    return `För bokning${datePart} med sluttid ${endStr}`;
  }

  const calculateEditOdometer = (newOdo: string, dist: string) => {
    return newOdo.slice(newOdo.length - dist.length);
  };

  const handleEditModeChange = async (checked: boolean) => {
    setIsEditMode(checked);
    if (checked && lastTrip && canEdit && previousTrip) {
      setLastOdometer(previousTrip.odo.toString());
      dispatch(setSelectedUsers(lastTrip.users.map(u => u.id)));
      setNewOdometer(lastTrip.odo.toString());
      setTripDistance(lastTrip.distance);
      setEditOdometer(calculateEditOdometer(lastTrip.odo.toString(), lastTrip.distance.toString()));
      setCost(lastTrip.cost.toFixed(2));
      setComment(lastTrip.comment || '');
    } else {
      setLastOdometer(lastTrip?.odo.toString() || '');
      resetAllFields(lastTrip?.odo.toString() || '');
      dispatch(setSelectedUsers(isConnectedBooking && connectedBooking
        ? connectedBooking.users.map(u => u.id)
        : [user.user_id]));
    }
  };

  function distanceSimilarToBooking() {
    if (isEditMode || !isConnectedBooking || !connectedBooking) return true;
    let distDiff: number = connectedBooking.distance / 5;
    if (distDiff < 2) distDiff = 2;
    return (connectedBooking.distance - distDiff < tripDistance) && (connectedBooking.distance + distDiff > tripDistance);
  }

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

  const handleDelete = async () => {
    if (!selectedCar || !lastTrip || !canEdit || isProcessing) return;
    if (!isOnline()) {
      setErrorMessage('Du är offline. Aktivera nätverk för att radera en loggning.');
      return;
    }
    if (!await showConfirmDialog(
      'Radera senaste loggningen?',
      'Loggningen raderas och eventuella kopplade bokningar blir ologgade. Åtgärden kan inte ångras. Kontrollera att ingen annan loggar en resa för bilen samtidigt.'
    )) return;

    setIsProcessing(true);
    setErrorMessage(null);
    try {
      await deleteLatestTrip(selectedCar, lastTrip.id, user.user_id);
      navigate('/trip-log');
    } catch (error) {
      console.error('Error deleting trip:', error);
      setErrorMessage(error instanceof Error && error.message.startsWith('Resan')
        ? error.message
        : 'Kunde inte bekräfta att loggningen raderades. Kontrollera reseloggen och anslutningen.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSubmit = async () => {
    if (!selectedCar || selectedUsers.length === 0 || !newOdometer) {
      setErrorMessage('Vänligen fyll i alla fält');
      return;
    }

    const odometer = Number(newOdometer);
    if (!Number.isInteger(odometer) || odometer < 0 || odometer > 2147483647 ||
        !Number.isInteger(tripDistance) || !Number.isFinite(Number(cost))) {
      setErrorMessage('Mätarställning och sträcka måste vara giltiga heltal och kostnaden ett giltigt tal.');
      return;
    }

    const selUserObjs = getSelectedUserObjects();
    const userCommentMandatory = selUserObjs.find(user => user.commentMandatory === true);
    if (comment === "" && userCommentMandatory) {
      setErrorMessage('Kommentar krävs för ' + userCommentMandatory.shortName);
      return;
    }

    if (!distanceSimilarToBooking()) {
      if (!await showConfirmDialog('Bekräfta sträcka',
          'Angiven sträcka skiljer sig från bokningens ' + connectedBooking.distance
          + ' är detta förväntat?'))
        return;
    } else if (!isEditMode && !isConnectedBooking && tripDistance > LONG_DIST) {
        if (!await showConfirmDialog('Bekräfta lång sträcka',
            'Den angivna sträckan är ovanligt lång (' + tripDistance + ' km). Vill du fortsätta?'))
          return;
    }

    if (isProcessing || submitting.current || (!isEditMode && (bookingSelectionLoading || bookingSelectionError))) return;
    submitting.current = true;

    try {
      setIsProcessing(true);
      setErrorMessage(null);

      const carRef = doc(db, 'cars', selectedCar);
      const userRefs = selectedUsers.map((u) => doc(db, 'users', u));
      const byUser = doc(db, 'users', user.user_id);

      const tripData = {
        car: carRef,
        users: userRefs,
        odo: odometer,
        distance: tripDistance,
        cost: Number(cost),
        comment: comment,
        byUser: byUser
      };

      if (isEditMode && lastTrip) {
        const tripRef = doc(db, 'trips', lastTrip.id);
        await updateDoc(tripRef, {
          ...tripData,
          editedAt: serverTimestamp()
        });
      } else {
        const tripRef = pendingTripRef.current || createTripReference();
        pendingTripRef.current = tripRef;
        await saveTrip(tripRef, tripData, isConnectedBooking ? connectedBooking : null, bookings);
        pendingTripRef.current = null;
      }
      navigate('/trip-log');
    } catch (error) {
      console.error('Error saving trip:', error);
      setErrorMessage(error instanceof TripSaveError ? error.message
        : 'Kunde inte bekräfta att resan sparades. Kontrollera reseloggen innan du försöker igen.');
    } finally {
      submitting.current = false;
      setIsProcessing(false);
    }
  };

  const getSelectedUserObjects = () => {
    return users.filter(user =>
        selectedUsers.includes(user.id)
    ).map(user => ({
      ...user,
      commentMandatory: user.commentMandatory ?? false
    }));
  };

  return (
      <Card className="max-w-md mx-auto p-6 space-y-4">
        <ConfirmationDialog
            isOpen={dialogState.isOpen}
            title={dialogState.title}
            description={dialogState.description}
            onConfirm={dialogState.onConfirm}
            onCancel={dialogState.onCancel}
        />

        <CarSelector disabled={isProcessing} carFilter={(cars) => cars.filter(c => c.hasLog ?? true)} />
        {/* Behöver markera inmatad text som röd, eller helst inte tillåta textinmatning alls.
            Ser ut som att värdet accepteras. */}
        <UserSelector disabled={isProcessing} />

        {lastTrip && canEdit && (
            <div className="flex items-center space-x-2">
              <Checkbox
                  id="edit-mode"
                  checked={isEditMode}
                  onCheckedChange={handleEditModeChange}
                  disabled={isProcessing}
              />
              <Label htmlFor="edit-mode" className="text-sm">
                Redigera din senaste resa
              </Label>
            </div>
        )}

        <div className="flex gap-4">
          <div className="space-y-2 flex-1">
            <Label>Mätarställning</Label>
            <Input
                type="number"
                value={lastOdometer}
                placeholder={tripsLoading ? 'Laddar ...' : ''}
                disabled
            />
          </div>
          <div className="space-y-2 flex-1">
            <Label>Ny mätarställning</Label>
            <Input
                type="number"
                value={newOdometer}
                disabled
            />
          </div>
        </div>

        <div className="flex gap-4">
          <div className="space-y-2 flex-1">
            <Label>Sista siffror</Label>
            <Input
                min="0"
                max="9999"
                type="number"
                value={editOdometer}
                onChange={(e) => {
                  const value = e.target.value;
                  if (value === '') {
                    resetAllFields(lastOdometer);
                  } else if (/^\d{1,4}$/.test(value)) {
                    handleOdometerChange(value);
                  }
                }}
                disabled={isProcessing || tripsLoading}
            />
          </div>
          <div className="space-y-2 flex-1">
            <Label>Sträcka</Label>
            <Input
                value={tripDistance + ' km'}
                disabled
            />
          </div>
          <div className="space-y-2 flex-1">
            <Label>Kostnad</Label>
            <Input
                value={Math.round(Number(cost)) + ' kr'}
                disabled
            />
          </div>
        </div>

        <div className="space-y-2">
          <Label>Kommentar</Label>
          <Input
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              disabled={isProcessing}
          />
        </div>

        {bookingSelectionLoading && !isEditMode && <p role="status">Söker bokning...</p>}
        {bookingSelectionError && !isEditMode && <p role="alert">{bookingSelectionError}</p>}

        {!isEditMode && !bookingSelectionLoading && !bookingSelectionError &&
          location.state?.booking && location.state.booking.car.id === selectedCar &&
          (location.state.booking.id !== connectedBooking?.id ||
           location.state.booking.parent_id !== connectedBooking?.parent_id) && (
            <Alert variant="warning">
              <AlertTriangle size={16} />
              <AlertDescription>
                Den valda bokningen är inte nästa ologgade i tidsordning. Kontrollera vilken bokning som föreslås.
              </AlertDescription>
            </Alert>
        )}

        {selectedCar && !connectedBooking && !bookingSelectionLoading && !bookingSelectionError && !isEditMode && (
            <Alert variant="warning">
              <AlertTriangle size={16} />
              <AlertDescription>
                Ingen ologgad bokning hittades för vald bil. Kontrollera att du loggar rätt resa.
              </AlertDescription>
            </Alert>
        )}

        {connectedBooking && !isEditMode && !bookingSelectionLoading && !bookingSelectionError && (
            <div className="flex items-center space-x-2">
              <Checkbox
                  id="connected-booking"
                  checked={isConnectedBooking}
                  onCheckedChange={(state) => {
                    if (state !== 'indeterminate') {
                      setIsConnectedBooking(state);
                      dispatch(setSelectedUsers(state
                        ? connectedBooking.users.map(u => u.id)
                        : [user.user_id]));
                    }
                  }}
                  disabled={isProcessing}
              />
               <Label htmlFor="connected-booking" className="text-sm">
                 {connectedBookingLabel()}
               </Label>
             </div>
         )}

        {!isEditMode && !bookingSelectionLoading && !bookingSelectionError && connectedBooking && connectedBooking.date && connectedBooking.date !== format(new Date(), 'yyyy-MM-dd') && (
            <Alert variant="warning">
              <AlertTriangle size={16} />
              <AlertDescription>
                Observera: Du loggar en bokning från {format(new Date(connectedBooking.date + 'T00:00:00'), 'EEE d MMM', { locale: sv })}. Kontrollera att detta är korrekt!
              </AlertDescription>
            </Alert>
        )}

        {/* FIXME: Använd Alert istället? */}
        {errorMessage && (
            <div className="text-red-500">
              {errorMessage}
            </div>
        )}

        {/* FIXME: Bör vara enabled så att användaren får feedback på felaktig inmatning. Fast inte om "isProcessing".
            Måste se till att errorMessage nollställs när felet korrigeras. */}
        <Button
            className="w-full"
            onClick={handleSubmit}
            disabled={
                isProcessing || !selectedCar || selectedUsers.length === 0 || !newOdometer || tripDistance <= 0 ||
                (!isEditMode && (bookingSelectionLoading || Boolean(bookingSelectionError)))
            }
        >
          {isProcessing && isOnline() ? 'Sparar ...' : (isEditMode ? 'Uppdatera resa' : 'Spara resa')}
        </Button>
        {isEditMode && lastTrip && canEdit && (
          <Button
            className="w-full"
            variant="destructive"
            onClick={handleDelete}
            disabled={isProcessing || tripsLoading}
          >
            Radera loggning
          </Button>
        )}
      </Card>
  );
}
