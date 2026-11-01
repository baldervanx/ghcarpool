import type { Prisma } from '../generated/prisma/client';
import type { ActorContext, CommandEvaluation, CommandExecution, DomainIssue } from '../domain/contracts';
import { DEFAULT_TIMEZONE, localClock } from '../domain/time';
import { allowsPastBookings } from '../lib/booking-policy';
import { bookingInclude, publishBookingParent, touchBookingParents } from '../lib/booking-events';
import { bookingIssue, lockBookingCars } from './booking-service';

export type BookingEditAction = 'change_car' | 'swap' | 'delete';

export interface BookingEditCommand {
  [key: string]: unknown;
  action: BookingEditAction;
  bookingId: string;
  carId?: string;
  otherBookingId?: string;
}

const editKeys = new Set(['action', 'bookingId', 'carId', 'otherBookingId']);
const actions = new Set<string>(['change_car', 'swap', 'delete']);
const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0 && value.length <= 100;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function validateBookingEditCommand(input: unknown): { command?: BookingEditCommand; issues: DomainIssue[] } {
  if (!isRecord(input)) return { issues: [bookingIssue('INVALID_COMMAND', 'blocker', 'Ogiltig bokningsändring.')] };
  const issues: DomainIssue[] = [];
  for (const key of Object.keys(input)) {
    if (!editKeys.has(key)) issues.push(bookingIssue('UNKNOWN_FIELD', 'blocker', 'Fältet stöds inte för bokningsändring.', {}, key));
  }
  const { action, bookingId, carId, otherBookingId } = input;
  if (typeof action !== 'string' || !actions.has(action)) {
    issues.push(bookingIssue('INVALID_INPUT', 'blocker', 'Välj åtgärden change_car, swap eller delete.', {}, 'action'));
  }
  if (!text(bookingId)) issues.push(bookingIssue('INVALID_INPUT', 'blocker', 'Ange en giltig bokning.', {}, 'bookingId'));
  if (action === 'change_car') {
    if (!text(carId)) issues.push(bookingIssue('INVALID_INPUT', 'blocker', 'Ange målbilen.', {}, 'carId'));
    if (otherBookingId !== undefined) issues.push(bookingIssue('UNKNOWN_FIELD', 'blocker', 'otherBookingId används bara vid swap.', {}, 'otherBookingId'));
  } else if (action === 'swap') {
    if (!text(otherBookingId) || otherBookingId === bookingId) {
      issues.push(bookingIssue('INVALID_INPUT', 'blocker', 'Ange den andra bokningen som ska bytas.', {}, 'otherBookingId'));
    }
    if (carId !== undefined) issues.push(bookingIssue('UNKNOWN_FIELD', 'blocker', 'carId används bara vid change_car.', {}, 'carId'));
  } else if (action === 'delete') {
    if (carId !== undefined) issues.push(bookingIssue('UNKNOWN_FIELD', 'blocker', 'carId används inte vid delete.', {}, 'carId'));
    if (otherBookingId !== undefined) issues.push(bookingIssue('UNKNOWN_FIELD', 'blocker', 'otherBookingId används inte vid delete.', {}, 'otherBookingId'));
  }
  if (issues.length) return { issues };
  return {
    command: {
      action: action as BookingEditAction,
      bookingId: bookingId as string,
      ...(carId !== undefined ? { carId: carId as string } : {}),
      ...(otherBookingId !== undefined ? { otherBookingId: otherBookingId as string } : {}),
    },
    issues,
  };
}

async function loadBookingEditState(tx: Prisma.TransactionClient, command: BookingEditCommand) {
  const subject = await tx.booking.findUnique({
    where: { id: command.bookingId }, include: { parent: true, users: true, recurrence: true },
  });
  const other = command.action === 'swap' && command.otherBookingId
    ? await tx.booking.findUnique({ where: { id: command.otherBookingId }, include: { parent: true, users: true, recurrence: true } })
    : null;
  return { subject, other };
}

type EditBooking = NonNullable<Awaited<ReturnType<typeof loadBookingEditState>>['subject']>;

// Mirrors the web app: only the owner or an admin may change a booking, logged bookings are fixed,
// and recurring/series bookings are handled in the web app.
function bookingEditIssues(booking: EditBooking | null, field: string, actor: ActorContext, today: string, allowPast: boolean) {
  if (!booking) return [bookingIssue('BOOKING_NOT_FOUND', 'blocker', 'Bokningen hittades inte.', {}, field)];
  const issues: DomainIssue[] = [];
  if (booking.recurrence) issues.push(bookingIssue('WEB_ONLY_OPERATION', 'blocker', 'Serier och ändringar hanteras i webbappen.', {}, field));
  if (booking.logged) issues.push(bookingIssue('BOOKING_LOGGED', 'blocker', 'Loggad bokning kan inte ändras eller tas bort.', {}, field));
  if (!actor.isAdmin && booking.byUserId !== actor.userId) {
    issues.push(bookingIssue('FORBIDDEN', 'blocker', 'Endast bokningens skapare eller en administratör kan ändra bokningen.', {}, field));
  }
  if (!allowPast && booking.parent.date < today) {
    issues.push(bookingIssue('PAST_DATE', 'blocker', 'Bokningar före dagens datum kan inte ändras.', {}, field));
  }
  return issues;
}

