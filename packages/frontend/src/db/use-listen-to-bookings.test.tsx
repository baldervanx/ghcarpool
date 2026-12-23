import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { Provider } from 'react-redux';
import { format } from 'date-fns';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bookingsApi, type BookingsResponse } from '@/api/bookings';
import { bookingCacheRead, bookingCacheWrite } from '@/lib/booking-cache';
import store, { setAuthState, setBookings, type DateCarBooking } from '@/store';
import { useBookingMonthLoader } from './use-booking-month-loader';
import { useListenToBookings } from './use-listen-to-bookings';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: ((error: Event) => void) | null = null;
  listeners = new Map<string, (event: MessageEvent) => void>();
  close = vi.fn();

  constructor() { FakeEventSource.instances.push(this); }
  addEventListener(type: string, handler: (event: MessageEvent) => void) {
    this.listeners.set(type, handler);
  }
  open() { this.onopen?.(); }
  emit(type: string, data: unknown, lastEventId = '') {
    this.listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(data), lastEventId }));
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function booking(id: string, date: string): DateCarBooking {
  return { id, date, car: { id: 'car' }, bookings: [] };
}

function response(bookings: DateCarBooking[]): BookingsResponse {
  return { startDate: '2000-01-01', endDate: '2099-12-31', since: null, bookings };
}

const wrapper = ({ children }: { children: React.ReactNode }) => <Provider store={store}>{children}</Provider>;

