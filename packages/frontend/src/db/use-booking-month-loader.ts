/**
 * use-booking-month-loader.ts
 *
 * Hook som lazy-laddar en månad on-demand när användaren navigerar bakåt.
 *
 * Flöde:
 *   1. Är månaden redan laddad i Redux (loadedMonths)? → inget nätverksanrop.
 *   2. Visa eventuell cache direkt.
 *   3. Hämta hela månaden från backend så även raderingar upptäcks.
 *
 * Returnerar { loadMonth } som booking-overview.tsx anropar vid sidnavigering.
 */

import { useCallback } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { format, startOfMonth, endOfMonth, parseISO } from 'date-fns';
import type { AppDispatch, AppStore } from '@/store';
import {
  addMultipleBookings,
  markMonthsLoaded,
  replaceBookingsForMonth,
  setLoadingMonth,
  syncCatalogVersions,
} from '@/store';
import { bookingsApi } from '@/api/bookings';
import {
  bookingCacheRead,
  bookingCacheWrite,
} from '@/lib/booking-cache';
import { beginBookingSnapshot, cancelBookingSnapshot, finishBookingSnapshot } from './booking-snapshot';

export function useBookingMonthLoader() {
  const dispatch = useDispatch<AppDispatch>();
  const loadedMonths = useSelector((state: AppStore) => state.booking.loadedMonths);
  const loadingMonths = useSelector((state: AppStore) => state.booking.loadingMonths);

  /**
   * Ladda en månad om den inte redan finns i Redux.
   * @param monthKey  "yyyy-MM" — t.ex. "2026-04"
   */
  const loadMonth = useCallback(
    async (monthKey: string) => {
      // Redan laddad eller håller på att laddas
      if (loadedMonths.includes(monthKey) || loadingMonths.includes(monthKey)) {
        return;
      }

      dispatch(setLoadingMonth({ month: monthKey, loading: true }));

      const cached = bookingCacheRead(monthKey);
      if (cached) {
        dispatch(addMultipleBookings(cached.bookings));
      }

      const snapshot = beginBookingSnapshot([monthKey]);
      try {
        const start = format(startOfMonth(parseISO(monthKey + '-01')), 'yyyy-MM-dd');
        const end = format(endOfMonth(parseISO(monthKey + '-01')), 'yyyy-MM-dd');
        const res = await bookingsApi.list(start, end);
        dispatch(syncCatalogVersions(res.catalogVersions));
        for (const result of finishBookingSnapshot(snapshot, res.bookings)) {
          dispatch(replaceBookingsForMonth(result));
          bookingCacheWrite(result.month, result.bookings, new Date().toISOString());
          dispatch(markMonthsLoaded([result.month]));
        }
      } catch (err) {
        cancelBookingSnapshot(snapshot);
        console.error(`[booking-month-loader] fetch för ${monthKey} misslyckades:`, err);
      } finally {
        dispatch(setLoadingMonth({ month: monthKey, loading: false }));
      }
    },
    [dispatch, loadedMonths, loadingMonths],
  );

  return { loadMonth };
}
