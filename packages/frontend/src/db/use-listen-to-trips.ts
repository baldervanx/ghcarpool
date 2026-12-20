/**
 * SSE-hook för körloggen (Trips).
 *
 * Visar cache direkt och hämtar en fullständig aktuell lista vid start och
 * varje återanslutning. SSE-händelser under hämtningen tillämpas efter svaret.
 */
import { useEffect } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import {
  setTripsLoading,
  setTrips,
  addOrUpdateTrip,
  removeTrip,
} from '@/store';
import type { AppStore } from '@/store';
import { tripsApi, type TripDto } from '@/api/trips';
import {
  tripCacheRead,
  tripCacheWrite,
  mergeTripCache,
} from '@/lib/trip-cache';

const API_BASE = import.meta.env.VITE_API_URL ?? '/api/v1';

type TripEvent =
  | { type: 'add' | 'update'; data: TripDto }
  | { type: 'remove'; data: { id: string } };

function applyEvent(trips: TripDto[], event: TripEvent): TripDto[] {
  return event.type === 'remove'
    ? trips.filter(trip => trip.id !== event.data.id)
    : mergeTripCache(trips, [event.data]);
}

export function useListenToTrips() {
  const dispatch = useDispatch();
  const uid = useSelector((state: AppStore) => state.auth.user?.uid);

  useEffect(() => {
    if (!uid) return;

    let cancelled = false;
    let stream: EventSource | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    let pending: { revision: number; events: TripEvent[] } | undefined;

    const cached = tripCacheRead();
    if (cached) dispatch(setTrips(cached.trips));
    else dispatch(setTripsLoading(true));

    const refresh = async () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = undefined;
      const request = { revision: ++revision, events: [] as TripEvent[] };
      pending = request;
      try {
        const trips = await tripsApi.list();
        if (cancelled || pending?.revision !== request.revision) return;
        const reconciled = request.events.reduce(applyEvent, trips);
        tripCacheWrite(reconciled, new Date().toISOString());
        dispatch(setTrips(reconciled));
      } catch (error) {
        if (cancelled || pending?.revision !== request.revision) return;
        console.error('[trips] fullständig avstämning misslyckades:', error);
        refreshTimer = setTimeout(() => { void refresh(); }, 5000);
      } finally {
        if (!cancelled && pending?.revision === request.revision) {
          pending = undefined;
          dispatch(setTripsLoading(false));
        }
      }
    };

    const openStream = () => {
      if (cancelled) return;
      const url = `${API_BASE}/trips/stream`;
      const es = new EventSource(url, { withCredentials: true });
      stream = es;
      es.onopen = () => { void refresh(); };

      const handle = (type: 'add' | 'update' | 'remove') => (e: MessageEvent) => {
        if (cancelled || stream !== es) return;
        const event: TripEvent = type === 'remove'
          ? { type, data: JSON.parse(e.data) as { id: string } }
          : { type, data: JSON.parse(e.data) as TripDto };
        pending?.events.push(event);
        if (event.type === 'remove') {
          dispatch(removeTrip(event.data));
        } else {
          dispatch(addOrUpdateTrip(event.data));
        }
        const existing = tripCacheRead();
        if (existing) tripCacheWrite(applyEvent(existing.trips, event), new Date().toISOString());
      };

      es.addEventListener('add',    handle('add'));
      es.addEventListener('update', handle('update'));
      es.addEventListener('remove', handle('remove'));

      es.onerror = (err) => {
        if (cancelled || stream !== es) return;
        console.error('[trips] SSE error', err);
        es.close();
        stream = undefined;
        pending = undefined;
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = undefined;
        dispatch(setTripsLoading(false));
        reconnectTimer = setTimeout(openStream, 5000);
      };
    };

    void refresh();
    openStream();

    return () => {
      cancelled = true;
      stream?.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [uid, dispatch]);
}