beforeEach(() => {
  localStorage.clear();
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  store.dispatch(setBookings([]));
  store.dispatch(setAuthState({
    user: { uid: 'user', user_id: 'user', email: 'user@example.test', isAdmin: false },
    isMember: true, loading: false,
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('booking stream reconciliation', () => {
  it('logs a trace and receipt time only when timing diagnostics are enabled', async () => {
    window.history.replaceState({}, '', '/?debugBookingSync=1');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(bookingsApi, 'list').mockResolvedValue(response([]));
    const { unmount } = renderHook(() => useListenToBookings(), { wrapper });
    const date = format(new Date(), 'yyyy-MM-dd');
    await act(async () => { FakeEventSource.instances[0].open(); });
    act(() => FakeEventSource.instances[0].emit('update', booking('one', date), 'fbsync-123'));
    expect(debug).toHaveBeenCalledWith('[booking-sync] event received', expect.objectContaining({
      traceId: 'fbsync-123', type: 'update', receivedAt: expect.any(String), processingMs: expect.any(Number),
    }));
    unmount();
    window.history.replaceState({}, '', '/');
    debug.mockClear();
    const second = renderHook(() => useListenToBookings(), { wrapper });
    act(() => FakeEventSource.instances[1].emit('update', booking('two', date), 'fbsync-456'));
    expect(debug).not.toHaveBeenCalled();
    second.unmount();
  });

  it('replaces stale cache and replays events received while fetching', async () => {
    const date = format(new Date(), 'yyyy-MM-dd');
    const month = date.slice(0, 7);
    bookingCacheWrite(month, [booking('deleted', date), booking('changed', date)], '2030-01-01T00:00:00Z');
    const initial = deferred<BookingsResponse>();
    const connected = deferred<BookingsResponse>();
    vi.spyOn(bookingsApi, 'list').mockReturnValueOnce(initial.promise).mockReturnValueOnce(connected.promise);
    const { unmount } = renderHook(() => useListenToBookings(), { wrapper });
    expect(store.getState().booking.syncReady).toBe(false);
    const stream = FakeEventSource.instances[0];
    const updated = { ...booking('changed', date), updatedAt: '2031-02-01T00:00:00Z' };
    act(() => {
      stream.open();
      stream.emit('remove', { id: 'deleted', date });
      stream.emit('update', updated);
    });
    await act(async () => {
      connected.resolve(response([booking('deleted', date), booking('changed', date)]));
      await connected.promise;
    });
    await act(async () => { initial.resolve(response([booking('deleted', date)])); await initial.promise; });
    expect(store.getState().booking.syncReady).toBe(true);
    expect(store.getState().booking.bookings.filter(item => item.date === date)).toEqual([updated]);
    expect(bookingCacheRead(month)?.bookings).toEqual([updated]);
    unmount();
  });

  it('refreshes loaded months after reconnecting and cancels reconnect on unmount', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const date = format(new Date(), 'yyyy-MM-dd');
    vi.spyOn(bookingsApi, 'list').mockResolvedValueOnce(response([booking('before', date)]))
      .mockResolvedValueOnce(response([booking('before', date)]))
      .mockResolvedValueOnce(response([booking('after', date)]));
    const { unmount } = renderHook(() => useListenToBookings(), { wrapper });
    await act(async () => { FakeEventSource.instances[0].open(); });
    expect(store.getState().booking.bookings.filter(item => item.date === date)).toEqual([booking('before', date)]);
    act(() => {
      FakeEventSource.instances[0].onerror?.(new Event('error'));
      expect(store.getState().booking.syncReady).toBe(false);
      vi.advanceTimersByTime(5000);
    });
    await act(async () => { FakeEventSource.instances[1].open(); });
    expect(store.getState().booking.syncReady).toBe(true);
    expect(store.getState().booking.bookings.filter(item => item.date === date)).toEqual([booking('after', date)]);
    act(() => FakeEventSource.instances[1].onerror?.(new Event('error')));
    unmount();
    act(() => vi.advanceTimersByTime(5000));
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('replaces even a locked historical month with the complete server response', async () => {
    const month = '2001-01';
    const date = `${month}-15`;
    const stale = booking('historical-deletion', date);
    bookingCacheWrite(month, [stale], '2030-01-01T00:00:00Z');
    vi.spyOn(bookingsApi, 'list').mockResolvedValue(response([]));
    const { result, unmount } = renderHook(() => useBookingMonthLoader(), { wrapper });
    await act(async () => { await result.current.loadMonth(month); });
    expect(bookingsApi.list).toHaveBeenCalledWith('2001-01-01', '2001-01-31');
    expect(store.getState().booking.bookings.some(item => item.id === stale.id)).toBe(false);
    expect(bookingCacheRead(month)?.bookings).toEqual([]);
    unmount();
  });

  it('reconciles an unvisited month seen in the stream after reconnecting', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(bookingsApi, 'list').mockResolvedValue(response([]));
    const { unmount } = renderHook(() => useListenToBookings(), { wrapper });
    const stale = booking('streamed-history', '1993-07-15');
    await act(async () => { FakeEventSource.instances[0].open(); });
    act(() => FakeEventSource.instances[0].emit('add', stale));
    expect(store.getState().booking.bookings.some(item => item.id === stale.id)).toBe(true);

    act(() => {
      FakeEventSource.instances[0].onerror?.(new Event('error'));
      vi.advanceTimersByTime(5000);
    });
    await act(async () => { FakeEventSource.instances[1].open(); });
    expect(bookingsApi.list).toHaveBeenCalledWith('1993-07-01', '1993-07-31');
    expect(store.getState().booking.bookings.some(item => item.id === stale.id)).toBe(false);
    unmount();
  });

  it('keeps stream updates that arrive during an on-demand month load', async () => {
    const month = '1992-06';
    const date = `${month}-15`;
    const resultForMonth = deferred<BookingsResponse>();
    vi.spyOn(bookingsApi, 'list').mockImplementation((start) =>
      start === `${month}-01` ? resultForMonth.promise : Promise.resolve(response([])));
    const { result, unmount } = renderHook(() => {
      useListenToBookings();
      return useBookingMonthLoader();
    }, { wrapper });
    await act(async () => { FakeEventSource.instances[0].open(); });

    let loading!: Promise<void>;
    act(() => { loading = result.current.loadMonth(month); });
    const latest = { ...booking('in-flight', date), updatedAt: '2031-02-01T00:00:00Z' };
    act(() => FakeEventSource.instances[0].emit('update', latest));
    await act(async () => {
      resultForMonth.resolve(response([booking('in-flight', date)]));
      await loading;
    });
    expect(store.getState().booking.bookings.filter(item => item.date === date)).toEqual([latest]);
    expect(bookingCacheRead(month)?.bookings).toEqual([latest]);
    unmount();
  });
});
