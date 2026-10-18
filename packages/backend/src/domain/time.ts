import { isCalendarDate } from '../lib/recurrence';

export const DEFAULT_TIMEZONE = 'Europe/Stockholm';

export function localClock(now = new Date(), timezone = DEFAULT_TIMEZONE): { date: string; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(value => value.type === type)!.value;
  return {
    date: `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`,
    minute: Number(part('hour')) * 60 + Number(part('minute')),
  };
}

export function addCalendarDays(date: string, days: number): string {
  if (!isCalendarDate(date) || !Number.isSafeInteger(days)) throw new Error('Invalid calendar date');
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function localTimeInstants(date: string, minute: number, timezone = DEFAULT_TIMEZONE): Date[] {
  if (!isCalendarDate(date) || !Number.isInteger(minute) || minute < 0 || minute > 1440) return [];
  if (minute === 1440) return localTimeInstants(addCalendarDays(date, 1), 0, timezone);
  const nominal = new Date(`${date}T00:00:00Z`).getTime() + minute * 60_000;
  const offsets = new Set<number>();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const instant = new Date(nominal + hours * 3_600_000);
    const clock = localClock(instant, timezone);
    const [year, month, day] = clock.date.split('-').map(Number);
    const local = new Date(0);
    local.setUTCFullYear(year, month - 1, day);
    local.setUTCHours(0, clock.minute, 0, 0);
    offsets.add(local.getTime() - instant.getTime());
  }
  return [...offsets].map(offset => new Date(nominal - offset))
    .filter(instant => {
      const clock = localClock(instant, timezone);
      return clock.date === date && clock.minute === minute;
    })
    .sort((a, b) => a.getTime() - b.getTime());
}
