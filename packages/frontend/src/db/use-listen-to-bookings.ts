/**
 * Visar cachade bokningar direkt och stämmer av alla laddade månader mot
 * backend vid start och återanslutning.
 */
import { useEffect } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import {
  format, startOfMonth, endOfMonth, addDays, addMonths, isBefore, parseISO,
} from 'date-fns';
import {
  setBookingsLoading, setBookingSyncReady, setBookingsRange, addOrUpdateBooking, removeBooking,
  replaceBookingsForMonth, setBookings, markMonthsLoaded, syncCatalogVersions,
} from '@/store';
import type { AppDispatch, AppStore, DateCarBooking } from '@/store';
import { bookingsApi } from '@/api/bookings';
import { bookingCacheRead, bookingCacheWrite, bookingCacheMonthKey } from '@/lib/booking-cache';
import {
  applyBookingEvent, beginBookingSnapshot, cancelBookingSnapshot, finishBookingSnapshot,
  recordBookingEvent, type BookingEvent,
} from './booking-snapshot';

const API_BASE = import.meta.env.VITE_API_URL ?? '/api/v1';

function defaultDateRange() {
  const now = new Date();
  return {
    startDate: format(startOfMonth(addDays(now, -14)), 'yyyy-MM-dd'),
    endDate: format(endOfMonth(addMonths(now, 3)), 'yyyy-MM-dd'),
  };
}

function monthKeysInRange(startDate: string, endDate: string): string[] {
  const keys: string[] = [];
  let cursor = startOfMonth(parseISO(startDate));
  const end = startOfMonth(parseISO(endDate));
  while (!isBefore(end, cursor)) {
    keys.push(format(cursor, 'yyyy-MM'));
    cursor = addMonths(cursor, 1);
  }
  return keys;
}

function contiguousRanges(months: string[]): { start: string; end: string }[] {
  const groups: string[][] = [];
  for (const month of months) {
    const group = groups[groups.length - 1];
    const previous = group?.[group.length - 1];
    const next = previous && format(addMonths(parseISO(`${previous}-01`), 1), 'yyyy-MM');
    if (group && next === month) group.push(month);
    else groups.push([month]);
  }
  return groups.map(group => ({
    start: format(startOfMonth(parseISO(`${group[0]}-01`)), 'yyyy-MM-dd'),
    end: format(endOfMonth(parseISO(`${group[group.length - 1]}-01`)), 'yyyy-MM-dd'),
  }));
}

export function useListenToBookings() {
  const dispatch = useDispatch<AppDispatch>();
  const store = useStore<AppStore>();
  const uid = useSelector((state: AppStore) => state.auth.user?.uid);

  useEffect(() => {
    if (!uid) return;

    let cancelled = false;
    let stream: EventSource | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let streamConnected = false;
    const logSyncTiming = new URLSearchParams(window.location.search).get('debugBookingSync') === '1';
    const pending = new Set<ReturnType<typeof beginBookingSnapshot>>();
    const { startDate, endDate } = defaultDateRange();
    const defaultMonths = monthKeysInRange(startDate, endDate);
    const observedMonths = new Set(store.getState().booking.bookings.map(booking => booking.date.slice(0, 7)));
    dispatch(setBookingsRange({ startDate, endDate }));
    dispatch(setBookingSyncReady(false));

    const cached = defaultMonths.flatMap(month => bookingCacheRead(month)?.bookings ?? []);
    if (cached.length) dispatch(setBookings(cached));
    else dispatch(setBookingsLoading(true));

    const refresh = async () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = undefined;
      const current = ++generation;
      for (const previous of pending) cancelBookingSnapshot(previous);
      pending.clear();
      const months = [...new Set([
        ...defaultMonths, ...store.getState().booking.loadedMonths, ...observedMonths,
      ])].sort();
      const snapshot = beginBookingSnapshot(months);
      pending.add(snapshot);
      try {
        const responses = await Promise.all(contiguousRanges(months)
          .map(({ start, end }) => bookingsApi.list(start, end)));
        if (cancelled || current !== generation) {
          cancelBookingSnapshot(snapshot);
          return;
        }
        dispatch(syncCatalogVersions(responses[responses.length - 1].catalogVersions));
        const results = finishBookingSnapshot(snapshot, responses.flatMap(res => res.bookings));
        for (const result of results) {
          dispatch(replaceBookingsForMonth(result));
          bookingCacheWrite(result.month, result.bookings, new Date().toISOString());
        }
        dispatch(markMonthsLoaded(results.map(result => result.month)));
        if (streamConnected) dispatch(setBookingSyncReady(true));
      } catch (error) {
        cancelBookingSnapshot(snapshot);
        if (cancelled || current !== generation) return;
        console.error('[bookings] fullständig avstämning misslyckades:', error);
        dispatch(setBookingSyncReady(false));
        refreshTimer = setTimeout(() => { void refresh(); }, 5000);
      } finally {
        pending.delete(snapshot);
        if (!cancelled && current === generation) dispatch(setBookingsLoading(false));
      }
    };

    const openStream = () => {
      if (cancelled) return;
      const es = new EventSource(`${API_BASE}/bookings/stream`, { withCredentials: true });
      stream = es;
      es.onopen = () => {
        streamConnected = true;
        dispatch(setBookingSyncReady(false));
        void refresh();
      };

      const handle = (type: 'add' | 'update' | 'remove') => (message: MessageEvent) => {
        if (cancelled || stream !== es) return;
        const receivedAt = logSyncTiming ? new Date().toISOString() : '';
        const started = logSyncTiming ? performance.now() : 0;
        const event: BookingEvent = type === 'remove'
          ? { type, data: JSON.parse(message.data) as { id: string; date: string } }
          : { type, data: JSON.parse(message.data) as DateCarBooking };
        observedMonths.add(bookingCacheMonthKey(event.data.date));
        recordBookingEvent(event);
        if (event.type === 'remove') dispatch(removeBooking(event.data));
        else dispatch(addOrUpdateBooking(event.data));
        const month = bookingCacheMonthKey(event.data.date);
        const existing = bookingCacheRead(month);
        if (existing) bookingCacheWrite(month, applyBookingEvent(existing.bookings, event), new Date().toISOString());
        if (logSyncTiming) console.debug('[booking-sync] event received', {
          traceId: message.lastEventId || null, type, receivedAt, processingMs: performance.now() - started,
        });
      };

      es.addEventListener('add', handle('add'));
      es.addEventListener('update', handle('update'));
      es.addEventListener('remove', handle('remove'));
      es.onerror = error => {
        if (cancelled || stream !== es) return;
        console.error('[bookings] SSE error', error);
        streamConnected = false;
        dispatch(setBookingSyncReady(false));
        es.close();
        stream = undefined;
        generation++;
        for (const snapshot of pending) cancelBookingSnapshot(snapshot);
        pending.clear();
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = undefined;
        dispatch(setBookingsLoading(false));
        reconnectTimer = setTimeout(openStream, 5000);
      };
    };

    void refresh();
    openStream();
    return () => {
      cancelled = true;
      dispatch(setBookingSyncReady(false));
      stream?.close();
      for (const snapshot of pending) cancelBookingSnapshot(snapshot);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [uid, dispatch, store]);
}
