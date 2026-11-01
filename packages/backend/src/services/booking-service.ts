import { randomUUID } from 'crypto';
import type { Prisma } from '../generated/prisma/client';
import type { ActorContext, CommandEvaluation, CommandExecution, DomainIssue } from '../domain/contracts';
import { DEFAULT_TIMEZONE, localClock, localTimeInstants } from '../domain/time';
import { isCalendarDate } from '../lib/recurrence';
import { allowsPastBookings } from '../lib/booking-policy';
import { bookingInclude, publishBookingParent, touchBookingParents } from '../lib/booking-events';

export const MAX_MULTI_DAY_SPAN = 31;

export interface BookingCommand {
  [key: string]: unknown;
  date?: string;
  startDate?: string;
  endDate?: string;
  carId: string;
  startTime: number;
  endTime: number;
  distance?: number;
  destinationId?: string;
  destinationName?: string;
  newDestination?: { name: string; distance: number };
  comment?: string;
  userIds?: string[];
  participantsDefaulted?: boolean;
}

export interface ResolvedBookingCommand extends BookingCommand {
  distance: number;
  userIds: string[];
}

export interface BookingEvaluation extends CommandEvaluation {
  command: ResolvedBookingCommand;
  issues: DomainIssue[];
  dependencies: Record<string, unknown>;
}

export function bookingIssue(
  code: string,
  severity: DomainIssue['severity'],
  message: string,
  parameters: DomainIssue['parameters'] = {},
  field?: string,
): DomainIssue {
  return {
    code,
    severity,
    message,
    messageKey: `booking.${code.toLowerCase()}`,
    parameters,
    nextAction: severity === 'blocker' ? 'correct_input' : severity === 'confirmation' ? 'confirm' : 'review',
    ...(field ? { field } : {}),
  };
}

const text = (value: unknown, max = 200) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const integer = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;
const bookingKeys = new Set([
  'date',
  'startDate',
  'endDate',
  'carId',
  'startTime',
  'endTime',
  'distance',
  'destinationId',
  'destinationName',
  'newDestination',
  'comment',
  'userIds',
  'participantsDefaulted',
]);
const webOnlyKeys = new Set(['recurrenceId', 'isMultiDay', 'recurringDays', 'existingBookingId', 'existingParentId']);

