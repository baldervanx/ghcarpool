import React, { useState } from 'react';
import {
  collection,
  query,
  where,
  getDocs,
  doc,
  runTransaction
} from 'firebase/firestore';
import { db } from '@/db/firebase';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AlertTriangle, RefreshCw, Wrench } from 'lucide-react';
import { format } from 'date-fns';

type AffectedBooking = {
  bookingDocumentId: string;
  bookingId: string;
  date: string;
  carName: string;
  bookedBy: string;
  carId: string | undefined;
  bookedById: string | undefined;
  startTime: number;
  endTime: number;
  recurrenceId: string;
  loggedId: string | undefined;
};

const bookingKey = (booking: AffectedBooking) =>
  JSON.stringify([booking.bookingDocumentId, booking.bookingId]);

const formatTime = (minutes: number) =>
  `${Math.floor(minutes / 60).toString().padStart(2, '0')}:${(minutes % 60).toString().padStart(2, '0')}`;

const getReferenceId = (reference: unknown): string | undefined => {
  if (typeof reference === 'string') return reference;
  if (reference && typeof reference === 'object' && 'id' in reference) {
    return (reference as { id?: string }).id;
  }
  return undefined;
};

const AdminTrips = () => {
  const [affectedBookings, setAffectedBookings] = useState<AffectedBooking[]>([]);
  const [selectedBookings, setSelectedBookings] = useState<Set<string>>(new Set());
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isRepairing, setIsRepairing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [hasScanned, setHasScanned] = useState(false);

  const findAffectedBookings = async (): Promise<AffectedBooking[]> => {
    const today = format(new Date(), 'yyyy-MM-dd');
    const [bookingSnapshot, recurrenceSnapshot, carSnapshot, userSnapshot] = await Promise.all([
      getDocs(query(collection(db, 'date-car-bookings'), where('date', '>=', today))),
      getDocs(collection(db, 'recurrence')),
      getDocs(collection(db, 'cars')),
      getDocs(collection(db, 'users'))
    ]);

    const recurrenceIsMultiDay = new Map(
      recurrenceSnapshot.docs.map(recurrenceDoc => [
        recurrenceDoc.id,
        recurrenceDoc.data().isMultiDay
      ])
    );
    const carNames = new Map(
      carSnapshot.docs.map(carDoc => [carDoc.id, carDoc.data().name || carDoc.id])
    );
    const userNames = new Map(
      userSnapshot.docs.map(userDoc => [
        userDoc.id,
        userDoc.data().shortName || userDoc.data().email || userDoc.id
      ])
    );

    return bookingSnapshot.docs.flatMap(bookingDoc => {
        const data = bookingDoc.data();
        const carId = getReferenceId(data.car);
        const carName = carNames.get(carId) || carId || 'Okänd bil';

        return data.bookings
          .filter(booking =>
            booking.recurrenceId &&
            booking.logged &&
            recurrenceIsMultiDay.get(booking.recurrenceId) === false
          )
          .map(booking => {
            const userId = getReferenceId(booking.byUser);
            return {
              bookingDocumentId: bookingDoc.id,
              bookingId: booking.id,
              date: data.date,
              carName,
              bookedBy: userNames.get(userId) || userId || 'Okänd användare',
              carId,
              bookedById: userId,
              startTime: booking.startTime,
              endTime: booking.endTime,
              recurrenceId: booking.recurrenceId,
              loggedId: getReferenceId(booking.logged)
            };
          });
      })
      .sort((a, b) => a.date.localeCompare(b.date) || a.carName.localeCompare(b.carName));
  };

  const scanBookings = async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const bookings = await findAffectedBookings();
      setAffectedBookings(bookings);
      setSelectedBookings(new Set(bookings.map(bookingKey)));
      setHasScanned(true);
    } catch (error) {
      console.error('Error scanning recurring bookings:', error);
      setErrorMessage('Kunde inte läsa framtida återkommande bokningar.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRepairBookings = async () => {
    setIsRepairing(true);
    setErrorMessage(null);
    try {
      const today = format(new Date(), 'yyyy-MM-dd');
      const selected = affectedBookings.filter(booking => selectedBookings.has(bookingKey(booking)));
      const documentIds = [...new Set(selected.map(booking => booking.bookingDocumentId))];
      const recurrenceIds = [...new Set(selected.map(booking => booking.recurrenceId))];
      if (selected.length === 0) throw new Error('No bookings selected');

      await runTransaction(db, async transaction => {
        const bookingDocs = await Promise.all(documentIds.map(id =>
          transaction.get(doc(db, 'date-car-bookings', id))
        ));
        const recurrenceDocs = await Promise.all(recurrenceIds.map(id =>
          transaction.get(doc(db, 'recurrence', id))
        ));
        if (recurrenceDocs.some(snapshot => !snapshot.exists() || snapshot.data().isMultiDay !== false)) {
          throw new Error('A recurrence has changed since the scan');
        }

        for (const snapshot of bookingDocs) {
          if (!snapshot.exists()) throw new Error('A booking document no longer exists');
          const data = snapshot.data();
          const selectedInDocument = selected.filter(booking => booking.bookingDocumentId === snapshot.id);
          if (selectedInDocument.some(booking => {
            const current = data.bookings.find(item => item.id === booking.bookingId);
            return data.date !== booking.date || data.date < today || !current?.logged ||
              getReferenceId(data.car) !== booking.carId ||
              getReferenceId(current.byUser) !== booking.bookedById ||
              current.recurrenceId !== booking.recurrenceId ||
              !booking.loggedId || getReferenceId(current.logged) !== booking.loggedId ||
              current.startTime !== booking.startTime || current.endTime !== booking.endTime;
          })) {
            throw new Error('A selected booking has changed since the scan');
          }
          const ids = new Set(selectedInDocument.map(booking => booking.bookingId));
          const bookings = data.bookings.map(booking => {
            if (!ids.has(booking.id)) return booking;
            const { logged, ...bookingWithoutLogged } = booking;
            return bookingWithoutLogged;
          });
          transaction.update(snapshot.ref, { bookings });
        }
      });

      setAffectedBookings(current => current.filter(booking => !selectedBookings.has(bookingKey(booking))));
      setSelectedBookings(new Set());
      setIsDialogOpen(false);
    } catch (error) {
      console.error('Error repairing recurring bookings:', error);
      setErrorMessage('Kunde inte reparera bokningarna. Inga ändringar genomfördes. Sök igen och kontrollera listan.');
    } finally {
      setIsRepairing(false);
    }
  };

  const affectedBookingCount = affectedBookings.length;
  const selectedBookingCount = selectedBookings.size;

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold">Reparera återkommande bokningar</h2>
          <p className="text-sm text-muted-foreground">
            Tar bort felaktig loggning från valda recurring-bokningar från och med idag.
          </p>
        </div>
        <Button onClick={scanBookings} disabled={isLoading || isRepairing} variant="outline">
          <RefreshCw className="mr-2" />
          {isLoading ? 'Söker ...' : 'Sök igen'}
        </Button>
      </div>

      <Alert variant="warning">
        <AlertTriangle size={16} />
        <AlertDescription>
          Verktyget kan ändra markerade bokningar från och med idag som tillhör en recurrence med
          <code className="mx-1">isMultiDay=false</code> och har ett
          <code className="mx-1">logged</code>-fält. Multi-day-bokningar påverkas inte.
        </AlertDescription>
      </Alert>

      {errorMessage && (
        <Alert variant="destructive">
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      )}

      {hasScanned && (
        <div className="border border-amber-700 bg-amber-50 text-amber-950 p-4 rounded space-y-3">
          {affectedBookingCount === 0
            ? 'Inga loggade recurring-bokningar från och med idag hittades.'
            : <>
                <p className="font-semibold">
                  {affectedBookingCount} bokning{affectedBookingCount === 1 ? '' : 'ar'} hittades.
                  {' '}{selectedBookingCount} markerade. Avmarkera bokningar som är korrekt loggade.
                </p>
                <div className="overflow-x-auto rounded border border-amber-700 bg-white text-gray-950">
                  <table className="w-full text-sm">
                    <thead className="bg-amber-100 text-left text-amber-950">
                      <tr>
                        <th className="px-3 py-2 font-semibold">Reparera</th>
                        <th className="px-3 py-2 font-semibold">Bil</th>
                        <th className="px-3 py-2 font-semibold">Datum</th>
                        <th className="px-3 py-2 font-semibold">Tid</th>
                        <th className="px-3 py-2 font-semibold">Bokad av</th>
                      </tr>
                    </thead>
                    <tbody>
                      {affectedBookings.map(booking => (
                        <tr
                          key={bookingKey(booking)}
                          className="border-t border-gray-200"
                        >
                          <td className="px-3 py-2">
                            <Checkbox
                              aria-label={`Reparera ${booking.carName}, ${booking.date}, ${formatTime(booking.startTime)}–${formatTime(booking.endTime)}, ${booking.bookedBy}`}
                              checked={selectedBookings.has(bookingKey(booking))}
                              disabled={isLoading || isRepairing}
                              onCheckedChange={checked => setSelectedBookings(current => {
                                const next = new Set(current);
                                if (checked === true) next.add(bookingKey(booking));
                                else next.delete(bookingKey(booking));
                                return next;
                              })}
                            />
                          </td>
                          <td className="px-3 py-2">{booking.carName}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{booking.date}</td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            {formatTime(booking.startTime)}–{formatTime(booking.endTime)}
                          </td>
                          <td className="px-3 py-2">{booking.bookedBy}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>}
        </div>
      )}

      <div className="flex justify-end">
        <AlertDialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <AlertDialogTrigger asChild>
            <Button
              variant="destructive"
              disabled={isLoading || isRepairing || selectedBookingCount === 0}
            >
              <Wrench className="mr-2" /> Reparera hittade bokningar
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Reparera recurring-bokningar?</AlertDialogTitle>
              <AlertDialogDescription>
                Detta tar bort logged från {selectedBookingCount} markerade recurring-bokningar.
                Åtgärden kan inte ångras.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={handleRepairBookings}
                disabled={isRepairing || isLoading || selectedBookingCount === 0}
              >
                {isRepairing ? 'Reparerar ...' : 'Reparera'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  );
};

export default AdminTrips;
