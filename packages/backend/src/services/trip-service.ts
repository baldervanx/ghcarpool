import type { Prisma } from '../generated/prisma/client';
import type { CommandEvaluation, CommandExecution } from '../domain/contracts';
import { bookingInclude, publishBookingParent, touchBookingParents } from '../lib/booking-events';
import { isCompleteMultiDayRecurrence, lockRecurrences } from '../lib/recurrence';
import { serializeTrip } from '../lib/serializers';
import { sendEvent } from '../lib/sse';
import {
  parseTripLogCommand,
  resolveTripReading,
  tripCost,
  tripIssue,
  TripDomainError,
  type TripActorContext,
  type TripIssue,
  type TripLogCommand,
} from '../domain/trip';
import { DEFAULT_TIMEZONE, localTimeInstants } from '../domain/time';
import { commandHash } from './operation-codec';
import { distanceWarnings, getTripBookingWarnings, localClock, toDomainIssues } from './warning-service';

const linkedInclude = { parent: true, users: true, recurrence: true } as const;

const TRIP_CONTEXT_BOOKING_LIMIT = 100;

function hasLoggingStarted(
  booking: Prisma.BookingGetPayload<{ include: typeof linkedInclude }>,
  clock: ReturnType<typeof localClock>,
) {
  const date = booking.recurrence?.isMultiDay && booking.recurrence.recurringEndDate > booking.parent.date
    ? booking.recurrence.recurringEndDate
    : booking.parent.date;
  return date < clock.date || (date === clock.date && booking.startTime <= clock.minute);
}

export async function getTripLoggingContext(
  tx: Prisma.TransactionClient, actor: TripActorContext, carId: string, bookingId?: string,
) {
  const now = new Date();
  if (typeof carId !== 'string' || !carId || carId.length > 100) {
    throw new TripDomainError('INVALID_CAR', 'Ange fordon.');
  }
  const car = await tx.car.findUnique({ where: { id: carId } });
  if (!car) throw new TripDomainError('CAR_NOT_FOUND', 'Fordonet hittades inte.', 404);
  const latestTrip = await tx.trip.findFirst({
    where: { carId }, orderBy: [{ odo: 'desc' }, { id: 'asc' }], include: { users: true },
  });
  const settings = await tx.settings.findUnique({ where: { id: 'main' } });
  const timezone = settings?.timezone ?? DEFAULT_TIMEZONE;
  const clock = localClock(now, timezone);
  const eligible = await tx.booking.findMany({
    where: { parent: { carId, date: { lte: clock.date } }, logged: null },
    include: linkedInclude,
  });
  const bookings = eligible.filter(booking => hasLoggingStarted(booking, clock))
    .filter(booking => !booking.recurrence?.isMultiDay || booking.parent.date === booking.recurrence.recurringEndDate)
    .sort((a, b) => a.parent.date.localeCompare(b.parent.date) || a.startTime - b.startTime || a.id.localeCompare(b.id));
  const target = bookings.find(booking => booking.id === bookingId);
  const suggested = bookingId ? target : bookings.length === 1 ? bookings[0] : undefined;
  const defaultBookings = bookings.slice(0, TRIP_CONTEXT_BOOKING_LIMIT);
  const listedBookings = target && !defaultBookings.some(booking => booking.id === target.id)
    ? [...defaultBookings.slice(0, -1), target] : defaultBookings;
  const participantIds = suggested ? suggested.users.map(user => user.userId) : [actor.userId];
  const participants = await tx.user.findMany({
    where: { id: { in: participantIds } },
    select: { id: true, name: true, shortName: true, commentMandatory: true },
    orderBy: { id: 'asc' },
  });
  // Without a unique suggestion, check predecessors of the latest eligible booking so an unlogged earlier trip is still reported.
  const reference = suggested ?? (bookingId ? undefined : bookings[bookings.length - 1]);
  const issues = await getTripBookingWarnings(tx, actor.userId, carId,
    reference ? { id: reference.id, date: reference.parent.date, startTime: reference.startTime } : undefined,
    now, timezone);
  if (!bookingId && bookings.length === 0) {
    issues.push(tripIssue('NO_ELIGIBLE_BOOKING', 'advisory',
      'Ingen obloggad bokning som redan startat hittades för fordonet.', { carId }, 'bookingId'));
  }
  if (!latestTrip) issues.push(tripIssue('ODOMETER_INITIALIZATION_REQUIRED', 'blocker',
    'Ingen tillförlitlig mätarställning finns. Administratören måste initiera körjournalen explicit.', {}, 'odo'));
  if (!car.active) issues.push(tripIssue('CAR_INACTIVE', 'blocker', 'Fordonet är inte aktivt.'));
  if (!car.hasLog) issues.push(tripIssue('CAR_HAS_NO_LOG', 'blocker', 'Fordonet saknar körjournal.'));
  return {
    evaluatedAt: now.toISOString(), timezone, localDate: clock.date,
    car: { id: car.id, name: car.name, version: car.version },
    latestTrip: latestTrip ? serializeTrip(latestTrip) : null,
    baselineVersion: car.version,
    suggestedBookingId: suggested?.id ?? null,
    requiresBookingChoice: !bookingId && bookings.length > 1,
    requiresInitialization: latestTrip === null,
    participants,
    commentRequired: participants.some(participant => participant.commentMandatory),
    eligibleBookingsTotal: bookings.length,
    eligibleBookingsCount: listedBookings.length,
    eligibleBookingsHasMore: bookings.length > listedBookings.length,
    eligibleBookings: listedBookings.map(booking => ({
      id: booking.id, date: booking.parent.date, startTime: booking.startTime, endTime: booking.endTime,
      distance: booking.distance, userIds: booking.users.map(user => user.userId).sort(),
      comment: booking.comment, recurrence: booking.recurrence,
    })), issues,
  };
}