export function validateBookingCommand(input: unknown, actorId: string): {
  command?: ResolvedBookingCommand;
  issues: DomainIssue[];
} {
  const issues: DomainIssue[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { issues: [bookingIssue('INVALID_COMMAND', 'blocker', 'Ogiltig bokning.')] };
  }
  const value: Record<string, unknown> = { ...input };
  if (value.destinationId === '') delete value.destinationId;
  const invalid = (field: string, message: string) => issues.push(bookingIssue('INVALID_INPUT', 'blocker', message, {}, field));
  for (const key of Object.keys(value)) {
    if (!bookingKeys.has(key)) {
      issues.push(webOnlyKeys.has(key)
        ? bookingIssue('WEB_ONLY_OPERATION', 'blocker', 'Serier och ändringar hanteras i webbappen.', {}, key)
        : bookingIssue('UNKNOWN_FIELD', 'blocker', 'Fältet stöds inte för en enstaka bokning.', {}, key));
    }
  }
  const multiDay = value.startDate !== undefined || value.endDate !== undefined;
  if (multiDay) {
    if (value.date !== undefined) invalid('date', 'Ange antingen date eller startDate och endDate, inte båda.');
    if (!isCalendarDate(value.startDate)) invalid('startDate', 'Ange ett giltigt startdatum.');
    if (!isCalendarDate(value.endDate)) {
      invalid('endDate', 'Ange ett giltigt slutdatum.');
    } else if (isCalendarDate(value.startDate)) {
      const span = (Date.parse(`${value.endDate}T00:00:00Z`) - Date.parse(`${value.startDate}T00:00:00Z`)) / 86400000 + 1;
      if (span < 2) invalid('endDate', 'Slutdatum måste vara efter startdatum. Använd date för en enstaka dag.');
      else if (span > MAX_MULTI_DAY_SPAN) invalid('endDate', `En flerdagarsbokning får omfatta högst ${MAX_MULTI_DAY_SPAN} dagar.`);
    }
  } else if (!isCalendarDate(value.date)) {
    invalid('date', 'Ange ett giltigt kalenderdatum.');
  }
  if (!text(value.carId, 100)) invalid('carId', 'Ange en giltig bil.');
  const timesAreValid = Number.isSafeInteger(value.startTime) && Number.isSafeInteger(value.endTime)
    && Number(value.startTime) >= 0 && Number(value.endTime) <= 1440;
  if (!timesAreValid || (multiDay
    ? Number(value.startTime) >= 1440 || Number(value.endTime) <= 0
    : Number(value.startTime) >= Number(value.endTime))) {
    invalid('startTime', multiDay
      ? 'Tider måste vara hela minuter: 0 <= starttid < 1440 och 0 < sluttid <= 1440.'
      : 'Tider måste vara hela minuter: 0 <= start < slut <= 1440.');
  }
  if (value.distance !== undefined && !integer(value.distance)) invalid('distance', 'Distans måste vara ett positivt heltal eller noll.');
  if (value.comment !== undefined && (typeof value.comment !== 'string' || value.comment.length > 2000)) {
    invalid('comment', 'Kommentaren får vara högst 2000 tecken.');
  }
  const userIds = value.userIds === undefined ? [actorId] : value.userIds;
  if (!Array.isArray(userIds) || userIds.length < 1 || userIds.length > 100
    || userIds.some(id => !text(id, 100)) || new Set(userIds).size !== userIds.length) {
    invalid('userIds', 'Välj 1-100 unika användare.');
  }
  for (const field of ['destinationId', 'destinationName']) {
    if (value[field] !== undefined && !text(value[field], 200)) invalid(field, 'Ogiltig destination.');
  }
  if ([value.destinationId, value.destinationName, value.newDestination].filter(entry => entry !== undefined).length > 1) {
    invalid('destinationId', 'Välj exakt en destination.');
  }
  if (value.newDestination !== undefined) {
    const destination = value.newDestination as Record<string, unknown> | null;
    if (!destination || typeof destination !== 'object' || Array.isArray(destination) || !text(destination.name)
      || !integer(destination.distance)) {
      invalid('newDestination', 'En ny destination kräver namn och total tur-och-retur-distans.');
    } else {
      if (Object.keys(destination).some(key => !['name', 'distance'].includes(key))) {
        invalid('newDestination', 'Den nya destinationen får bara innehålla namn och distans.');
      }
      if (value.distance !== undefined && value.distance !== destination.distance) {
        invalid('distance', 'Distansen stämmer inte med den nya destinationens totaldistans.');
      }
      value.newDestination = { name: String(destination.name).trim(), distance: destination.distance };
    }
  }
  if (issues.length) return { issues };
  const newDestination = value.newDestination as BookingCommand['newDestination'];
  return {
    command: {
      ...value,
      distance: value.distance ?? newDestination?.distance ?? 0,
      userIds,
      participantsDefaulted: value.userIds === undefined
        || (value.participantsDefaulted === true && Array.isArray(userIds) && userIds.length === 1 && userIds[0] === actorId),
    } as ResolvedBookingCommand,
    issues,
  };
}

export async function lockBookingCars(tx: Prisma.TransactionClient, ids: string[]) {
  for (const id of [...new Set(ids)].sort()) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Car" WHERE id = ${id} FOR UPDATE`;
    if (!rows.length) throw Object.assign(new Error('Bil hittades inte'), { httpStatus: 404 });
  }
}

export interface BookingSegment {
  date: string;
  startTime: number;
  endTime: number;
  distance: number;
}

function dateRange(startDate: string, endDate: string): string[] {
  const dates: string[] = [];
  const last = Date.parse(`${endDate}T00:00:00Z`);
  for (let time = Date.parse(`${startDate}T00:00:00Z`); time <= last; time += 86_400_000) {
    dates.push(new Date(time).toISOString().slice(0, 10));
  }
  return dates;
}

