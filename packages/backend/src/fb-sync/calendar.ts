import { addCalendarDays, DEFAULT_TIMEZONE, localClock, localTimeInstants } from '../domain/time';

export type SyncScope = 'initial' | 'recent';

export function syncCalendar(timezone: string | null | undefined, now = new Date()) {
  const zone = timezone || DEFAULT_TIMEZONE;
  const today = localClock(now, zone).date;
  const [year, month, day] = today.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year - 1, month, 0)).getUTCDate();
  const cutoff = `${year - 1}-${String(month).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
  return { today, cutoff, timezone: zone };
}

export function startOfLocalDate(date: string, timezone: string): Date {
  for (let minute = 0; minute < 1440; minute++) {
    const instant = localTimeInstants(date, minute, timezone)[0];
    if (instant) return instant;
  }

  throw new Error(`No local time exists for ${date} in ${timezone}`);
}

export function syncCutoff(timezone: string | null | undefined, scope: SyncScope, now = new Date()): string {
  const { today, cutoff } = syncCalendar(timezone, now);
  return scope === 'recent' ? addCalendarDays(today, -30) : cutoff;
}
