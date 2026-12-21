import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearBookingDiagnostics, getBookingDiagnostics } from '@/lib/booking-diagnostics';
import { useListenToBookings } from './use-listen-to-bookings';

const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), onSnapshot: vi.fn() }));

vi.mock('react-redux', () => ({
  useDispatch: () => mocks.dispatch,
  useSelector: (selector: (state: object) => unknown) => selector({ auth: { user: { uid: 'user' } } }),
}));

vi.mock('firebase/firestore', () => ({
  collection: vi.fn(() => ({})),
  query: vi.fn(() => ({})),
  orderBy: vi.fn(() => ({})),
  where: vi.fn(() => ({})),
  onSnapshot: mocks.onSnapshot,
}));

vi.mock('@/db/firebase', () => ({ db: {} }));
vi.mock('../store', () => ({
  setBookingsLoading: (payload: unknown) => ({ type: 'loading', payload }),
  setBookingsRange: (payload: unknown) => ({ type: 'range', payload }),
  addOrUpdateBooking: (payload: unknown) => ({ type: 'updated', payload }),
  removeBooking: (payload: unknown) => ({ type: 'removed', payload }),
  addMultipleBookings: (payload: unknown) => ({ type: 'added', payload }),
}));

beforeEach(() => {
  vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
  mocks.onSnapshot.mockReturnValue(vi.fn());
});

afterEach(() => {
  cleanup();
  clearBookingDiagnostics();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('booking listener diagnostics', () => {
  it('records snapshot and state-update phases without booking contents', () => {
    renderHook(() => useListenToBookings());
    const onSnapshot = mocks.onSnapshot.mock.calls[0][1];
    act(() => onSnapshot({
      size: 1,
      metadata: { fromCache: true, hasPendingWrites: false },
      docChanges: () => [{
        type: 'added',
        doc: {
          id: 'private-document-id',
          data: () => ({ date: '2026-12-21', car: { id: 'car' }, bookings: [] }),
        },
      }],
    }));

    const log = getBookingDiagnostics().map(entry => entry.text).join('\n');
    expect(log).toContain('snapshot mottagen (dokument=1, cache=true, väntande skrivningar=false)');
    expect(log).toContain('tillstånd uppdaterat (tillagda=1, ändrade=0, borttagna=0)');
    expect(log).not.toContain('private-document-id');
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'added' }));
  });

  it('records listener failures without exposing the error message', () => {
    renderHook(() => useListenToBookings());
    const onError = mocks.onSnapshot.mock.calls[0][2];
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    act(() => onError({ code: 'unavailable', message: 'private details' }));

    const log = getBookingDiagnostics().map(entry => entry.text).join('\n');
    expect(log).toContain('Bokningslyssnare: fel (felkod=unavailable)');
    expect(log).not.toContain('private details');
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