// Mirrors the web app's multi-day split: first day runs from startTime to midnight,
// middle days cover the full day, last day runs from midnight to endTime. Distance is
// carried only by the last day, and the destination is shared by all days.
export function buildSegments(command: ResolvedBookingCommand): BookingSegment[] {
  if (command.date !== undefined) {
    return [{ date: command.date, startTime: command.startTime, endTime: command.endTime, distance: command.distance }];
  }
  const dates = dateRange(command.startDate!, command.endDate!);
  return dates.map((date, index) => {
    const isLast = index === dates.length - 1;
    return {
      date,
      startTime: index === 0 ? command.startTime : 0,
      endTime: isLast ? command.endTime : 1440,
      distance: isLast ? command.distance : 0,
    };
  });
}

export async function evaluateBooking(
  tx: Prisma.TransactionClient,
  actor: ActorContext,
  input: Record<string, unknown>,
): Promise<BookingEvaluation> {
  const validation = validateBookingCommand(input, actor.userId);
  if (!validation.command) {
    return {
      command: {} as ResolvedBookingCommand,
      issues: validation.issues,
      dependencies: {},
      data: null,
      fingerprint: {},
      carIds: [],
      assumptions: [],
    };
  }
  const command = { ...validation.command };
  const issues = [...validation.issues];
  await lockBookingCars(tx, [command.carId]);
  const [car, settings, users, bookings] = await Promise.all([
    tx.car.findUniqueOrThrow({ where: { id: command.carId } }),
    tx.settings.findUnique({ where: { id: 'main' } }),
    tx.user.findMany({ where: { id: { in: command.userIds } }, orderBy: { id: 'asc' } }),
    tx.booking.findMany({
      where: { parent: { carId: command.carId } },
      include: { parent: true, users: true, recurrence: true },
      orderBy: [{ parent: { date: 'asc' } }, { startTime: 'asc' }, { id: 'asc' }],
    }),
  ]);
  const timezone = settings?.timezone || DEFAULT_TIMEZONE;
  const today = localClock(new Date(), timezone).date;
  const segments = buildSegments(command);
  const ambiguousFields = new Set<string>();
  for (const segment of segments) {
    for (const [field, minute] of [['startTime', segment.startTime], ['endTime', segment.endTime]] as const) {
      if (localTimeInstants(segment.date, minute, timezone).length !== 1) ambiguousFields.add(field);
    }
  }
  for (const field of ambiguousFields) {
    issues.push(bookingIssue('AMBIGUOUS_LOCAL_TIME', 'blocker',
      'Tiden är ogiltig eller tvetydig vid byte av sommartid. Välj en annan tid.', {}, field));
  }
  const firstDate = command.date ?? command.startDate!;
  if (!allowsPastBookings() && firstDate < today) {
    issues.push(bookingIssue('PAST_DATE', 'blocker', 'Nya bokningar får inte ligga före dagens datum.',
      {}, command.date !== undefined ? 'date' : 'startDate'));
  }
  if (!car.active) {
    issues.push(bookingIssue('CAR_INACTIVE', 'blocker', 'Bilen är inte aktiv.'));
  }
  if (users.length !== command.userIds.length || users.some(user => user.active === false)) {
    issues.push(bookingIssue('UNKNOWN_USERS', 'blocker', 'En eller flera användare saknas eller är inaktiva.', {}, 'userIds'));
  }
  if (users.some(user => user.commentMandatory) && !command.comment?.trim()) {
    issues.push(bookingIssue('COMMENT_REQUIRED', 'blocker', 'Valda användare kräver en kommentar.', {}, 'comment'));
  }

  let destinationVersion: number | null = null;
  let resolvedDestination:
    | { id: string; name: string; distance: number | null; temporary: boolean }
    | undefined;
  if (command.destinationId || command.destinationName) {
    const destinations = await tx.destination.findMany({
      where: command.destinationId ? { id: command.destinationId } : { name: { equals: command.destinationName!, mode: 'insensitive' } },
      take: 21,
    });
    if (destinations.length !== 1) {
      issues.push(bookingIssue(
        destinations.length ? 'AMBIGUOUS_DESTINATION' : 'UNKNOWN_DESTINATION',
        'blocker',
        destinations.length ? 'Flera destinationer matchar. Välj destinationens ID.' : 'Destination saknas. Ange en ny destination med distans.',
        { choices: JSON.stringify(destinations.map(destination => ({
          id: destination.id,
          name: destination.name,
          distance: destination.distance,
        }))) },
        'destinationId',
      ));
    } else {
      const destination = destinations[0];
      command.destinationId = destination.id;
      delete command.destinationName;
      destinationVersion = destination.version;
      if ((input as Record<string, unknown>).distance === undefined && destination.distance !== null) {
        command.distance = destination.distance;
      }
      resolvedDestination = {
        id: destination.id,
        name: destination.name,
        distance: destination.distance,
        temporary: destination.temporary,
      };
    }
  } else if (command.newDestination) {
    const matches = await tx.destination.findMany({
      where: { name: { equals: command.newDestination.name.trim(), mode: 'insensitive' } },
      take: 21,
    });
    const exact = matches.find(destination => destination.distance === command.newDestination!.distance);
    if (exact) {
      command.destinationId = exact.id;
      delete command.newDestination;
      destinationVersion = exact.version;
      resolvedDestination = { id: exact.id, name: exact.name, distance: exact.distance, temporary: exact.temporary };
    } else if (matches.length) {
      issues.push(bookingIssue('AMBIGUOUS_DESTINATION', 'blocker',
        'Namnet finns redan. Välj en befintlig destination eller ett unikt namn.',
        { choices: JSON.stringify(matches.map(destination => ({
          id: destination.id,
          name: destination.name,
          distance: destination.distance,
        }))) },
        'newDestination'));
    }
  }

  const overlap = segments.flatMap(segment => bookings.filter(booking => booking.parent.date === segment.date
    && segment.startTime < booking.endTime && segment.endTime > booking.startTime))[0];
  if (overlap) {
    issues.push(bookingIssue('BOOKING_OVERLAP', 'blocker', 'Tiden krockar med en befintlig bokning.', { bookingId: overlap.id }));
  }

  const dependencies = {
    carId: car.id,
    carVersion: car.version,
    carActive: car.active,
    settingsCostPerKm: settings?.costPerKm ?? null,
    settingsVersion: settings?.version ?? null,
    destinationId: command.destinationId ?? null,
    destinationVersion,
    users: users.map(user => ({ id: user.id, active: user.active, commentMandatory: user.commentMandatory })),
    bookings: bookings.map(booking => ({
      id: booking.id,
      date: booking.parent.date,
      start: booking.startTime,
      end: booking.endTime,
      distance: booking.distance,
      logged: booking.logged,
      owner: booking.byUserId,
      recurrence: booking.recurrence ? {
        id: booking.recurrence.id,
        isMultiDay: booking.recurrence.isMultiDay,
        recurringStartDate: booking.recurrence.recurringStartDate,
        recurringEndDate: booking.recurrence.recurringEndDate,
        recurringDays: booking.recurrence.recurringDays,
      } : null,
    })),
  };

  return {
    command,
    issues,
    dependencies,
    fingerprint: dependencies,
    carIds: [command.carId],
    data: {
      ...command,
      ...(command.date === undefined ? { days: segments } : {}),
      carName: car.name,
      destination: resolvedDestination ?? (command.newDestination
        ? { id: null, name: command.newDestination.name, distance: command.newDestination.distance, temporary: true }
        : null),
      estimatedCost: settings ? Math.round(command.distance * settings.costPerKm * 100) / 100 : null,
    },
    assumptions: [
      'Destinationsavstånd avser hela tur-och-retur-resan.',
      `Deltagare: ${command.userIds.join(', ')}.`,
      ...(command.participantsDefaulted ? ['Du är vald som deltagare eftersom inga deltagare angavs.'] : []),
    ],
  };
}

