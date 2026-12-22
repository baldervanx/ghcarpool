import { describe, expect, it } from 'vitest';
import type { Booking, DateCarBooking } from '@/store';
import { selectBookingToLog, type BookingRecurrence } from './select-booking-to-log';

const now = new Date(2026, 11, 22, 12);
const booking = (id: string, endTime: number, extra: Partial<Booking> = {}): Booking => ({
  id, startTime: endTime - 60, endTime, distance: 5, destination: '',
  users: [{ id: 'user' }], byUser: { id: 'user' }, ...extra,
});
const day = (date: string, bookings: Booking[], car = 'car'): DateCarBooking => ({
  id: `${car}-${date}`, date, car: { id: car }, bookings,
});
const select = (days: DateCarBooking[], recurrences: Record<string, BookingRecurrence> = {}) =>
  selectBookingToLog(days, 'car', recurrences, now);

describe('selectBookingToLog', () => {
  it('chooses the earliest unlogged booking after the latest logged booking', () => {
    const days = [
      day('2026-12-20', [booking('stale', 540)]),
      day('2026-12-21', [booking('later', 720), booking('logged', 600, { logged: 'trip' }), booking('first', 660)]),
      day('2026-12-22', [booking('today', 480)]),
      day('2026-12-22', [booking('other-car', 450)], 'other'),
    ];
    expect(select(days)?.id).toBe('first');
    expect(select([days[0], day('2026-12-21', [booking('logged', 600, { logged: 'trip' })])])).toBeNull();
  });

  it('falls back to the earliest unlogged booking within the inclusive date window', () => {
    expect(select([
      day('2026-12-07', [booking('too-old', 480)]),
      day('2026-12-22', [booking('today', 720)]),
      day('2026-12-08', [booking('earliest', 900)]),
      day('2026-12-23', [booking('future', 480)]),
    ])?.id).toBe('earliest');
  });

  it('treats a multi-day series as one booking ending on its last day', () => {
    const recurrences = { multi: { isMultiDay: true, recurringEndDate: '2026-12-21' } };
    const days = [
      day('2026-12-19', [booking('first-day', 1440, { recurrenceId: 'multi', logged: 'trip' })]),
      day('2026-12-20', [booking('middle-day', 1440, { recurrenceId: 'multi' }), booking('old', 600)]),
      day('2026-12-21', [booking('last-day', 600, { recurrenceId: 'multi' }), booking('next', 720)]),
    ];
    expect(select(days, recurrences)?.id).toBe('next');
    expect(select(days.map(d => ({ ...d, bookings: d.bookings.map(b => ({ ...b, logged: undefined })) })), recurrences)?.id).toBe('old');
  });

  it('includes a recurring single-day booking ending at 24:00', () => {
    const recurrences = { weekly: { isMultiDay: false, recurringEndDate: '2026-12-30' } };
    expect(select([day('2026-12-21', [booking('weekly-booking', 1440, { recurrenceId: 'weekly' })])], recurrences)?.id)
      .toBe('weekly-booking');
  });

  it('treats 24:00 and 00:00 on the next day as the same instant', () => {
    expect(select([
      day('2026-12-20', [booking('logged', 1440, { logged: 'trip' })]),
      day('2026-12-21', [booking('same-time', 0), booking('later', 60)]),
    ])?.id).toBe('later');
  });

  it('refuses to guess when series metadata is missing', () => {
    expect(() => select([day('2026-12-20', [booking('unknown', 1440, { recurrenceId: 'unknown' })])]))
      .toThrow('Bokningsserien');
  });
});
