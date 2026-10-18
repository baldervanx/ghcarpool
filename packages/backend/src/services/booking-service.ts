import type { Prisma } from '../generated/prisma/client';
import type { ActorContext, CommandEvaluation, CommandExecution, DomainIssue } from '../domain/contracts';
import { DEFAULT_TIMEZONE, localClock, localTimeInstants } from '../domain/time';
import { isCalendarDate } from '../lib/recurrence';
import { allowsPastBookings } from '../lib/booking-policy';
import { bookingInclude, publishBookingParent, touchBookingParents } from '../lib/booking-events';

export interface BookingCommand {
  [key: string]: unknown;
  date: string;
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
  if (!isCalendarDate(value.date)) invalid('date', 'Ange ett giltigt kalenderdatum.');
  if (!text(value.carId, 100)) invalid('carId', 'Ange en giltig bil.');
  if (!Number.isSafeInteger(value.startTime) || !Number.isSafeInteger(value.endTime)
    || Number(value.startTime) < 0 || Number(value.startTime) >= Number(value.endTime)
    || Number(value.endTime) > 1440) {
    invalid('startTime', 'Tider måste vara hela minuter: 0 <= start < slut <= 1440.');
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
  for (const [field, minute] of [['startTime', command.startTime], ['endTime', command.endTime]] as const) {
    const instants = localTimeInstants(command.date, minute, timezone);
    if (instants.length !== 1) {
      issues.push(bookingIssue('AMBIGUOUS_LOCAL_TIME', 'blocker',
        'Tiden är ogiltig eller tvetydig vid byte av sommartid. Välj en annan tid.', {}, field));
    }
  }
  if (!allowsPastBookings() && command.date < today) {
    issues.push(bookingIssue('PAST_DATE', 'blocker', 'Nya bokningar får inte ligga före dagens datum.', {}, 'date'));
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

  const overlap = bookings.find(booking => booking.parent.date === command.date
    && command.startTime < booking.endTime && command.endTime > booking.startTime);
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
  const parent = await tx.dateCarBooking.upsert({
    where: { date_carId: { date: command.date, carId: command.carId } },
    create: { date: command.date, carId: command.carId },
    update: {},
  });
  const booking = await tx.booking.create({
    data: {
      parentId: parent.id,
      startTime: command.startTime,
      endTime: command.endTime,
      distance: command.distance,
      destinationId,
      comment: command.comment?.trim() || null,
      byUserId: actor.userId,
      users: { create: command.userIds.map(userId => ({ userId })) },
    },
  });
  await tx.car.update({ where: { id: command.carId }, data: { version: { increment: 1 } } });
  await touchBookingParents(tx, [parent.id]);
  const [updatedParent, car, settings, destination] = await Promise.all([
    tx.dateCarBooking.findUniqueOrThrow({ where: { id: parent.id }, include: bookingInclude }),
    tx.car.findUniqueOrThrow({ where: { id: command.carId } }),
    tx.settings.findUnique({ where: { id: 'main' } }),
    destinationId ? tx.destination.findUniqueOrThrow({ where: { id: destinationId } }) : Promise.resolve(null),
  ]);
  return {
    data: {
      bookingId: booking.id,
      parentId: parent.id,
      carId: car.id,
      carName: car.name,
      date: parent.date,
      timezone: settings?.timezone || DEFAULT_TIMEZONE,
      startTime: booking.startTime,
      endTime: booking.endTime,
      distance: booking.distance,
      destinationId: destination?.id ?? null,
      destination: destination ? {
        id: destination.id,
        name: destination.name,
        distance: destination.distance,
        temporary: destination.temporary,
      } : null,
      userIds: command.userIds,
      byUserId: booking.byUserId,
      comment: booking.comment,
      estimatedCost: settings ? Math.round(booking.distance * settings.costPerKm * 100) / 100 : null,
    },
    resourceIds: [booking.id, parent.id],
    afterCommit: () => {
      publishBookingParent(updatedParent, 'add', [actor.userId]);
    },
  };
}
