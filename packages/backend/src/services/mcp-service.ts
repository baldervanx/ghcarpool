import prisma from '../db/prisma';
import type { Prisma } from '../generated/prisma/client';
import type { ActorContext, DomainResult } from '../domain/contracts';
import { domainIssue } from '../domain/contracts';
import { DEFAULT_TIMEZONE, localClock } from '../domain/time';
import { applicationResult, canonicalResult, commitPreview, createPreview, getOperationResult } from './operation-service';
import { availabilityInterval, boundedDateRange, freeIntervals, normalizedName, resolveCar } from './booking-context';
import { getTripLoggingContext } from './trip-service';
import { isRecord } from './operation-codec';

function missing(message: string, field: string): DomainResult {
  return applicationResult('needs_input', null, [domainIssue('MISSING_INPUT', message, 'Ange uppgiften och försök igen.', 'blocker', field)]);
}

async function context(tx: Prisma.TransactionClient, actor: ActorContext) {
  const settings = await tx.settings.findUnique({ where: { id: 'main' } });
  const timezone = settings?.timezone ?? DEFAULT_TIMEZONE;
  const user = await tx.user.findUniqueOrThrow({
    where: { id: actor.userId }, select: { id: true, name: true, shortName: true, active: true },
  });
  return applicationResult('ready', {
    user: { id: user.id, name: user.name, shortName: user.shortName },
    serverTime: new Date().toISOString(), localDate: localClock(new Date(), timezone).date, timezone,
    locale: 'sv', supportedLocales: ['sv'],
    grantedPermissions: actor.permissions,
    units: { odometer: 'integer_km', distance: 'round_trip_km', time: 'minutes_from_local_midnight' },
    supportedOperations: ['availability', 'single_day_booking', 'multi_day_booking', 'booking_edit', 'trip_logging', 'operation_recovery'],
    unsupportedOperations: ['recurring_creation', 'recurring_edit', 'administration'],
    policy: {
      previewIsReservation: false,
      consent: 'Required warning IDs must only be acknowledged after actual user approval, including by voice.',
      writesRequireEnabledTransportAndGrantedScopes: true,
      costRounding: 'half_up_to_hundredths', maximumTripDistanceKm: 9999,
    },
  }, [], [], timezone);
}

async function myBookings(tx: Prisma.TransactionClient, actor: ActorContext, args: Record<string, unknown>) {
  const settings = await tx.settings.findUnique({ where: { id: 'main' } });
  const timezone = settings?.timezone ?? DEFAULT_TIMEZONE;
  const range = boundedDateRange(args.startDate, args.endDate);
  if (!range) return missing('Ange ett giltigt datumintervall på högst 366 dagar.', 'startDate');
  let carId: string | undefined;
  if (args.carId !== undefined || args.carQuery !== undefined) {
    const resolved = await resolveCar(tx, args.carId ?? args.carQuery);
    if (!resolved.car) return applicationResult('needs_input', { options: resolved.options }, resolved.issues);
    carId = resolved.car.id;
  }
  const entries = await tx.booking.findMany({
    where: {
      parent: { date: { gte: range.startDate, lte: range.endDate }, ...(carId ? { carId } : {}) },
      OR: [{ users: { some: { userId: actor.userId } } }, { byUserId: actor.userId }],
    },
    include: { parent: { include: { car: true } }, users: true, destination: true, recurrence: true },
    orderBy: [{ parent: { date: 'asc' } }, { startTime: 'asc' }, { id: 'asc' }], take: 201,
  });
  if (entries.length > 200) return applicationResult('needs_input', null, [domainIssue('SEARCH_LIMIT',
    'Datumintervallet ger fler än 200 bokningar.', 'Välj ett kortare datumintervall.')]);
  return applicationResult('ready', {
    ...range, bookings: entries.map(entry => ({
      id: entry.id, parentId: entry.parentId, carId: entry.parent.carId, carName: entry.parent.car.name,
      date: entry.parent.date, startTime: entry.startTime, endTime: entry.endTime, distance: entry.distance,
      destination: entry.destination ? { id: entry.destination.id, name: entry.destination.name } : null,
      userIds: entry.users.map(user => user.userId), loggedTripId: entry.logged, recurrence: entry.recurrence,
    })),
  }, [], [], timezone);
}

