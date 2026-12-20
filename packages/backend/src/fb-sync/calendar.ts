import { DEFAULT_TIMEZONE, localClock } from '../domain/time';

export function syncCalendar(timezone: string | null | undefined, now = new Date()) {
  const zone = timezone || DEFAULT_TIMEZONE;
  const today = localClock(now, zone).date;
  const [year, month, day] = today.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year - 1, month, 0)).getUTCDate();
  const cutoff = `${year - 1}-${String(month).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
  return { today, cutoff, timezone: zone };
}