function overlapsTime(a: { startTime: number; endTime: number }, b: { startTime: number; endTime: number }) {
  return a.startTime < b.endTime && a.endTime > b.startTime;
}

function invalidEvaluation(issues: DomainIssue[]): CommandEvaluation {
  return { command: {}, issues, data: null, fingerprint: {}, carIds: [], assumptions: [] };
}

export async function evaluateBookingEdit(
  tx: Prisma.TransactionClient,
  actor: ActorContext,
  input: Record<string, unknown>,
): Promise<CommandEvaluation> {
  const validation = validateBookingEditCommand(input);
  if (!validation.command) return invalidEvaluation(validation.issues);
  const command = validation.command;
  const issues = [...validation.issues];

  // Read once to learn which cars are involved, lock them, then read the state under lock.
  const first = await loadBookingEditState(tx, command);
  const candidateCarIds = [...new Set([first.subject?.parent.carId, first.other?.parent.carId, command.carId]
    .filter((id): id is string => typeof id === 'string'))].sort();
  const existing = candidateCarIds.length
    ? await tx.car.findMany({ where: { id: { in: candidateCarIds } }, select: { id: true } })
    : [];
  await lockBookingCars(tx, existing.map(car => car.id));
  const { subject, other } = await loadBookingEditState(tx, command);
  const cars = await tx.car.findMany({ where: { id: { in: candidateCarIds } }, orderBy: { id: 'asc' } });
  const carById = new Map(cars.map(car => [car.id, car]));
  const dates = [...new Set([subject?.parent.date, other?.parent.date].filter((date): date is string => Boolean(date)))];
  const carBookings = dates.length && candidateCarIds.length
    ? await tx.booking.findMany({
      where: { parent: { carId: { in: candidateCarIds }, date: { in: dates } } },
      include: { parent: true, users: true },
      orderBy: [{ id: 'asc' }],
    })
    : [];

  const settings = await tx.settings.findUnique({ where: { id: 'main' } });
  const timezone = settings?.timezone || DEFAULT_TIMEZONE;
  const today = localClock(new Date(), timezone).date;
  const allowPast = allowsPastBookings();

  issues.push(...bookingEditIssues(subject ?? null, 'bookingId', actor, today, allowPast));
  if (command.action === 'swap') {
    issues.push(...bookingEditIssues(other ?? null, 'otherBookingId', actor, today, allowPast));
  }

  const conflicts = (carId: string, date: string, time: { startTime: number; endTime: number }, excludeId: string) =>
    carBookings.some(booking => booking.parent.carId === carId && booking.parent.date === date
      && booking.id !== excludeId && overlapsTime(booking, time));

  if (command.action === 'change_car' && subject) {
    const target = command.carId ? carById.get(command.carId) : undefined;
    if (!target) {
      issues.push(bookingIssue('CAR_NOT_FOUND', 'blocker', 'Bilen hittades inte.', {}, 'carId'));
    } else {
      if (!target.active) issues.push(bookingIssue('CAR_INACTIVE', 'blocker', 'Bilen är inte aktiv.', {}, 'carId'));
      if (target.id === subject.parent.carId) {
        issues.push(bookingIssue('INVALID_INPUT', 'blocker', 'Bokningen ligger redan på den valda bilen.', {}, 'carId'));
      } else if (conflicts(target.id, subject.parent.date, subject, subject.id)) {
        issues.push(bookingIssue('BOOKING_OVERLAP', 'blocker', 'Tiden krockar med en befintlig bokning på målbilen.', { bookingId: subject.id }, 'carId'));
      }
    }
  }

  if (command.action === 'swap' && subject && other) {
    if (subject.parent.carId === other.parent.carId) {
      issues.push(bookingIssue('INVALID_INPUT', 'blocker', 'Bokningarna ligger redan på samma bil.', {}, 'otherBookingId'));
    }
    for (const car of [carById.get(subject.parent.carId), carById.get(other.parent.carId)]) {
      if (car && !car.active) issues.push(bookingIssue('CAR_INACTIVE', 'blocker', 'Bilen är inte aktiv.'));
    }
    if (subject.parent.carId !== other.parent.carId) {
      if (conflicts(other.parent.carId, subject.parent.date, subject, other.id)) {
        issues.push(bookingIssue('BOOKING_OVERLAP', 'blocker', 'Tiden krockar med en befintlig bokning på bilen efter bytet.', { bookingId: subject.id }, 'otherBookingId'));
      }
      if (conflicts(subject.parent.carId, other.parent.date, other, subject.id)) {
        issues.push(bookingIssue('BOOKING_OVERLAP', 'blocker', 'Tiden krockar med en befintlig bokning på bilen efter bytet.', { bookingId: other.id }, 'otherBookingId'));
      }
    }
  }

  const carName = (carId: string) => carById.get(carId)?.name ?? null;
  const changes = command.action === 'delete' && subject
    ? [{ bookingId: subject.id, date: subject.parent.date, startTime: subject.startTime, endTime: subject.endTime,
      fromCarId: subject.parent.carId, fromCarName: carName(subject.parent.carId), toCarId: null, toCarName: null }]
    : command.action === 'change_car' && subject
      ? [{ bookingId: subject.id, date: subject.parent.date, startTime: subject.startTime, endTime: subject.endTime,
        fromCarId: subject.parent.carId, fromCarName: carName(subject.parent.carId),
        toCarId: command.carId ?? null, toCarName: command.carId ? carName(command.carId) : null }]
      : command.action === 'swap' && subject && other
        ? [
          { bookingId: subject.id, date: subject.parent.date, startTime: subject.startTime, endTime: subject.endTime,
            fromCarId: subject.parent.carId, fromCarName: carName(subject.parent.carId),
            toCarId: other.parent.carId, toCarName: carName(other.parent.carId) },
          { bookingId: other.id, date: other.parent.date, startTime: other.startTime, endTime: other.endTime,
            fromCarId: other.parent.carId, fromCarName: carName(other.parent.carId),
            toCarId: subject.parent.carId, toCarName: carName(subject.parent.carId) },
        ]
        : [];

  const assumptions = command.action === 'delete'
    ? ['Bokningen tas bort permanent.']
    : ['Datum och tider behålls; endast bilen ändras.'];
  const dependencies = {
    cars: cars.map(car => ({ id: car.id, version: car.version, active: car.active })),
    bookings: carBookings.map(booking => ({
      id: booking.id,
      carId: booking.parent.carId,
      date: booking.parent.date,
      start: booking.startTime,
      end: booking.endTime,
      logged: booking.logged,
      owner: booking.byUserId,
      users: booking.users.map(user => user.userId).sort(),
      recurrenceId: booking.recurrenceId,
    })),
  };

  return {
    command,
    issues,
    fingerprint: dependencies,
    carIds: cars.map(car => car.id),
    data: { action: command.action, bookingId: command.bookingId, changes },
    assumptions,
  };
}