async function resolveDestination(tx: Prisma.TransactionClient, args: Record<string, unknown>): Promise<{
  destinationId?: string; distance?: number; result?: DomainResult;
}> {
  const distance = args.distance;
  if (distance !== undefined && (typeof distance !== 'number' || !Number.isSafeInteger(distance) || distance < 0)) {
    return { result: missing('Ange total tur-och-retur-distans som ett icke-negativt heltal.', 'distance') };
  }
  if ([args.destinationId, args.destinationQuery, args.newDestination].filter(value => value !== undefined).length > 1) {
    return { result: missing('Välj exakt en befintlig eller ny destination.', 'destinationId') };
  }
  if (args.newDestination !== undefined) {
    const destination = args.newDestination;
    if (!isRecord(destination) || typeof destination.name !== 'string' || !destination.name.trim()
      || typeof destination.distance !== 'number' || !Number.isSafeInteger(destination.distance) || destination.distance < 0) {
      return { result: missing('En ny destination kräver namn och total tur-och-retur-distans.', 'newDestination') };
    }
    if (distance !== undefined && distance !== destination.distance) {
      return { result: missing('Uppgifterna om den nya destinationens distans motsäger varandra.', 'newDestination') };
    }
    return { distance: destination.distance };
  }
  if (args.destinationId === undefined && args.destinationQuery === undefined) return {
    ...(typeof distance === 'number' ? { distance } : {}),
  };
  const query = args.destinationId ?? args.destinationQuery;
  if (typeof query !== 'string' || !query.trim() || query.length > 200) return {
    result: missing('Ange destinationens namn eller ID.', 'destinationId'),
  };
  const destinations = await tx.destination.findMany({
    ...(args.destinationId !== undefined ? { where: { id: query } } : {}),
    orderBy: { id: 'asc' }, take: 201,
  });
  if (destinations.length > 200) return { result: missing('Använd ett exakt destinations-ID för denna sökning.', 'destinationId') };
  const normalized = normalizedName(query);
  const matches = args.destinationId !== undefined ? destinations : destinations.filter(destination =>
    [destination.name, destination.shortName].filter(Boolean).some(name => normalizedName(name) === normalized));
  if (matches.length !== 1) return { result: applicationResult('needs_input', {
    options: (matches.length ? matches : destinations.filter(destination => normalizedName(destination.name).includes(normalized)))
      .slice(0, 10).map(destination => ({ id: destination.id, name: destination.name, distance: destination.distance })),
  }, [domainIssue(matches.length ? 'AMBIGUOUS_DESTINATION' : 'UNKNOWN_DESTINATION',
    matches.length ? 'Flera destinationer matchar.' : 'Destinationen hittades inte.',
    'Välj ett destinations-ID eller ange en uttrycklig ny destination med namn och total distans.', 'blocker', 'destinationId')]) };
  const destination = matches[0];
  return {
    destinationId: destination.id,
    ...(typeof distance === 'number' ? { distance } : destination.distance !== null ? { distance: destination.distance } : {}),
  };
}

async function availability(tx: Prisma.TransactionClient, args: Record<string, unknown>) {
  const settings = await tx.settings.findUnique({ where: { id: 'main' } });
  const timezone = settings?.timezone ?? DEFAULT_TIMEZONE;
  const interval = availabilityInterval(args, timezone);
  if (interval.issues.length) return applicationResult('needs_input', null, interval.issues);
  const { date, interval: requested } = interval;
  const destination = await resolveDestination(tx, args);
  if (destination.result) return destination.result;
  let selectedCarId: string | undefined;
  if (args.carId !== undefined || args.carQuery !== undefined) {
    const resolved = await resolveCar(tx, args.carId ?? args.carQuery);
    if (!resolved.car) return applicationResult('needs_input', { options: resolved.options }, resolved.issues);
    selectedCarId = resolved.car.id;
  }
  const cars = await tx.car.findMany({
    where: selectedCarId ? { id: selectedCarId } : {},
    orderBy: [{ order: 'asc' }, { id: 'asc' }], take: 101,
    include: { dateCarBookings: { where: { date }, include: { bookings: true } } },
  });
  if (cars.length > 100) return applicationResult('needs_input', null, [domainIssue('SEARCH_LIMIT',
    'Sökningen omfattar fler än 100 bilar.', 'Välj ett bilnamn eller bil-ID.')]);
  const candidates = cars.map(car => {
    const intervals = freeIntervals(car.dateCarBookings.flatMap(parent => parent.bookings), requested.startTime, requested.endTime);
    const timeAvailability = intervals.length === 1 && intervals[0].startTime === requested.startTime
      && intervals[0].endTime === requested.endTime ? 'fully_available'
      : intervals.length ? 'partially_available' : 'unavailable';
    return { id: car.id, name: car.name, order: car.order, timeAvailability, freeIntervals: intervals, active: car.active };
  });
  return applicationResult('ready', {
    date, ...requested, cars: candidates,
    ...(destination.distance !== undefined ? { distance: destination.distance } : {}),
  }, [], interval.assumptions, timezone);
}

