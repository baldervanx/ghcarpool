import type { DateCarBooking } from '@/store';

export type BookingEvent =
  | { type: 'add' | 'update'; data: DateCarBooking }
  | { type: 'remove'; data: { id: string; date: string } };

type Snapshot = {
  versions: Map<string, number>;
  events: BookingEvent[];
};

const versions = new Map<string, number>();
const active = new Set<Snapshot>();

export function beginBookingSnapshot(months: string[]): Snapshot {
  const snapshot: Snapshot = { versions: new Map(), events: [] };
  for (const month of new Set(months)) {
    const version = (versions.get(month) ?? 0) + 1;
    versions.set(month, version);
    snapshot.versions.set(month, version);
  }
  active.add(snapshot);
  return snapshot;
}

export function cancelBookingSnapshot(snapshot: Snapshot): void {
  active.delete(snapshot);
}

export function recordBookingEvent(event: BookingEvent): void {
  for (const snapshot of active) {
    if (snapshot.versions.has(event.data.date.slice(0, 7))) snapshot.events.push(event);
  }
}

export function applyBookingEvent(bookings: DateCarBooking[], event: BookingEvent): DateCarBooking[] {
  const remaining = bookings.filter(booking => booking.id !== event.data.id);
  return event.type === 'remove' ? remaining : [...remaining, event.data];
}

export function finishBookingSnapshot(
  snapshot: Snapshot,
  bookings: DateCarBooking[],
): { month: string; bookings: DateCarBooking[] }[] {
  if (!active.delete(snapshot)) return [];
  return [...snapshot.versions].flatMap(([month, version]) => {
    if (versions.get(month) !== version) return [];
    const initial = bookings.filter(booking => booking.date.startsWith(month));
    const events = snapshot.events.filter(event => event.data.date.startsWith(month));
    return [{ month, bookings: events.reduce(applyBookingEvent, initial) }];
  });
}