async function moveBooking(tx: Prisma.TransactionClient, bookingId: string, carId: string, date: string): Promise<string> {
  const parent = await tx.dateCarBooking.upsert({
    where: { date_carId: { date, carId } },
    create: { date, carId },
    update: {},
  });
  await tx.booking.update({ where: { id: bookingId }, data: { parentId: parent.id } });
  return parent.id;
}

export async function executeBookingEdit(
  tx: Prisma.TransactionClient,
  actor: ActorContext,
  input: Record<string, unknown>,
): Promise<CommandExecution> {
  const validation = validateBookingEditCommand(input);
  if (!validation.command) throw Object.assign(new Error('Ogiltigt bokningsändringskommando'), { httpStatus: 400 });
  const command = validation.command;
  const { subject, other } = await loadBookingEditState(tx, command);
  if (!subject || (command.action === 'swap' && !other)) {
    throw Object.assign(new Error('Bokningen hittades inte'), { httpStatus: 404 });
  }
  const affectedUserIds = new Set([actor.userId]);
  for (const booking of [subject, other]) {
    if (!booking) continue;
    affectedUserIds.add(booking.byUserId);
    for (const user of booking.users) affectedUserIds.add(user.userId);
  }

  const carIds = new Set([subject.parent.carId]);
  const parentIds = [subject.parentId];
  if (command.action === 'delete') {
    await tx.booking.delete({ where: { id: subject.id } });
  } else if (command.action === 'change_car') {
    carIds.add(command.carId!);
    parentIds.push(await moveBooking(tx, subject.id, command.carId!, subject.parent.date));
  } else {
    carIds.add(other!.parent.carId);
    parentIds.push(other!.parentId);
    parentIds.push(await moveBooking(tx, subject.id, other!.parent.carId, subject.parent.date));
    parentIds.push(await moveBooking(tx, other!.id, subject.parent.carId, other!.parent.date));
  }

  const uniqueParentIds = [...new Set(parentIds)];
  await tx.car.updateMany({ where: { id: { in: [...carIds] } }, data: { version: { increment: 1 } } });
  await touchBookingParents(tx, uniqueParentIds);
  const updatedParents = await tx.dateCarBooking.findMany({ where: { id: { in: uniqueParentIds } }, include: bookingInclude });
  return {
    data: {
      action: command.action,
      bookingId: command.bookingId,
      ...(command.carId !== undefined ? { carId: command.carId } : {}),
      ...(other ? { otherBookingId: other.id } : {}),
    },
    resourceIds: [...new Set([subject.id, ...(other ? [other.id] : []), ...uniqueParentIds])],
    afterCommit: () => {
      for (const parent of updatedParents) publishBookingParent(parent, 'update', [...affectedUserIds]);
    },
  };
}