async function resolveToolCar(tx: Prisma.TransactionClient, args: Record<string, unknown>) {
  let query = args.carId ?? args.carQuery;
  if (query === undefined && typeof args.bookingId === 'string') {
    const booking = await tx.booking.findUnique({ where: { id: args.bookingId }, include: { parent: true } });
    query = booking?.parent.carId;
  }
  return resolveCar(tx, query);
}

const bookingCommandKeys = ['date', 'startDate', 'endDate', 'startTime', 'endTime', 'comment', 'userIds'] as const;
const tripCommandKeys = ['odo', 'finalDigits', 'comment', 'userIds'] as const;

async function prepareBookingEdit(actor: ActorContext, args: Record<string, unknown>) {
  const prepared = await prisma.$transaction(async tx => {
    const command: Record<string, unknown> = { action: args.action, bookingId: args.bookingId };
    if (args.otherBookingId !== undefined) command.otherBookingId = args.otherBookingId;
    if (args.action === 'change_car') {
      const resolved = await resolveCar(tx, args.carId ?? args.carQuery);
      if (!resolved.car) return { result: applicationResult('needs_input', { options: resolved.options }, resolved.issues) };
      command.carId = resolved.car.id;
    }
    return { command };
  }, { isolationLevel: 'RepeatableRead' });
  if (prepared.result) return prepared.result;
  return createPreview(actor, 'booking_edit', prepared.command!);
}

async function preparePreview(actor: ActorContext, kind: 'booking' | 'trip', args: Record<string, unknown>) {
  const prepared = await prisma.$transaction(async tx => {
    const resolved = await resolveToolCar(tx, args);
    if (!resolved.car) return { result: applicationResult('needs_input', { options: resolved.options }, resolved.issues) };
    const command: Record<string, unknown> = { carId: resolved.car.id };
    if (kind === 'booking') {
      for (const key of bookingCommandKeys) if (args[key] !== undefined) command[key] = args[key];
      const destination = await resolveDestination(tx, args);
      if (destination.result) return { result: destination.result };
      if (destination.destinationId) command.destinationId = destination.destinationId;
      if (destination.distance !== undefined) command.distance = destination.distance;
      if (isRecord(args.newDestination)) {
        command.newDestination = { name: args.newDestination.name, distance: args.newDestination.distance };
      }
    } else {
      for (const key of tripCommandKeys) if (args[key] !== undefined) command[key] = args[key];
      const logging = await getTripLoggingContext(tx, actor, resolved.car.id,
        typeof args.bookingId === 'string' ? args.bookingId : undefined);
      if (args.unlinked === true && args.bookingId !== undefined) return {
        result: missing('Välj antingen en bokning eller uttrycklig obokad resa.', 'bookingId'),
      };
      if (typeof args.bookingId === 'string') command.bookingId = args.bookingId;
      else if (args.unlinked !== true) {
        if (logging.eligibleBookings.length !== 1) return {
          result: applicationResult('needs_input', logging, [domainIssue('BOOKING_CHOICE_REQUIRED',
            logging.eligibleBookings.length ? 'Flera bokningar kan loggas.' : 'Ingen entydig bokning hittades.',
            'Välj boknings-ID eller ange uttryckligen unlinked=true för en obokad resa.', 'blocker', 'bookingId')]),
        };
        command.bookingId = logging.eligibleBookings[0].id;
      }
    }
    return { command };
  }, { isolationLevel: 'RepeatableRead' });
  if (prepared.result) return prepared.result;
  return createPreview(actor, kind, prepared.command!);
}

