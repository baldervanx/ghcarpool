export type { ActorContext as TripActorContext } from './contracts';
import { isCalendarDate } from '../lib/recurrence';

export interface TripLogCommand {
  carId: string;
  bookingId?: string;
  odo?: number;
  finalDigits?: string;
  userIds?: string[];
  comment?: string;
}

export interface TripIssue {
  code: string;
  severity: 'blocker' | 'confirmation' | 'advisory';
  field?: string;
  resourceId?: string;
  messageKey: string;
  parameters: Record<string, string | number | string[]>;
  message: string;
  nextAction: string;
}

export class TripDomainError extends Error {
  constructor(public code: string, message: string, public httpStatus = 400) {
    super(message);
  }
}

export function tripIssue(
  code: string,
  severity: TripIssue['severity'],
  message: string,
  parameters: TripIssue['parameters'] = {},
  field?: string,
): TripIssue {
  return {
    code,
    severity,
    messageKey: `trip.${code}`,
    parameters,
    message,
    field,
    nextAction: severity === 'confirmation' ? 'acknowledge' : severity === 'advisory' ? 'review' : 'correct_input',
  };
}

export function parseTripLogCommand(input: unknown): TripLogCommand {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TripDomainError('INVALID_COMMAND', 'Ogiltig körjournal.');
  }
  const data = input as Record<string, unknown>;
  const allowed = ['carId', 'bookingId', 'odo', 'finalDigits', 'userIds', 'comment'];
  if (Object.keys(data).some(key => !allowed.includes(key))) {
    throw new TripDomainError('INVALID_COMMAND', 'Okända fält. Sträcka och kostnad beräknas av servern.');
  }
  if (typeof data.carId !== 'string' || !data.carId.trim() || data.carId.length > 100
    || (data.bookingId !== undefined && (typeof data.bookingId !== 'string' || !data.bookingId || data.bookingId.length > 100))
    || (data.comment !== undefined && (typeof data.comment !== 'string' || data.comment.length > 2000))) {
    throw new TripDomainError('INVALID_COMMAND', 'Ogiltigt fordon, bokning eller kommentar.');
  }
  if ((data.odo === undefined) === (data.finalDigits === undefined)) {
    throw new TripDomainError('READING_REQUIRED', 'Ange exakt en full mätarställning eller sista siffror.');
  }
  if ((data.odo !== undefined && (!Number.isSafeInteger(data.odo) || Number(data.odo) <= 0 || Number(data.odo) > 2147483647))
    || (data.finalDigits !== undefined && (typeof data.finalDigits !== 'string' || !/^\d{1,9}$/.test(data.finalDigits)))) {
    throw new TripDomainError('INVALID_READING', 'Mätarställningen måste vara heltalskilometer. Sista siffror ska vara text.');
  }
  if (data.userIds !== undefined && (!Array.isArray(data.userIds) || data.userIds.length === 0 || data.userIds.length > 100
    || data.userIds.some(id => typeof id !== 'string' || !id || id.length > 100)
    || new Set(data.userIds).size !== data.userIds.length)) {
    throw new TripDomainError('INVALID_USERS', 'Ange unika deltagare.');
  }
  return {
    carId: data.carId,
    ...(typeof data.bookingId === 'string' ? { bookingId: data.bookingId } : {}),
    ...(typeof data.odo === 'number' ? { odo: data.odo } : {}),
    ...(typeof data.finalDigits === 'string' ? { finalDigits: data.finalDigits } : {}),
    ...(Array.isArray(data.userIds) ? { userIds: data.userIds.filter((id): id is string => typeof id === 'string') } : {}),
    ...(typeof data.comment === 'string' ? { comment: data.comment } : {}),
  };
}

export function resolveTripReading(
  baseline: number,
  command: Pick<TripLogCommand, 'odo' | 'finalDigits'>,
  bookedDistance?: number,
): { odo?: number; distance?: number; issues: TripIssue[] } {
  let odo = command.odo;
  if (command.finalDigits !== undefined) {
    const modulus = 10 ** command.finalDigits.length;
    const suffix = Number(command.finalDigits);
    if (baseline % modulus === suffix) {
      return {
        issues: [tripIssue('AMBIGUOUS_READING', 'blocker',
          'Samma sista siffror kan betyda noll körning. Ange full mätarställning.', {}, 'odo')],
      };
    }
    odo = Math.floor(baseline / modulus) * modulus + suffix;
    if (odo <= baseline) odo += modulus;
    if (bookedDistance !== undefined) {
      const tolerance = Math.max(bookedDistance / 5, 2);
      const candidates = [];
      for (let distance = odo - baseline; distance <= 9999; distance += modulus) {
        if (distance > bookedDistance - tolerance && distance < bookedDistance + tolerance) candidates.push(distance);
      }
      if (candidates.length > 1 || (candidates.length === 1 && candidates[0] !== odo - baseline)) {
        return {
          issues: [tripIssue('AMBIGUOUS_READING', 'blocker',
            'Bokningen kan motsvara flera varv av sista siffrorna. Ange full mätarställning.', {}, 'odo')],
        };
      }
    }
  }
  if (odo === undefined || !Number.isSafeInteger(odo) || odo > 2147483647 || odo <= baseline || odo - baseline > 9999) {
    return {
      issues: [tripIssue('INVALID_DISTANCE', 'blocker',
        'Ny mätarställning måste ge en positiv sträcka på högst 9999 km.', {}, 'odo')],
    };
  }
  return { odo, distance: odo - baseline, issues: [] };
}

export function tripCost(distance: number, rate: number): number {
  if (!Number.isFinite(rate) || rate < 0 || rate > 1000000) {
    throw new TripDomainError('INVALID_RATE', 'Prisinställningen är ogiltig.', 409);
  }
  const [coefficient, exponentText] = rate.toString().toLowerCase().split('e');
  const [whole, fraction = ''] = coefficient.split('.');
  const scale = fraction.length - Number(exponentText ?? 0);
  let numerator = BigInt(whole + fraction) * BigInt(distance) * 100n;
  const denominator = scale > 0 ? 10n ** BigInt(scale) : 1n;
  if (scale < 0) numerator *= 10n ** BigInt(-scale);
  return Number((numerator * 2n + denominator) / (denominator * 2n)) / 100;
}

export function isTripDate(value: unknown): value is string {
  return isCalendarDate(value);
}
