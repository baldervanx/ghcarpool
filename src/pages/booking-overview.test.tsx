import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { format } from 'date-fns';
import store, { setBookings, setCarState } from '@/store';
import { AccessibilityProvider } from '@/lib/utils';
import { clearBookingDiagnostics, getBookingDiagnostics } from '@/lib/booking-diagnostics';
import BookingOverview from './booking-overview';

afterEach(() => {
  cleanup();
  clearBookingDiagnostics();
  vi.unstubAllEnvs();
});

describe('booking overview diagnostics', () => {
  it('records an overview update when booking state changes', () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
    store.dispatch(setBookings([]));
    store.dispatch(setCarState({
      cars: [{ id: 'car1', name: 'Car 1', range: 100, order: 1, hasLog: false }],
      selectedCar: 'car1',
    }));
    render(
      <Provider store={store}>
        <AccessibilityProvider>
          <MemoryRouter><BookingOverview /></MemoryRouter>
        </AccessibilityProvider>
      </Provider>,
    );

    act(() => {
      store.dispatch(setBookings([{
        id: 'private-document-id',
        date: format(new Date(), 'yyyy-MM-dd'),
        car: { id: 'car1' },
        bookings: [{
          id: 'private-booking-id',
          users: [{ id: 'test-user' }],
          startTime: 480,
          endTime: 540,
          distance: 0,
          destination: '',
          byUser: { id: 'test-user' },
        }],
      }]));
    });

    expect(screen.getByText(/test-user 8-9/)).toBeTruthy();
    const log = getBookingDiagnostics().map(entry => entry.text).join('\n');
    expect(log).toContain('Bokningsöversikt: React har uppdaterat vyn (laddar=false, bokningsdagar=1)');
    expect(log).not.toContain('private-booking-id');
  });
});
