import { addDays, format, parseISO } from 'date-fns';
import type { Booking, DateCarBooking } from '@/store';

export interface BookingForLogging extends Booking {
  date: string;
  parent_id: string;
  car: { id: string };
}

export interface BookingRecurrence {
  isMultiDay: boolean;
  recurringEndDate: string;
}

function endTimeKey(booking: BookingForLogging): string {
  const date = booking.endTime === 1440
    ? format(addDays(parseISO(booking.date), 1), 'yyyy-MM-dd')
    : booking.date;
  const minute = booking.endTime === 1440 ? 0 : booking.endTime;
  return `${date}:${minute.toString().padStart(4, '0')}`;
}

export function selectBookingToLog(
  bookings: DateCarBooking[],
  carId: string,
  recurrences: Record<string, BookingRecurrence>,
  now: Date,
): BookingForLogging | null {
  const today = format(now, 'yyyy-MM-dd');
  const earliest = format(addDays(now, -14), 'yyyy-MM-dd');
  const carBookings = bookings.filter(day => day.car.id === carId);
  const loggedSeries = new Set(carBookings.flatMap(day =>
    day.bookings.filter(booking => booking.logged && booking.recurrenceId)
      .map(booking => booking.recurrenceId),
  ));
  const ordered = carBookings
    .filter(day => day.date >= earliest && day.date <= today)
    .flatMap(day => day.bookings.flatMap(booking => {
      const recurrence = booking.recurrenceId ? recurrences[booking.recurrenceId] : null;
      if (booking.recurrenceId && !recurrence) {
        throw new Error('Bokningsserien kunde inte läsas.');
      }
      if (recurrence?.isMultiDay && day.date !== recurrence.recurringEndDate) return [];
      if (!Number.isInteger(booking.endTime) || booking.endTime < 0 || booking.endTime > 1440) {
        throw new Error('Bokningens sluttid är ogiltig.');
      }
      return [{
        ...booking,
        logged: booking.logged || (recurrence?.isMultiDay && loggedSeries.has(booking.recurrenceId) ? 'series-logged' : undefined),
        date: day.date,
        parent_id: day.id,
        car: { id: carId },
      }];
    }))
    .sort((a, b) => endTimeKey(a).localeCompare(endTimeKey(b)));

  const logged = ordered.filter(booking => booking.logged);
  const latestLogged = logged[logged.length - 1];
  return ordered.find(booking => !booking.logged && (!latestLogged ||
    endTimeKey(booking) > endTimeKey(latestLogged))) || null;
}
