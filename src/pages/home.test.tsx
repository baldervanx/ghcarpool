import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import store, { setAuthState, setBookings, setCarState } from '@/store';
import { clearBookingDiagnostics } from '@/lib/booking-diagnostics';
import { HomePage } from './home';

vi.mock('firebase/auth', () => ({ getAuth: () => ({}), signOut: vi.fn() }));
vi.mock('@/components/theme-context', () => ({
  useTheme: () => ({ darkMode: false, toggleDarkMode: vi.fn() }),
}));
vi.mock('@/components/help-dialog', () => ({ default: () => null }));
vi.mock('@/components/ui/car-pool-csv-export', () => ({ default: () => null }));
vi.mock('@/components/app-update-notice', () => ({ AppUpdateNotice: () => null }));

afterEach(() => {
  cleanup();
  clearBookingDiagnostics();
  vi.unstubAllEnvs();
});

describe('home booking diagnostics', () => {
  it.each([
    { isAdmin: true, diagnostics: true, visible: true },
    { isAdmin: false, diagnostics: true, visible: false },
    { isAdmin: true, diagnostics: false, visible: false },
  ])('shows the panel only when enabled for an admin: $isAdmin, $diagnostics', ({ isAdmin, diagnostics, visible }) => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', String(diagnostics));
    store.dispatch(setAuthState({
      user: { uid: 'uid-1', email: 'u1@example.com', user_id: 'u1', isAdmin },
      isMember: true,
      loading: false,
    }));
    store.dispatch(setCarState({ cars: [], selectedCar: null }));
    store.dispatch(setBookings([]));
    render(<Provider store={store}><MemoryRouter><HomePage /></MemoryRouter></Provider>);

    expect(Boolean(screen.queryByRole('button', { name: 'Bokningsdiagnostik' }))).toBe(visible);
  });
});