async function executeTool(
  actor: ActorContext, name: string, args: Record<string, unknown>,
): Promise<DomainResult> {
  const user = await prisma.user.findUnique({ where: { id: actor.userId }, select: { active: true, isAdmin: true } });
  if (!user?.active) return applicationResult('rejected', null, [
    domainIssue('FORBIDDEN', 'Kontot är inte aktivt.', 'Kontakta administratören.'),
  ]);
  const currentActor = { ...actor, isAdmin: user.isAdmin };
  if (name === 'preview_booking') return preparePreview(currentActor, 'booking', args);
  if (name === 'preview_trip_log') return preparePreview(currentActor, 'trip', args);
  if (name === 'preview_booking_edit') return prepareBookingEdit(currentActor, args);
  if (name === 'commit_booking' || name === 'commit_trip_log' || name === 'commit_booking_edit') {
    if (typeof args.previewId !== 'string' || typeof args.idempotencyKey !== 'string'
      || !Array.isArray(args.acknowledgementIds)
      || !args.acknowledgementIds.every((id): id is string => typeof id === 'string')) {
      return missing('Ange förhandsgranskning, kvittensnyckel och godkända varningar.', 'previewId');
    }
    const kind = name === 'commit_booking' ? 'booking' : name === 'commit_trip_log' ? 'trip' : 'booking_edit';
    return commitPreview(currentActor, kind, args.previewId, args.idempotencyKey, args.acknowledgementIds);
  }
  if (!actor.permissions.includes('carpool:read')) return applicationResult('rejected', null, [
    domainIssue('INSUFFICIENT_SCOPE', 'Läsbehörighet saknas.', 'Begär carpool:read från tokenutfärdaren.'),
  ]);
  if (name === 'get_operation_result') return getOperationResult(currentActor, {
    operationId: typeof args.operationId === 'string' ? args.operationId : undefined,
    idempotencyKey: typeof args.idempotencyKey === 'string' ? args.idempotencyKey : undefined,
  });
  return prisma.$transaction(async tx => {
    switch (name) {
      case 'get_booking_context': return context(tx, currentActor);
      case 'get_my_bookings': return myBookings(tx, currentActor, args);
      case 'find_available_cars': return availability(tx, args);
      case 'get_trip_logging_context': {
        const resolved = await resolveToolCar(tx, args);
        if (!resolved.car) return applicationResult('needs_input', { options: resolved.options }, resolved.issues);
        const settings = await tx.settings.findUnique({ where: { id: 'main' } });
        const logging = await getTripLoggingContext(tx, currentActor, resolved.car.id,
          typeof args.bookingId === 'string' ? args.bookingId : undefined);
        return applicationResult('ready', logging, logging.issues.map(issue => ({
          ...issue, parameters: Object.fromEntries(Object.entries(issue.parameters)
            .map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value])),
        })), [], settings?.timezone ?? DEFAULT_TIMEZONE);
      }
      default: return applicationResult('rejected', null, [domainIssue('UNSUPPORTED_OPERATION',
        'Åtgärden stöds inte av denna MCP-version.', 'Använd webbappen för serieändringar, byten och administration.')]);
    }
  }, { isolationLevel: 'RepeatableRead' });
}

export async function executeApplicationTool(
  actor: ActorContext, name: string, args: Record<string, unknown>,
): Promise<DomainResult> {
  const started = performance.now();
  try {
    const result = canonicalResult(await executeTool(actor, name, args));
    console.info('[application tool]', {
      tool: ['get_booking_context', 'find_available_cars', 'get_my_bookings', 'preview_booking', 'commit_booking',
        'preview_booking_edit', 'commit_booking_edit',
        'get_trip_logging_context', 'preview_trip_log', 'commit_trip_log', 'get_operation_result'].includes(name) ? name : 'unsupported',
      durationMs: Math.round(performance.now() - started), status: result.status,
      issueCodes: result.issues.map(issue => issue.code),
    });
    return result;
  } catch (error) {
    if (error instanceof Error && 'httpStatus' in error && typeof error.httpStatus === 'number'
      && error.httpStatus >= 400 && error.httpStatus < 500) {
      const code = 'code' in error && typeof error.code === 'string' ? error.code : 'COMMAND_REJECTED';
      return applicationResult(error.httpStatus === 400 ? 'needs_input' : 'rejected', null, [
        domainIssue(code, error.message, 'Rätta uppgifterna och försök igen.'),
      ]);
    }
    throw error;
  }
}
