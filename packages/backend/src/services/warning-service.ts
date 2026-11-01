import type { Prisma } from '../generated/prisma/client';
import type { DomainIssue } from '../domain/contracts';
import { tripIssue, type TripIssue } from '../domain/trip';
import { DEFAULT_TIMEZONE, localClock as sharedLocalClock } from '../domain/time';

export function toDomainIssues(issues: TripIssue[]): DomainIssue[] {
  return issues.map(issue => ({
    ...issue,
    parameters: Object.fromEntries(Object.entries(issue.parameters).map(([key, value]) =>
      [key, Array.isArray(value) ? value.join(', ') : value])),
  }));
}

export function distanceWarnings(distance: number, bookedDistance?: number): TripIssue[] {
  if (bookedDistance !== undefined) {
    const tolerance = Math.max(bookedDistance / 5, 2);
    return distance > bookedDistance - tolerance && distance < bookedDistance + tolerance
      ? []
      : [tripIssue('DISTANCE_DEVIATION', 'confirmation',
        'Sträckan avviker från bokningen. Bekräfta sträckan.', { distance, bookedDistance, tolerance }, 'odo')];
  }
  return distance > 500
    ? [tripIssue('LONG_TRIP', 'confirmation',
      'Sträckan är över 500 km. Bekräfta att den stämmer.', { distance }, 'odo')]
    : [];
}

export function localClock(now: Date, timezone = DEFAULT_TIMEZONE) {
  return sharedLocalClock(now, timezone);
}

export async function getTripBookingWarnings(
  tx: Prisma.TransactionClient,
  actorId: string,
  carId: string,
  target?: { id: string; date: string; startTime: number; excludedIds?: string[] },
  now = new Date(),
  timezone?: string,
): Promise<TripIssue[]> {
  const clock = localClock(now, timezone);
  const history = await tx.booking.findMany({
    where: { parent: { carId } },
    include: { parent: true, users: true, recurrence: true },
  });
  const ended = history.filter(booking => (booking.parent.date < clock.date
    || (booking.parent.date === clock.date && booking.endTime <= clock.minute))
    && (!booking.recurrence?.isMultiDay || booking.parent.date === booking.recurrence.recurringEndDate));
  const issues: TripIssue[] = [];
  if (target) {
    const predecessor = ended.filter(booking => booking.id !== target.id && !target.excludedIds?.includes(booking.id)
      && (booking.parent.date < target.date || (booking.parent.date === target.date && booking.endTime <= target.startTime)))
      .sort((a, b) => b.parent.date.localeCompare(a.parent.date) || b.endTime - a.endTime
        || b.startTime - a.startTime || a.id.localeCompare(b.id))[0];
    if (predecessor && !predecessor.logged) {
      const ownBooking = predecessor.users.some(user => user.userId === actorId);
      issues.push(tripIssue('PREDECESSOR_NOT_LOGGED', 'advisory', ownBooking
        ? 'Föregående avslutade bokning (din egen) har inte loggats. Logga den först så att mätarställningarna stämmer.'
        : 'Föregående avslutade bokning har inte loggats. Logga den först så att mätarställningarna stämmer.',
      { bookingId: predecessor.id, participation: ownBooking ? 'own' : 'other' }));
    }
  }
  const missed = ended.filter(booking => !booking.logged && booking.id !== target?.id
    && !target?.excludedIds?.includes(booking.id) && booking.users.some(user => user.userId === actorId))
    .map(booking => booking.id)
    .sort();
  if (missed.length) {
    issues.push(tripIssue('OWN_MISSED_LOGS', 'advisory',
      'Du har avslutade bokningar som inte loggats.', { bookingIds: missed }));
  }
  return issues;
}
