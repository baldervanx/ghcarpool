import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import store, { setAuthState, setBookings, setCarState, setSelectedUsers, setUsers, DateCarBooking, Booking } from '@/store';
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
}

function buildExistingSingle(date: string): DateCarBooking {
  return { id: 'dcb-existing', date, car: { id: 'car1' }, bookings: [{ id: 'b-existing', users: [{ id: 'u1' }], startTime: 480, endTime: 540, distance: 5, destination: 'X', byUser: { id: 'u1' }, comment: 'Existing' }] } as any;
}
const pushBookingsState = (dcb: DateCarBooking[]) => store.dispatch(setBookings(dcb));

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
    const existingDate = format(new Date(), 'yyyy-MM-dd'); pushBookingsState([buildExistingSingle(existingDate)]);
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
      const transaction = { set: vi.fn() } as unknown as Transaction;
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
      transaction.set(doc(db, 'date-car-bookings', existing.id), existing);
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

