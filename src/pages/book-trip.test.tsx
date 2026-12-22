import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import store, { setAuthState, setBookings, setCarState, setSelectedUsers, setTrips, setUsers, DateCarBooking, Booking } from '@/store';
import BookTrip from './book-trip';
import { BookTripPage } from '@/test/bookTripPage';
import { getCollectionDocs, resetMockData } from '@/test/mocks';
import { format, addDays } from 'date-fns';
import { doc, runTransaction } from 'firebase/firestore';
import * as firestore from 'firebase/firestore';
import type { Transaction } from 'firebase/firestore';
import { db } from '@/db/firebase';
import { clearBookingDiagnostics, getBookingDiagnostics } from '@/lib/booking-diagnostics';

const navMock = vi.fn();
vi.mock('react-router-dom', async (orig) => { const mod = await orig(); return { ...mod, useNavigate: () => navMock }; });

function seedBaseStore() {
  store.dispatch(setAuthState({ user: { uid: 'uid-1', email: 'u1@example.com', user_id: 'u1', isAdmin: false }, isMember: true, loading: false }));
  store.dispatch(setUsers([{ id: 'u1', email: 'u1@example.com', isAdmin: false, shortName: 'U1' }] as any));
  store.dispatch(setCarState({ cars: [{ id: 'car1', name: 'Car 1', range: 100, order: 1, hasLog: false }], selectedCar: 'car1' }));
  store.dispatch(setSelectedUsers(['u1']));
  store.dispatch(setBookings([]));
  store.dispatch(setTrips([]));
}

function buildExistingSingle(date: string): DateCarBooking {
  return { id: 'dcb-existing', date, car: { id: 'car1' }, bookings: [{ id: 'b-existing', users: [{ id: 'u1' }], startTime: 480, endTime: 540, distance: 5, destination: 'X', byUser: { id: 'u1' }, comment: 'Existing' }] } as any;
}
const pushBookingsState = (dcb: DateCarBooking[]) => store.dispatch(setBookings(dcb));
const firestoreDay = (day: DateCarBooking) => ({ ...day, car: doc(db, 'cars', day.car.id) });

