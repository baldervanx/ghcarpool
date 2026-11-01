import type { Prisma } from '../generated/prisma/client';
import type { DomainIssue } from '../domain/contracts';
import { domainIssue } from '../domain/contracts';
import { isCalendarDate } from '../lib/recurrence';
import { localClock, localTimeInstants } from '../domain/time';

export interface MinuteInterval { startTime: number; endTime: number }

export function freeIntervals(
  bookings: MinuteInterval[], startTime: number, endTime: number,
): MinuteInterval[] {
  const occupied = bookings.filter(booking => booking.startTime < endTime && booking.endTime > startTime)
    .sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
  const result: MinuteInterval[] = [];
  let cursor = startTime;
  for (const booking of occupied) {
    const start = Math.max(startTime, booking.startTime);
    if (start > cursor) result.push({ startTime: cursor, endTime: start });
    cursor = Math.max(cursor, Math.min(endTime, booking.endTime));
  }
  if (cursor < endTime) result.push({ startTime: cursor, endTime });
  return result;
}

export function normalizedName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('sv-SE');
}

export async function resolveCar(tx: Prisma.TransactionClient, query: unknown) {
  if (typeof query !== 'string' || !query.trim() || query.length > 120) {
    return { car: null, options: [], issues: [domainIssue('CAR_REQUIRED', 'Välj en bil.',
      'Ange bilens ID eller namn.', 'blocker', 'carId')] };
  }
  const exactId = await tx.car.findUnique({ where: { id: query } });
  if (exactId) return { car: exactId, options: [], issues: [] };
  const cars = await tx.car.findMany({ orderBy: [{ order: 'asc' }, { id: 'asc' }], take: 201 });
  if (cars.length > 200) return {
    car: null, options: [], issues: [domainIssue('SEARCH_LIMIT', 'Sökningen omfattar för många bilar.', 'Ange ett exakt bil-ID.')],
  };
  const name = normalizedName(query);
  const matches = cars.filter(car => [car.id, car.name].some(value => normalizedName(value) === name));
  if (matches.length === 1) return { car: matches[0], options: [], issues: [] };
  const options = (matches.length ? matches : cars.filter(car =>
    normalizedName(car.name).includes(name) || normalizedName(car.id).includes(name))).slice(0, 10)
    .map(car => ({ id: car.id, name: car.name }));
  return {
    car: null, options,
    issues: [domainIssue(matches.length ? 'AMBIGUOUS_CAR' : 'CAR_NOT_FOUND',
      matches.length ? 'Flera bilar matchar namnet.' : 'Bilen hittades inte.',
      'Välj ett exakt bil-ID bland alternativen.', 'blocker', 'carId')],
  };
}

export function availabilityInterval(
  input: Record<string, unknown>, timezone: string, now = new Date(),
): { date: string; interval: MinuteInterval; assumptions: string[]; issues: DomainIssue[] } {
  const clock = localClock(now, timezone);
  const date = typeof input.date === 'string' ? input.date : clock.date;
  const fallback = { date, interval: { startTime: 0, endTime: 1440 }, assumptions: [], issues: [] as DomainIssue[] };
  if (!isCalendarDate(date)) return {
    ...fallback, issues: [domainIssue('INVALID_DATE', 'Ogiltigt kalenderdatum.', 'Ange datum som ÅÅÅÅ-MM-DD.', 'blocker', 'date')],
  };
  if (input.wholeDay !== undefined && typeof input.wholeDay !== 'boolean') return {
    ...fallback, issues: [domainIssue('INVALID_WHOLE_DAY', 'wholeDay måste vara true eller false.', 'Rätta tidsvalet.')],
  };
  const hasInterval = input.startTime !== undefined || input.endTime !== undefined;
  const startTime = hasInterval ? input.startTime : input.wholeDay === true || date !== clock.date ? 0 : clock.minute;
  const endTime = hasInterval ? input.endTime : 1440;
  if (typeof startTime !== 'number' || typeof endTime !== 'number' || !Number.isInteger(startTime)
    || !Number.isInteger(endTime) || startTime < 0 || startTime >= endTime || endTime > 1440
    || (hasInterval && input.wholeDay === true)) return {
    ...fallback, issues: [domainIssue('INVALID_INTERVAL', 'Ange ett giltigt tidsintervall i hela minuter (0–1440).',
      'Ange både start- och sluttid, eller välj heldag.', 'blocker', 'startTime')],
  };
  if (hasInterval && [startTime, endTime].some(minute => localTimeInstants(date, minute, timezone).length !== 1)) return {
    ...fallback, issues: [domainIssue('AMBIGUOUS_LOCAL_TIME', 'Tiden saknas eller är tvetydig vid sommartidsomställning.',
      'Välj en entydig lokal start- och sluttid.')],
  };
  return {
    date, interval: { startTime, endTime }, issues: [],
    assumptions: hasInterval ? [] : [
      input.wholeDay === true || date !== clock.date
        ? 'Tillgängligheten avser hela den lokala dagen.' : 'Tillgängligheten avser återstoden av idag i serverns tidszon.',
    ],
  };
}

export function boundedDateRange(start: unknown, end: unknown): { startDate: string; endDate: string } | null {
  if (!isCalendarDate(start) || !isCalendarDate(end) || start > end
    || Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`) > 365 * 86_400_000) return null;
  return { startDate: start, endDate: end };
}
