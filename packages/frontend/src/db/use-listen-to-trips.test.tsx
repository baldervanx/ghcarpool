import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tripsApi, type TripDto } from '@/api/trips';
import { tripCacheRead, tripCacheWrite } from '@/lib/trip-cache';
import store, { setAuthState, setTrips } from '@/store';
import { useListenToTrips } from './use-listen-to-trips';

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
  emit(type: string, data: unknown) {
    this.listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function trip(id: string, odo = 100): TripDto {
  return {
    id, odo, distance: 10, cost: 5, car: { id: 'car' }, byUser: { id: 'user' },
    users: [{ id: 'user' }], timestamp: '01-01 10:00', timestampISO: '2031-01-01T10:00:00Z',
  };
}

const wrapper = ({ children }: { children: React.ReactNode }) => <Provider store={store}>{children}</Provider>;

beforeEach(() => {
  localStorage.clear();
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  store.dispatch(setTrips([]));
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

describe('trip stream reconciliation', () => {
  it('replaces stale cache after connecting and ignores an older response', async () => {
    tripCacheWrite([trip('deleted'), trip('changed', 10)], '2030-01-01T00:00:00Z');
    const initial = deferred<TripDto[]>();
    const connected = deferred<TripDto[]>();
    vi.spyOn(tripsApi, 'list').mockReturnValueOnce(initial.promise).mockReturnValueOnce(connected.promise);
    const { unmount } = renderHook(() => useListenToTrips(), { wrapper });
    expect(store.getState().trip.trips.map(item => item.id)).toEqual(['deleted', 'changed']);

    act(() => FakeEventSource.instances[0].open());
    await act(async () => { connected.resolve([trip('changed', 20)]); await connected.promise; });
    await act(async () => { initial.resolve([trip('deleted')]); await initial.promise; });
    expect(store.getState().trip.trips).toEqual([trip('changed', 20)]);
    expect(tripCacheRead()?.trips).toEqual([trip('changed', 20)]);
    expect(tripsApi.list).toHaveBeenCalledWith();
    unmount();
  });

  it('replays live updates and deletions received during a full fetch', async () => {
    const initial = deferred<TripDto[]>();
    const connected = deferred<TripDto[]>();
    vi.spyOn(tripsApi, 'list').mockReturnValueOnce(initial.promise).mockReturnValueOnce(connected.promise);
    const { unmount } = renderHook(() => useListenToTrips(), { wrapper });
    const stream = FakeEventSource.instances[0];
    act(() => {
      stream.open();
      stream.emit('remove', { id: 'deleted' });
      stream.emit('update', trip('changed', 30));
    });
    await act(async () => {
      connected.resolve([trip('deleted'), trip('changed', 10)]);
      await connected.promise;
    });
    expect(store.getState().trip.trips).toEqual([trip('changed', 30)]);
    expect(tripCacheRead()?.trips).toEqual([trip('changed', 30)]);
    unmount();
  });

  it('refreshes after reconnecting and cancels the reconnect timer on unmount', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(tripsApi, 'list').mockResolvedValueOnce([trip('before')])
      .mockResolvedValueOnce([trip('before')]).mockResolvedValueOnce([trip('after')]);
    const { unmount } = renderHook(() => useListenToTrips(), { wrapper });
    await act(async () => { FakeEventSource.instances[0].open(); });
    expect(store.getState().trip.trips).toEqual([trip('before')]);

    act(() => {
      FakeEventSource.instances[0].onerror?.(new Event('error'));
      vi.advanceTimersByTime(5000);
    });
    await act(async () => { FakeEventSource.instances[1].open(); });
    expect(store.getState().trip.trips).toEqual([trip('after')]);
    act(() => FakeEventSource.instances[1].onerror?.(new Event('error')));
    unmount();
    act(() => vi.advanceTimersByTime(5000));
    expect(FakeEventSource.instances).toHaveLength(2);
  });
});