describe('BookTrip scenarios', () => {
  beforeEach(() => { resetMockData(); navMock.mockReset(); seedBaseStore(); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs(); clearBookingDiagnostics(); });

  it('creates a simple booking and persists it', async () => {
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter initialEntries={['/book-trip']}><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setDistance('10');
    await page.submit();
    await waitFor(() => expect(navMock.mock.calls.some(c => c[0].toString().includes('/booking-overview'))).toBe(true));
    const docs = getCollectionDocs('date-car-bookings');
    expect(docs.length).toBe(1); expect(docs[0].bookings.length).toBe(1);
    expect(screen.queryByRole('region', { name: 'Bokningsdiagnostik' })).toBeNull();
  });

  it('uses the server booking day when the local booking list is stale', async () => {
    const date = format(new Date(), 'yyyy-MM-dd');
    const existing = buildExistingSingle(date);
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', existing.id), firestoreDay(existing));
    });
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('09', '00');
    await page.selectEnd('10', '00');
    await page.setDistance('10');
    await page.submit();
    await waitFor(() => expect(navMock).toHaveBeenCalled());
    const docs = getCollectionDocs('date-car-bookings');
    expect(docs).toHaveLength(1);
    expect(docs[0].id).toBe(existing.id);
    expect(docs[0].bookings).toHaveLength(2);
  });

  it('rejects an overlapping booking found on the server but missing locally', async () => {
    const existing = buildExistingSingle(format(new Date(), 'yyyy-MM-dd'));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', existing.id), firestoreDay(existing));
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setDistance('10');
    await page.submit();
    expect(await screen.findByText(/krockar med bokning/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(1);
    expect(getCollectionDocs('date-car-bookings')[0].bookings).toHaveLength(1);
    expect(navMock).not.toHaveBeenCalled();
  });

  it('checks a booking day created after the server read before creating its own', async () => {
    const date = format(new Date(), 'yyyy-MM-dd');
    const existing = buildExistingSingle(date);
    const originalRead = firestore.getDocsFromServer;
    vi.spyOn(firestore, 'getDocsFromServer').mockImplementationOnce(async bookingQuery => {
      const snapshot = await originalRead(bookingQuery);
      await runTransaction(db, async transaction => {
        transaction.set(doc(db, 'date-car-bookings', `dcb_${date}_car1`), firestoreDay(existing));
      });
      return snapshot;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setDistance('10');
    await page.submit();
    expect(await screen.findByText(/krockar med bokning/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(1);
    expect(getCollectionDocs('date-car-bookings')[0].bookings).toHaveLength(1);
    expect(navMock).not.toHaveBeenCalled();
  });

  it('does not save when the server already has duplicate booking days', async () => {
    const existing = buildExistingSingle(format(new Date(), 'yyyy-MM-dd'));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', 'first'), firestoreDay(existing));
      transaction.set(doc(db, 'date-car-bookings', 'second'), firestoreDay(existing));
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('10', '00');
    await page.selectEnd('11', '00');
    await page.setDistance('10');
    await page.submit();
    expect(await screen.findByText(/Bokningsdagen är inte entydig/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(2);
    expect(navMock).not.toHaveBeenCalled();
  });

  it('does not save when the server booking days cannot be read', async () => {
    vi.spyOn(firestore, 'getDocsFromServer').mockRejectedValueOnce(new Error('Serverläsningen misslyckades.'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setDistance('10');
    await page.submit();
    expect(await screen.findByText(/Kunde inte läsa aktuella bokningar från servern/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(0);
    expect(navMock).not.toHaveBeenCalled();
  });

  it('checks multi-day bookings against server days missing from the local list', async () => {
    const existing = buildExistingSingle(format(addDays(new Date(), 1), 'yyyy-MM-dd'));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', existing.id), firestoreDay(existing));
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.toggleMultiDay();
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setEndDate(format(addDays(new Date(), 2), 'yyyy-MM-dd'));
    await page.setDistance('10');
    await page.submit();
    expect(await screen.findByText(/krockar/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(1);
    expect(getCollectionDocs('recurrence')).toHaveLength(0);
    expect(navMock).not.toHaveBeenCalled();
  });

  it('does not block a recurring series because of duplicates on an unrelated weekday', async () => {
    const duplicateDay = addDays(new Date(), 1);
    const selectedDay = addDays(new Date(), 2);
    const existing = buildExistingSingle(format(duplicateDay, 'yyyy-MM-dd'));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', 'first'), firestoreDay(existing));
      transaction.set(doc(db, 'date-car-bookings', 'second'), firestoreDay(existing));
    });
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.toggleRecurring();
    await page.selectRecurringDay((selectedDay.getDay() + 6) % 7);
    await page.selectStart('10', '00');
    await page.selectEnd('11', '00');
    await page.setEndDate(format(addDays(new Date(), 7), 'yyyy-MM-dd'));
    await page.setDistance('10');
    await page.submit();
    await waitFor(() => expect(navMock).toHaveBeenCalled());
    expect(getCollectionDocs('recurrence')).toHaveLength(1);
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(3);
  });

  it('keeps a save pending across navigation and does not navigate back when it completes', async () => {
    const original = firestore.runTransaction;
    let finishCommit = () => {};
    const pendingCommit = new Promise<void>(resolve => { finishCommit = resolve; });
    vi.spyOn(firestore, 'runTransaction').mockImplementationOnce(async (database, callback) => {
      await pendingCommit;
      return original(database, callback);
    });
    const page = new BookTripPage();
    const oldPage = render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setDistance('10');
    await page.submit();
    await waitFor(() => expect(firestore.runTransaction).toHaveBeenCalled());
    oldPage.unmount();

    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    expect(screen.getByRole('status').textContent).toContain('sparas fortfarande');
    expect((screen.getByRole('button', { name: 'Boka resa' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { finishCommit(); });
    expect(await screen.findByText(/Den tidigare bokningen har sparats/)).toBeTruthy();
    expect(navMock).not.toHaveBeenCalled();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(1);
  });

  it('reports an uncertain save after leaving and returning to the editor', async () => {
    let finishCommit = () => {};
    const pendingCommit = new Promise<void>(resolve => { finishCommit = resolve; });
    vi.spyOn(firestore, 'runTransaction').mockImplementationOnce(async () => {
      await pendingCommit;
      throw new Error('Network error');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const page = new BookTripPage();
    const oldPage = render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setDistance('10');
    await page.submit();
    await waitFor(() => expect(firestore.runTransaction).toHaveBeenCalled());
    oldPage.unmount();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await act(async () => { finishCommit(); });
    expect(await screen.findByText(/Den tidigare sparningen kunde inte bekräftas/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(0);
    expect(navMock).not.toHaveBeenCalled();
  });

  it.each(['-1', '1.5', '2147483648'])('does not save invalid booking distance %s', async distance => {
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setDistance(distance);
    await page.submit();
    expect(await screen.findByText(/Distansen måste vara ett heltal/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(0);
    expect(navMock).not.toHaveBeenCalled();
  });

  it('does not save an end time after 24:00', async () => {
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('24', '15');
    await page.setDistance('10');
    await page.submit();
    expect(await screen.findByText(/Ange giltiga tider/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(0);
  });

  it('does not save a multi-day booking ending at 00:00 on its final day', async () => {
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    await page.toggleMultiDay();
    await page.selectStart('08', '00');
    await page.selectEnd('00', '00');
    await page.setEndDate(format(addDays(new Date(), 1), 'yyyy-MM-dd'));
    await page.setDistance('10');
    await page.submit();
    expect(await screen.findByText(/måste sluta efter 00:00/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(0);
    expect(getCollectionDocs('recurrence')).toHaveLength(0);
  });

  it.each(['recurring', 'multi-day'])('does not save a %s series ending before or on its start date', async kind => {
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter><BookTrip /></MemoryRouter></Provider>);
    if (kind === 'recurring') {
      await page.toggleRecurring();
      await page.selectRecurringDay(0);
    } else {
      await page.toggleMultiDay();
    }
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setEndDate(format(new Date(), 'yyyy-MM-dd'));
    await page.setDistance('10');
    await page.submit();
    expect(await screen.findByText(/Slutdatum måste vara efter startdatum/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(0);
    expect(getCollectionDocs('recurrence')).toHaveLength(0);
  });

  it('creates a recurring booking across selected weekdays', async () => {
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter initialEntries={['/book-trip']}><BookTrip /></MemoryRouter></Provider>);
    const endDateStr = format(addDays(new Date(), 7), 'yyyy-MM-dd');
    await page.selectStart('10', '00');
    await page.selectEnd('11', '00');
    await page.toggleRecurring();
    await page.selectRecurringDay(0); // Monday
    await page.selectRecurringDay(2); // Wednesday
    await page.setEndDate(endDateStr);
    await page.setDistance('12');
    await page.submit();
    await waitFor(() => expect(navMock.mock.calls.some(c => c[0].toString().includes('/booking-overview'))).toBe(true));
    const docs = getCollectionDocs('date-car-bookings');
    expect(docs.length).toBeGreaterThanOrEqual(2);
    docs.forEach(d => d.bookings.forEach((b: Booking) => { expect(b.recurrenceId).toBeTruthy(); expect(b.startTime).toBe(600); expect(b.endTime).toBe(660); }));
  });

  it('creates a multi-day booking spanning several days', async () => {
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter initialEntries={['/book-trip']}><BookTrip /></MemoryRouter></Provider>);
    const endDate = addDays(new Date(), 2); const endDateStr = format(endDate, 'yyyy-MM-dd');
    await page.toggleMultiDay();
    await page.selectStart('08', '00');
    await page.selectEnd('10', '00');
    await page.setEndDate(endDateStr);
    await page.setDistance('50');
    await page.submit();
    await waitFor(() => expect(navMock.mock.calls.some(c => c[0].toString().includes('/booking-overview'))).toBe(true));
    const docs = getCollectionDocs('date-car-bookings');
    expect(docs.length).toBe(3);
    const lastDay = docs.find(d => d.date === endDateStr); expect(lastDay).toBeTruthy();
    const lastBooking = lastDay!.bookings.find((b: Booking) => b.endTime === 600); expect(lastBooking).toBeTruthy();
  });

  it('edits an existing booking (same date) and updates distance', async () => {
    const existingDate = format(new Date(), 'yyyy-MM-dd');
    const existing = buildExistingSingle(existingDate);
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', existing.id), firestoreDay(existing));
    });
    pushBookingsState([existing]);
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter initialEntries={[{ pathname: '/book-trip', state: { parent_id: 'dcb-existing', booking_id: 'b-existing' } }]}><BookTrip /></MemoryRouter></Provider>);
    await page.selectEnd('10', '00');
    await page.setDistance('15');
    await page.submit();
    await waitFor(() => expect(navMock.mock.calls.some(c => c[0].toString().includes('/booking-overview'))).toBe(true));
    const docs = getCollectionDocs('date-car-bookings');
    expect(docs.length).toBe(1);
    const updated = docs[0].bookings.find((b: Booking) => b.id === 'b-existing');
    expect(updated).toBeTruthy(); expect(updated!.endTime).toBe(600); expect(updated!.distance).toBe(15);
  });

  it('does not erase a log link added after an ordinary booking was opened', async () => {
    const existing = buildExistingSingle(format(new Date(), 'yyyy-MM-dd'));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', existing.id), firestoreDay(existing));
    });
    pushBookingsState([existing]);
    render(<Provider store={store}><MemoryRouter initialEntries={[{
      pathname: '/book-trip', state: { parent_id: existing.id, booking_id: 'b-existing' },
    }]}><BookTrip /></MemoryRouter></Provider>);
    await screen.findByRole('button', { name: 'Spara ändringar' });
    await runTransaction(db, async transaction => {
      const ref = doc(db, 'date-car-bookings', existing.id);
      const snapshot = await transaction.get(ref);
      transaction.update(ref, { bookings: [{ ...snapshot.data().bookings[0], logged: doc(db, 'trips', 'concurrent') }] });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }));
    expect(await screen.findByText(/Bokningen eller dess loggkoppling har ändrats/)).toBeTruthy();
    expect(navMock).not.toHaveBeenCalled();
    expect(getCollectionDocs('date-car-bookings')[0].bookings[0].logged.id).toBe('concurrent');
  });

  it('loads the whole multi-day booking for its own car before allowing edits', async () => {
    const dates = [0, 1, 2].map(day => format(addDays(new Date(), day), 'yyyy-MM-dd'));
    const series: DateCarBooking[] = dates.map((date, index) => ({
      id: `day-${index}`,
      date,
      car: { id: 'car1' },
      bookings: [{
        id: `booking-${index}`,
        users: [{ id: 'u1' }],
        byUser: { id: 'u1' },
        startTime: index === 0 ? 510 : 0,
        endTime: index === 2 ? 645 : 1440,
        distance: index === 2 ? 85 : 0,
        destination: 'X',
        recurrenceId: 'series',
      }],
    }));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'recurrence', 'series'), {
        isMultiDay: true, recurringStartDate: dates[0], recurringEndDate: dates[2], recurringDays: [],
      });
      series.forEach(day => transaction.set(doc(db, 'date-car-bookings', day.id), firestoreDay(day)));
    });
    pushBookingsState(series);
    store.dispatch(setCarState({
      cars: [
        { id: 'car1', name: 'Car 1', range: 100, order: 1, hasLog: false },
        { id: 'car2', name: 'Car 2', range: 100, order: 2, hasLog: false },
      ],
      selectedCar: 'car2',
    }));

    const getDoc = firestore.getDoc;
    let finishRead = () => {};
    vi.spyOn(firestore, 'getDoc').mockImplementationOnce(ref => new Promise(resolve => {
      finishRead = () => { void getDoc(ref).then(resolve); };
    }));
    render(<Provider store={store}><MemoryRouter initialEntries={[{
      pathname: '/book-trip', state: { parent_id: 'day-1', booking_id: 'booking-1' },
    }]}><BookTrip /></MemoryRouter></Provider>);

    expect(screen.getByRole('status').textContent).toContain('Laddar bokning');
    expect(screen.queryByRole('button', { name: /Spara ändringar|Radera bokning/ })).toBeNull();
    await act(async () => { finishRead(); });
    await screen.findByRole('button', { name: 'Spara ändringar' });
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('85');
    expect(document.querySelector('button[name="Starttid-hour"]')?.textContent).toContain('08');
    expect(document.querySelector('button[name="Starttid-minute"]')?.textContent).toContain('30');
    expect(document.querySelector('button[name="Sluttid-hour"]')?.textContent).toContain('10');
    expect(document.querySelector('button[name="Sluttid-minute"]')?.textContent).toContain('45');
    expect((document.querySelectorAll('input[type="date"]')[0] as HTMLInputElement).value).toBe(dates[0]);
    expect((document.querySelectorAll('input[type="date"]')[1] as HTMLInputElement).value).toBe(dates[2]);

    const page = new BookTripPage();
    await page.setDistance('90');
    act(() => pushBookingsState([...series]));
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('90');
    await page.submit();
    await waitFor(() => expect(navMock).toHaveBeenCalled());
    const saved = getCollectionDocs('date-car-bookings');
    expect(saved.find(day => day.date === dates[0])?.bookings[0].startTime).toBe(510);
    expect(saved.find(day => day.date === dates[2])?.bookings[0]).toMatchObject({ endTime: 645, distance: 90 });
  });

  it.each(['missing-middle', 'missing-recurrence', 'read-error'])(
    'does not allow modifying an incompletely loaded series (%s)',
    async scenario => {
      const dates = [0, 1, 2].map(day => format(addDays(new Date(), day), 'yyyy-MM-dd'));
      const series: DateCarBooking[] = [0, 2].map(index => ({
        id: `day-${index}`, date: dates[index], car: { id: 'car1' },
        bookings: [{
          id: `booking-${index}`, users: [{ id: 'u1' }], byUser: { id: 'u1' },
          startTime: 480, endTime: 540, distance: 5, destination: '', recurrenceId: 'series',
        }],
      }));
      if (scenario !== 'missing-recurrence') {
        await runTransaction(db, async transaction => {
          transaction.set(doc(db, 'recurrence', 'series'), {
            isMultiDay: true, recurringStartDate: dates[0], recurringEndDate: dates[2],
          });
        });
      }
      if (scenario === 'read-error') {
        vi.spyOn(firestore, 'getDoc').mockRejectedValueOnce(new Error('Nätverksfel'));
      }
      vi.spyOn(console, 'error').mockImplementation(() => {});
      pushBookingsState(series);
      render(<Provider store={store}><MemoryRouter initialEntries={[{
        pathname: '/book-trip', state: { parent_id: 'day-0', booking_id: 'booking-0' },
      }]}><BookTrip /></MemoryRouter></Provider>);

      expect((await screen.findByRole('alert')).textContent).toContain(
        scenario === 'missing-middle' ? 'Hela flerdagarsbokningen' :
          scenario === 'missing-recurrence' ? 'Bokningsserien saknas' : 'Nätverksfel',
      );
      expect(screen.queryByRole('button', { name: /Spara ändringar|Radera bokning/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'Tillbaka' })).toBeTruthy();
    },
  );

  it('links only the selected recurring occurrence and preserves the rest of the series', async () => {
    const dates = [-7, -6, -5].map(day => format(addDays(new Date(), day), 'yyyy-MM-dd'));
    const series: DateCarBooking[] = dates.map((date, index) => ({
      id: `recurring-day-${index}`, date, car: { id: 'car1' },
      bookings: [{
        id: `recurring-${index}`, users: [{ id: 'u1' }], byUser: { id: 'u1' },
        startTime: 480, endTime: 540, distance: 5, destination: '',
        recurrenceId: 'weekly', ...(index !== 1 ? { logged: `trip-${index}` } : {}),
      }],
    }));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'recurrence', 'weekly'), {
        isMultiDay: false, recurringStartDate: dates[0], recurringEndDate: dates[2], recurringDays: [0, 1, 2, 3, 4, 5, 6],
      });
      transaction.set(doc(db, 'trips', 'chosen-trip'), { car: doc(db, 'cars', 'car1') });
      series.forEach(day => transaction.set(doc(db, 'date-car-bookings', day.id), {
        ...firestoreDay(day),
        bookings: day.bookings.map(b => ({
          ...b, ...(b.logged ? { logged: doc(db, 'trips', b.logged) } : {}),
        })),
      }));
    });
    pushBookingsState(series);
    store.dispatch(setTrips([{
      id: 'chosen-trip', car: { id: 'car1' }, byUser: { id: 'u1' }, users: [{ id: 'u1' }],
      odo: 100, timestamp: 'test', distance: 5, cost: 5,
    }]));
    render(<Provider store={store}><MemoryRouter initialEntries={[{
      pathname: '/book-trip', state: { parent_id: series[1].id, booking_id: 'recurring-1' },
    }]}><BookTrip /></MemoryRouter></Provider>);

    await screen.findByRole('button', { name: 'Spara ändringar' });
    await userEvent.click(screen.getByRole('combobox', { name: 'Koppla till loggad resa' }));
    await userEvent.click(await screen.findByRole('option', { name: /100 - test/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }));
    await waitFor(() => expect(navMock).toHaveBeenCalled());

    const saved = getCollectionDocs('date-car-bookings');
    expect(saved).toHaveLength(3);
    expect(saved.find(day => day.id === series[0].id)?.bookings[0].logged.id).toBe('trip-0');
    expect(saved.find(day => day.id === series[1].id)?.bookings[0].logged.id).toBe('chosen-trip');
    expect(saved.find(day => day.id === series[2].id)?.bookings[0].logged.id).toBe('trip-2');
    expect(getCollectionDocs('recurrence')[0].recurringStartDate).toBe(dates[0]);
  });

  it.each(['missing', 'wrong car'])('does not link a %s trip from stale trip data', async scenario => {
    const date = format(addDays(new Date(), -1), 'yyyy-MM-dd');
    const existing = buildExistingSingle(date);
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', existing.id), firestoreDay(existing));
      if (scenario === 'wrong car') {
        transaction.set(doc(db, 'trips', 'chosen-trip'), { car: doc(db, 'cars', 'car2') });
      }
    });
    pushBookingsState([existing]);
    store.dispatch(setTrips([{
      id: 'chosen-trip', car: { id: 'car1' }, byUser: { id: 'u1' }, users: [{ id: 'u1' }],
      odo: 100, timestamp: 'test', distance: 5, cost: 5,
    }]));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<Provider store={store}><MemoryRouter initialEntries={[{
      pathname: '/book-trip', state: { parent_id: existing.id, booking_id: 'b-existing' },
    }]}><BookTrip /></MemoryRouter></Provider>);

    await screen.findByRole('button', { name: 'Spara ändringar' });
    await userEvent.click(screen.getByRole('combobox', { name: 'Koppla till loggad resa' }));
    await userEvent.click(await screen.findByRole('option', { name: /100 - test/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }));
    expect(await screen.findByText(/Den valda loggningen finns inte längre för bilen/)).toBeTruthy();
    expect(getCollectionDocs('date-car-bookings')[0].bookings[0].logged).toBeUndefined();
    expect(navMock).not.toHaveBeenCalled();
  });

  it.each(['shortening', 'changing distance'])('protects a logged multi-day occurrence when %s', async operation => {
    const dates = [0, 1, 2].map(day => format(addDays(new Date(), day), 'yyyy-MM-dd'));
    const series: DateCarBooking[] = dates.map((date, index) => ({
      id: `multi-day-${index}`, date, car: { id: 'car1' },
      bookings: [{
        id: `multi-${index}`, users: [{ id: 'u1' }], byUser: { id: 'u1' },
        startTime: index === 0 ? 480 : 0, endTime: index === 2 ? 600 : 1440,
        distance: index === 2 ? 15 : 0, destination: '', recurrenceId: 'multi',
        ...(index === 2 ? { logged: 'existing-trip' } : {}),
      }],
    }));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'recurrence', 'multi'), {
        isMultiDay: true, recurringStartDate: dates[0], recurringEndDate: dates[2], recurringDays: [],
      });
      series.forEach(day => transaction.set(doc(db, 'date-car-bookings', day.id), {
        ...firestoreDay(day), bookings: day.bookings.map(b => ({
          ...b, ...(b.logged ? { logged: doc(db, 'trips', b.logged) } : {}),
        })),
      }));
    });
    pushBookingsState(series);
    render(<Provider store={store}><MemoryRouter initialEntries={[{
      pathname: '/book-trip', state: { parent_id: series[1].id, booking_id: 'multi-1' },
    }]}><BookTrip /></MemoryRouter></Provider>);

    await screen.findByRole('button', { name: 'Spara ändringar' });
    const page = new BookTripPage();
    if (operation === 'shortening') await page.setEndDate(dates[1]);
    else await page.setDistance('20');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }));
    expect(await screen.findByText(operation === 'shortening'
      ? 'En loggad bokningsdag kan inte tas bort från serien.'
      : 'En loggad bokningsdag kan inte ändras.')).toBeTruthy();
    expect(navMock).not.toHaveBeenCalled();
    expect(getCollectionDocs('date-car-bookings')).toHaveLength(3);
    expect(getCollectionDocs('date-car-bookings').find(day => day.id === series[2].id)?.bookings[0].logged.id).toBe('existing-trip');
    expect(getCollectionDocs('date-car-bookings').find(day => day.id === series[2].id)?.bookings[0].distance).toBe(15);
    expect(getCollectionDocs('recurrence')[0].recurringEndDate).toBe(dates[2]);
  });

  it('can link missing multi-day occurrences without rewriting an already logged day', async () => {
    const dates = [-3, -2, -1].map(day => format(addDays(new Date(), day), 'yyyy-MM-dd'));
    const series: DateCarBooking[] = dates.map((date, index) => ({
      id: `link-day-${index}`, date, car: { id: 'car1' },
      bookings: [{
        id: `link-${index}`, users: [{ id: 'u1' }], byUser: { id: 'u1' },
        startTime: index === 0 ? 480 : 0, endTime: index === 2 ? 600 : 1440,
        distance: index === 2 ? 15 : 0, destination: '', recurrenceId: 'multi-link',
        ...(index === 0 ? { logged: 'existing-trip' } : {}),
      }],
    }));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'recurrence', 'multi-link'), {
        isMultiDay: true, recurringStartDate: dates[0], recurringEndDate: dates[2], recurringDays: [],
      });
      transaction.set(doc(db, 'trips', 'existing-trip'), { car: doc(db, 'cars', 'car1') });
      series.forEach((day, index) => transaction.set(doc(db, 'date-car-bookings', day.id), {
        ...firestoreDay(day), bookings: day.bookings.map(b => ({
          ...b, ...(b.logged ? { logged: doc(db, 'trips', b.logged) } : {}),
          ...(index === 0 ? { preservedField: 'keep' } : {}),
        })),
      }));
    });
    pushBookingsState(series);
    store.dispatch(setTrips([{
      id: 'existing-trip', car: { id: 'car1' }, byUser: { id: 'u1' }, users: [{ id: 'u1' }],
      odo: 100, timestamp: 'test', distance: 15, cost: 15,
    }]));
    render(<Provider store={store}><MemoryRouter initialEntries={[{
      pathname: '/book-trip', state: { parent_id: series[1].id, booking_id: 'link-1' },
    }]}><BookTrip /></MemoryRouter></Provider>);

    await screen.findByRole('button', { name: 'Spara ändringar' });
    await userEvent.click(screen.getByRole('combobox', { name: 'Koppla till loggad resa' }));
    await userEvent.click(await screen.findByRole('option', { name: /100 - test/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Spara ändringar' }));
    await waitFor(() => expect(navMock).toHaveBeenCalled());
    const saved = getCollectionDocs('date-car-bookings');
    expect(saved.every(day => day.bookings[0].logged.id === 'existing-trip')).toBe(true);
    expect(saved.find(day => day.id === series[0].id)?.bookings[0].preservedField).toBe('keep');
  });

  it('records booking transaction phases when diagnostics are enabled', async () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter initialEntries={['/book-trip']}><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setDistance('10');
    await page.submit();

    await waitFor(() => expect(navMock).toHaveBeenCalled());
    const log = getBookingDiagnostics().map(entry => entry.text).join('\n');
    expect(log).toContain('Bokning startar');
    expect(log).toContain('Transaktion startar');
    expect(log).toContain('Försök 1: transaktionsfunktion klar, väntar på Firestore');
    expect(log).toContain('Transaktion bekräftad');
    expect(log).not.toContain('u1@example.com');
    expect(screen.queryByText('Bokningsdiagnostik')).toBeNull();
  });

  it('records the pending phase while Firestore has not confirmed the transaction', async () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
    let finishCommit: () => void = () => {};
    const pendingCommit = new Promise<void>(resolve => { finishCommit = resolve; });
    vi.spyOn(firestore, 'runTransaction').mockImplementationOnce(async (_db, callback) => {
      const transaction = { get: firestore.getDoc, set: vi.fn() } as unknown as Transaction;
      const result = await callback(transaction);
      await pendingCommit;
      return result;
    });

    const page = new BookTripPage();
    render(<Provider store={store}><MemoryRouter initialEntries={['/book-trip']}><BookTrip /></MemoryRouter></Provider>);
    await page.selectStart('08', '00');
    await page.selectEnd('09', '00');
    await page.setDistance('10');
    await page.submit();

    expect(getBookingDiagnostics().some(entry => entry.text.includes('transaktionsfunktion klar, väntar på Firestore'))).toBe(true);
    expect(getBookingDiagnostics().some(entry => entry.text.includes('Transaktion bekräftad'))).toBe(false);
    finishCommit();
    await waitFor(() => expect(getBookingDiagnostics().some(entry => entry.text.includes('Transaktion bekräftad'))).toBe(true));
  });

  it('records document reads and completion when deleting a booking', async () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
    const existing = buildExistingSingle(format(new Date(), 'yyyy-MM-dd'));
    await runTransaction(db, async transaction => {
      transaction.set(doc(db, 'date-car-bookings', existing.id), firestoreDay(existing));
    });
    pushBookingsState([existing]);
    render(<Provider store={store}><MemoryRouter initialEntries={[{ pathname: '/book-trip', state: { parent_id: existing.id, booking_id: 'b-existing' } }]}><BookTrip /></MemoryRouter></Provider>);
    await userEvent.click(screen.getByRole('button', { name: 'Radera bokning' }));

    await waitFor(() => expect(navMock).toHaveBeenCalledWith('/booking-overview'));
    const log = getBookingDiagnostics().map(entry => entry.text).join('\n');
    expect(log).toContain('Radering startar');
    expect(log).toContain('Bokningsdag: läsning startar');
    expect(log).toContain('Bokningsdag: läsning klar');
    expect(log).toContain('Transaktion bekräftad');
    expect(log).not.toContain('dcb-existing');
  });
});