export async function requireTripActor(tx: Prisma.TransactionClient, actor: TripActorContext) {
  const user = await tx.user.findUnique({ where: { id: actor.userId } });
  if (!user?.active) throw new TripDomainError('ACTOR_NOT_FOUND', 'Användaren finns inte eller är inaktiv.', 403);
  if (actor.transport === 'mcp' && !actor.permissions.includes('carpool:trips:write')) {
    throw new TripDomainError('INSUFFICIENT_SCOPE', 'Behörighet att logga resor saknas.', 403);
  }
  return user;
}

async function lockTripActor(tx: Prisma.TransactionClient, actor: TripActorContext) {
  await lockTripUsers(tx, [actor.userId]);
  return requireTripActor(tx, actor);
}

async function lockTripUsers(tx: Prisma.TransactionClient, userIds: string[]) {
  for (const userId of [...new Set(userIds)].sort()) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
  }
}

async function readLockedTripSettings(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT id FROM "Settings" WHERE id = 'main' FOR SHARE`;
  return tx.settings.findUnique({ where: { id: 'main' } });
}

async function linkedBookings(tx: Prisma.TransactionClient, carId: string, bookingId?: string) {
  if (!bookingId) return [];
  const booking = await tx.booking.findUnique({ where: { id: bookingId }, include: linkedInclude });
  if (!booking || booking.parent.carId !== carId) {
    throw new TripDomainError('BOOKING_NOT_FOUND', 'Bokningen hör inte till fordonet.', 404);
  }
  if (booking.recurrenceId) {
    await lockRecurrences(tx, [booking.recurrenceId]);
    const recurrence = await tx.recurrence.findUniqueOrThrow({ where: { id: booking.recurrenceId } });
    if (recurrence.isMultiDay === null) {
      throw new TripDomainError('UNKNOWN_RECURRENCE_TYPE', 'Bokningsseriens typ måste fastställas före loggning.', 409);
    }
    const bookings = await tx.booking.findMany({ where: { recurrenceId: booking.recurrenceId }, include: linkedInclude });
    if (bookings.some(item => item.parent.carId !== carId)) {
      throw new TripDomainError('INVALID_RECURRENCE', 'Bokningsserien omfattar flera fordon.', 409);
    }
    if (recurrence.isMultiDay) {
      if (!isCompleteMultiDayRecurrence(recurrence, bookings)) {
        throw new TripDomainError('INVALID_RECURRENCE', 'Flerdagarsbokningen är ofullständig eller har ogiltiga tider.', 409);
      }
      return bookings.sort((a, b) =>
        a.parent.date.localeCompare(b.parent.date) || a.startTime - b.startTime || a.id.localeCompare(b.id));
    }
  }
  return [booking];
}

export async function evaluateTripLog(tx: Prisma.TransactionClient, actor: TripActorContext, input: TripLogCommand) {
  const command = parseTripLogCommand(input);
  await requireTripActor(tx, actor);
  await tx.$queryRaw`SELECT id FROM "Car" WHERE id = ${command.carId} FOR UPDATE`;
  await lockTripActor(tx, actor);
  const car = await tx.car.findUnique({ where: { id: command.carId } });
  if (!car) throw new TripDomainError('CAR_NOT_FOUND', 'Fordonet hittades inte.', 404);
  const bookings = await linkedBookings(tx, command.carId, command.bookingId);
  if (bookings.some(booking => booking.logged)) throw new TripDomainError('ALREADY_LOGGED', 'Bokningen är redan loggad.', 409);
  const linkedUserIds = [...new Set(bookings.flatMap(booking => booking.users.map(user => user.userId)))].sort();
  const userIds = bookings.length ? linkedUserIds : [...(command.userIds ?? [actor.userId])].sort();
  await lockTripUsers(tx, userIds);
  const users = await tx.user.findMany({ where: { id: { in: userIds } }, orderBy: { id: 'asc' } });
  if (!userIds.length || users.length !== userIds.length || users.some(user => user.active === false)) {
    throw new TripDomainError('INVALID_USERS', 'Deltagare saknas eller är inaktiva.');
  }
  const latest = await tx.trip.findFirst({ where: { carId: command.carId }, orderBy: [{ odo: 'desc' }, { id: 'asc' }] });
  const settings = await readLockedTripSettings(tx);
  if (!settings) throw new TripDomainError('MISSING_RATE', 'Prisinställningar saknas. Kontakta administratören.', 409);
  const timezone = settings.timezone ?? DEFAULT_TIMEZONE;
  const bookedDistance = bookings.length ? Math.max(...bookings.map(booking => booking.distance)) : undefined;
  const resolvedReading = latest ? resolveTripReading(latest.odo, command, bookedDistance) : {
    issues: [tripIssue('ODOMETER_INITIALIZATION_REQUIRED', 'blocker',
      'Ingen tillförlitlig mätarställning finns. Initiera körjournalen explicit.', {}, 'odo')],
    odo: undefined,
    distance: undefined,
  };
  const reading = command.finalDigits !== undefined && bookedDistance === undefined
    && resolvedReading.distance !== undefined && resolvedReading.distance + 10 ** command.finalDigits.length <= 9999
    ? {
      odo: undefined,
      distance: undefined,
      issues: [...resolvedReading.issues, tripIssue(
        'AMBIGUOUS_READING',
        'blocker',
        'Sista siffrorna kan motsvara flera mätarställningar utan en tillförlitlig bokad sträcka. Ange full mätarställning.',
        {},
        'odo',
      )],
    }
    : resolvedReading;
  const issues: TripIssue[] = [...reading.issues];
  if (!car.active) issues.push(tripIssue('CAR_INACTIVE', 'blocker', 'Fordonet är inte aktivt.'));
  const now = new Date();
  const clock = localClock(now, timezone);
  const first = bookings[0];
  const last = bookings[bookings.length - 1];
  if (last && !hasLoggingStarted(last, clock)) {
    issues.push(tripIssue('BOOKING_NOT_STARTED', 'blocker', last.recurrence?.isMultiDay
      ? 'Flerdagarsresan kan loggas tidigast när bokningen på återkomstdagen har börjat.'
      : 'Bokningen har inte börjat. Resan kan inte loggas i förväg.', { bookingId: last.id }, 'bookingId'));
  }
  if (!car.hasLog) issues.push(tripIssue('CAR_HAS_NO_LOG', 'blocker', 'Fordonet saknar körjournal.'));
  if (users.some(user => user.commentMandatory) && !command.comment?.trim()) {
    issues.push(tripIssue('COMMENT_REQUIRED', 'blocker', 'Kommentar krävs för valda deltagare.', {}, 'comment'));
  }
  if (!userIds.includes(actor.userId)) {
    issues.push(tripIssue('LOGGING_FOR_OTHERS', 'confirmation',
      'Du loggar åt andra deltagare. Bekräfta att rätt resa och deltagare valts.', { userIds }));
  }
  if (reading.distance !== undefined) issues.push(...distanceWarnings(reading.distance, bookedDistance));
  issues.push(...await getTripBookingWarnings(tx, actor.userId, command.carId, first ? {
    id: first.id,
    date: first.parent.date,
    startTime: first.startTime,
    excludedIds: bookings.map(booking => booking.id),
  } : undefined, now, timezone));
  for (const booking of bookings) {
    for (const [field, minute] of [['startTime', booking.startTime], ['endTime', booking.endTime]] as const) {
      if (localTimeInstants(booking.parent.date, minute, timezone).length !== 1) {
        issues.push(tripIssue('AMBIGUOUS_BOOKING_TIME', 'advisory',
          'En länkad bokning ligger vid tidsomställning. Kontrollera att tiderna stämmer.', { bookingId: booking.id }, field));
      }
    }
  }
  const data = {
    carId: command.carId,
    carName: car.name,
    previousOdo: latest?.odo ?? null,
    odo: reading.odo,
    distance: reading.distance,
    cost: reading.distance === undefined ? undefined : tripCost(reading.distance, settings.costPerKm),
    rate: settings.costPerKm,
    userIds,
    bookingIds: bookings.map(booking => booking.id).sort(),
    comment: command.comment?.trim() || null,
  };
  const snapshot = commandHash({
    carId: car.id,
    carVersion: car.version,
    carActive: car.active,
    latestOdo: latest?.odo ?? null,
    costPerKm: settings.costPerKm,
    settingsVersion: settings.version,
    timezone,
    bookings: bookings.map(booking => ({
      id: booking.id,
      parentDate: booking.parent.date,
      startTime: booking.startTime,
      endTime: booking.endTime,
      distance: booking.distance,
      logged: booking.logged,
      recurrenceId: booking.recurrenceId,
      users: [...booking.users].map(user => user.userId).sort(),
    })),
    users: users.map(user => ({ id: user.id, active: user.active, commentMandatory: user.commentMandatory })),
    data,
    issues,
  });
  return {
    command,
    data,
    issues,
    snapshot,
    status: issues.some(issue => issue.severity === 'blocker')
      ? 'needs_input' as const
      : issues.some(issue => issue.severity === 'confirmation')
        ? 'needs_confirmation' as const
        : 'ready' as const,
    requiredAcknowledgementIds: issues.filter(issue => issue.severity === 'confirmation').map(issue => issue.code),
  };
}

export async function evaluateTrip(
  tx: Prisma.TransactionClient,
  actor: TripActorContext,
  input: Record<string, unknown>,
): Promise<CommandEvaluation> {
  const evaluation = await evaluateTripLog(tx, actor, parseTripLogCommand(input));
  return {
    command: {
      ...evaluation.command,
      userIds: evaluation.data.userIds,
      comment: evaluation.data.comment ?? '',
    },
    data: evaluation.data,
    issues: toDomainIssues(evaluation.issues),
    assumptions: [
      'Mätarställningar och sträckor anges i heltalskilometer.',
      'Priset avrundas till närmaste hundradel med halva steg uppåt.',
      'Utan bokad sträcka kräver sista siffror med flera möjliga varv en full mätarställning.',
    ],
    fingerprint: evaluation.snapshot,
    carIds: [evaluation.command.carId],
  };
}

export async function executeTrip(
  tx: Prisma.TransactionClient,
  actor: TripActorContext,
  input: Record<string, unknown>,
): Promise<CommandExecution> {
  const command = parseTripLogCommand(input);
  const evaluation = await evaluateTripLog(tx, actor, command);
  if (evaluation.issues.some(issue => issue.severity === 'blocker')) {
    throw new TripDomainError('TRIP_BLOCKED', 'Resan kräver kompletterande uppgifter.', 409);
  }
  const result = await persistEvaluatedTrip(tx, actor, evaluation);
  return {
    data: {
      ...result.evaluation.data,
      ...serializeTrip(result.trip),
      tripId: result.trip.id,
      bookingIds: result.evaluation.data.bookingIds,
    },
    resourceIds: [...new Set([result.trip.id, ...result.evaluation.data.bookingIds])],
    afterCommit: () => publishTripMutation(result, 'add'),
  };
}

type TripLogEvaluation = Awaited<ReturnType<typeof evaluateTripLog>>;

async function persistEvaluatedTrip(
  tx: Prisma.TransactionClient,
  actor: TripActorContext,
  evaluation: TripLogEvaluation,
) {
  const data = evaluation.data;
  if (data.odo === undefined || data.distance === undefined || data.cost === undefined) {
    throw new TripDomainError('TRIP_BLOCKED', 'Mätarställningen kunde inte fastställas.', 409);
  }
  const trip = await tx.trip.create({
    data: {
      carId: data.carId,
      odo: data.odo,
      distance: data.distance,
      cost: data.cost,
      comment: data.comment,
      byUserId: actor.userId,
      users: { create: data.userIds.map(userId => ({ userId })) },
    },
    include: { users: true },
  });
  await tx.car.update({ where: { id: data.carId }, data: { version: { increment: 1 } } });
  const parents = await tx.booking.findMany({ where: { id: { in: data.bookingIds } }, select: { parentId: true } });
  if (data.bookingIds.length) {
    const updated = await tx.booking.updateMany({
      where: { id: { in: data.bookingIds }, logged: null },
      data: { logged: trip.id },
    });
    if (updated.count !== data.bookingIds.length) throw new TripDomainError('ALREADY_LOGGED', 'Bokningen är redan loggad.', 409);
  }
  const parentIds = [...new Set(parents.map(parent => parent.parentId))];
  await touchBookingParents(tx, parentIds);
  return {
    trip,
    evaluation,
    parents: await tx.dateCarBooking.findMany({ where: { id: { in: parentIds } }, include: bookingInclude }),
  };
}

export function publishTripMutation(
  result: {
    trip: Parameters<typeof serializeTrip>[0];
    parents?: Prisma.DateCarBookingGetPayload<{ include: typeof bookingInclude }>[];
  },
  event: 'add' | 'update' | 'remove',
) {
  try {
    sendEvent('trips', event, event === 'remove' ? { id: result.trip.id } : serializeTrip(result.trip));
  } catch (error) {
    console.error('Trip committed but SSE notification failed', { tripId: result.trip.id, error });
  }
  for (const parent of result.parents ?? []) {
    try {
      publishBookingParent(parent, 'update', [result.trip.byUserId, ...result.trip.users.map(user => user.userId)]);
    } catch (error) {
      console.error('Trip committed but booking notification failed', { tripId: result.trip.id, parentId: parent.id, error });
    }
  }
}