export async function executeBooking(
  tx: Prisma.TransactionClient,
  actor: ActorContext,
  input: Record<string, unknown>,
): Promise<CommandExecution> {
  const validation = validateBookingCommand(input, actor.userId);
  if (!validation.command) throw Object.assign(new Error('Ogiltigt bokningskommando'), { httpStatus: 400 });
  const segments = buildSegments(validation.command);
  const command = validation.command;
  let destinationId = command.destinationId;
  if (command.newDestination) {
    const destination = await tx.destination.create({
      data: {
        name: command.newDestination.name.trim(),
        shortName: '',
        distance: command.newDestination.distance,
        temporary: true,
      },
    });
    destinationId = destination.id;
  }
  const recurrenceId = command.date === undefined ? randomUUID() : null;
  if (recurrenceId) {
    await tx.recurrence.create({
      data: {
        id: recurrenceId,
        isMultiDay: true,
        recurringStartDate: command.startDate!,
        recurringEndDate: command.endDate!,
        recurringDays: [],
      },
    });
  }
  const created: { bookingId: string; parentId: string; segment: BookingSegment }[] = [];
  for (const segment of segments) {
    const parent = await tx.dateCarBooking.upsert({
      where: { date_carId: { date: segment.date, carId: command.carId } },
      create: { date: segment.date, carId: command.carId },
      update: {},
    });
    const booking = await tx.booking.create({
      data: {
        parentId: parent.id,
        recurrenceId,
        startTime: segment.startTime,
        endTime: segment.endTime,
        distance: segment.distance,
        destinationId,
        comment: command.comment?.trim() || null,
        byUserId: actor.userId,
        users: { create: command.userIds.map(userId => ({ userId })) },
      },
    });
    created.push({ bookingId: booking.id, parentId: parent.id, segment });
  }
  const parentIds = [...new Set(created.map(entry => entry.parentId))];
  await tx.car.update({ where: { id: command.carId }, data: { version: { increment: 1 } } });
  await touchBookingParents(tx, parentIds);
  const [updatedParents, car, settings, destination] = await Promise.all([
    tx.dateCarBooking.findMany({ where: { id: { in: parentIds } }, include: bookingInclude }),
    tx.car.findUniqueOrThrow({ where: { id: command.carId } }),
    tx.settings.findUnique({ where: { id: 'main' } }),
    destinationId ? tx.destination.findUniqueOrThrow({ where: { id: destinationId } }) : Promise.resolve(null),
  ]);
  const comment = command.comment?.trim() || null;
  const common = {
    carId: car.id,
    carName: car.name,
    timezone: settings?.timezone || DEFAULT_TIMEZONE,
    destinationId: destination?.id ?? null,
    destination: destination ? {
      id: destination.id,
      name: destination.name,
      distance: destination.distance,
      temporary: destination.temporary,
    } : null,
    userIds: command.userIds,
    byUserId: actor.userId,
    comment,
    estimatedCost: settings ? Math.round(command.distance * settings.costPerKm * 100) / 100 : null,
  };
  const first = created[0];
  const data = recurrenceId === null
    ? {
      ...common,
      bookingId: first.bookingId,
      parentId: first.parentId,
      date: first.segment.date,
      startTime: first.segment.startTime,
      endTime: first.segment.endTime,
      distance: first.segment.distance,
    }
    : {
      ...common,
      recurrenceId,
      startDate: command.startDate,
      endDate: command.endDate,
      distance: command.distance,
      bookings: created.map(entry => ({
        bookingId: entry.bookingId,
        parentId: entry.parentId,
        date: entry.segment.date,
        startTime: entry.segment.startTime,
        endTime: entry.segment.endTime,
        distance: entry.segment.distance,
      })),
    };
  return {
    data,
    resourceIds: [...new Set([
      ...created.flatMap(entry => [entry.bookingId, entry.parentId]),
      ...(recurrenceId ? [recurrenceId] : []),
    ])],
    afterCommit: () => {
      for (const updatedParent of updatedParents) publishBookingParent(updatedParent, 'add', [actor.userId]);
    },
  };
}
