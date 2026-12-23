import { addDays, format } from 'date-fns';
import type { Booking, Car, DateCarBooking } from '@/store';

export interface LogBooking extends Booking {
  car: Car;
  date: string;
  parent_id: string;
}

export function getLogBookings(bookings: DateCarBooking[], cars: Car[]): LogBooking[] {
  const entries = bookings.flatMap(container => {
    const car = cars.find(candidate => candidate.id === container.car.id);
    if (!car || car.hasLog === false) return [];
    return container.bookings.map(booking => ({
      ...booking, parent_id: container.id, car, date: container.date,
    }));
  }).sort((a, b) => a.date.localeCompare(b.date) || a.endTime - b.endTime || a.startTime - b.startTime);

  return entries.filter(booking => {
    if (booking.recurrence) {
      if (booking.recurrence.isMultiDay === null) return false;
      return !booking.recurrence.isMultiDay || booking.date === booking.recurrence.recurringEndDate;
    }
    if (!booking.recurrenceId || booking.endTime !== 1440) return true;
    // A midnight boundary alone also occurs in ordinary recurring bookings.
    return !entries.some(next =>
      next.car.id === booking.car.id && next.recurrenceId === booking.recurrenceId &&
      next.date === format(addDays(new Date(`${booking.date}T00:00:00`), 1), 'yyyy-MM-dd') &&
      next.startTime === 0,
    );
  });
}

export function hasBookingEnded(booking: LogBooking, now: Date): boolean {
  const end = new Date(`${booking.date}T00:00:00`);
  end.setMinutes(booking.endTime);
  return end.getTime() <= now.getTime();
}

export function getRecentLogBookings(bookings: LogBooking[], now: Date): LogBooking[] {
  const today = format(now, 'yyyy-MM-dd');
  const oldest = format(addDays(now, -14), 'yyyy-MM-dd');
  return bookings.filter(booking => booking.date >= oldest && booking.date <= today);
}

function endTimeKey(booking: LogBooking): string {
  const date = booking.endTime === 1440
    ? format(addDays(new Date(`${booking.date}T00:00:00`), 1), 'yyyy-MM-dd')
    : booking.date;
  return `${date}:${String(booking.endTime === 1440 ? 0 : booking.endTime).padStart(4, '0')}`;
}

export function selectBookingToLog(
  bookings: DateCarBooking[], car: Car, now: Date,
): { booking: LogBooking | null; error?: string } {
  const today = format(now, 'yyyy-MM-dd');
  const oldest = format(addDays(now, -14), 'yyyy-MM-dd');
  const carDays = bookings.filter(day => day.car.id === car.id);
  const loggedSeries = new Set(carDays.flatMap(day =>
    day.bookings.filter(booking => booking.logged && booking.recurrenceId)
      .map(booking => booking.recurrenceId),
  ));
  const entries: LogBooking[] = [];

  for (const day of carDays.filter(day => day.date >= oldest && day.date <= today)) {
    for (const booking of day.bookings) {
      if (booking.recurrenceId && (!booking.recurrence || typeof booking.recurrence.isMultiDay !== 'boolean')) {
        return { booking: null, error: 'Bokningsseriens typ eller metadata saknas. Kontrollera bokningen innan du loggar.' };
      }
      if (booking.recurrence?.isMultiDay) {
        const end = booking.recurrence.recurringEndDate;
        const endDate = new Date(`${end}T00:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(end) || Number.isNaN(endDate.getTime()) || endDate.toISOString().slice(0, 10) !== end ||
          (end >= oldest && end <= today && !carDays.some(candidate =>
            candidate.date === end && candidate.bookings.some(item => item.recurrenceId === booking.recurrenceId)))) {
          return { booking: null, error: 'Flerdagarsbokningens slutdag eller metadata saknas. Kontrollera bokningen innan du loggar.' };
        }
      }
      if (booking.recurrence?.isMultiDay && day.date !== booking.recurrence.recurringEndDate) continue;
      if (!Number.isInteger(booking.endTime) || booking.endTime < 0 || booking.endTime > 1440) {
        return { booking: null, error: 'En bokning har en ogiltig sluttid. Kontrollera bokningen innan du loggar.' };
      }
      entries.push({
        ...booking, parent_id: day.id, car, date: day.date,
        logged: booking.logged || (booking.recurrence?.isMultiDay && loggedSeries.has(booking.recurrenceId)
          ? 'series-logged' : undefined),
      });
    }
  }

  entries.sort((a, b) => endTimeKey(a).localeCompare(endTimeKey(b)) || a.id.localeCompare(b.id));
  const latestLogged = entries.filter(booking => booking.logged).at(-1);
  const minute = now.getHours() * 60 + now.getMinutes();
  return {
    booking: entries.find(booking =>
      !booking.logged &&
      (!latestLogged || endTimeKey(booking) > endTimeKey(latestLogged)) &&
      (booking.date < today || booking.startTime <= minute),
    ) ?? null,
  };
}

export function getPrecedingUnloggedBooking(
  bookings: LogBooking[], booking: Pick<LogBooking, 'id' | 'date' | 'startTime'> & { car: { id: string } }, now: Date,
  currentUserId?: string,
): LogBooking | undefined {
  const previous = bookings.filter(candidate =>
    candidate.id !== booking.id && candidate.car.id === booking.car.id &&
    (candidate.date < booking.date || candidate.date === booking.date && candidate.endTime <= booking.startTime) &&
    hasBookingEnded(candidate, now),
  ).sort((a, b) => b.date.localeCompare(a.date) || b.endTime - a.endTime || b.startTime - a.startTime)[0];
  return previous && !previous.logged && !previous.users.some(member => member.id === currentUserId)
    ? previous
    : undefined;
}
