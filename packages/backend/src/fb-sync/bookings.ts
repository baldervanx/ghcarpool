import { z } from 'zod';
import prisma from '../db/prisma';
import { bookingInclude, publishBookingParent } from '../lib/booking-events';
import { serializeDateCarBooking } from '../lib/serializers';
import { isCalendarDate } from '../lib/recurrence';
import { sendEvent } from '../lib/sse';
import { startOfLocalDate, syncCalendar, syncCutoff, type SyncScope } from './calendar';
import type { Prisma } from '../generated/prisma/client';
import { ImportError, reference, sourceDate, type SourceDocument } from './source';

export { importErrorDetails, type SourceDocument } from './source';

const record = z.record(z.string(), z.unknown());

function parseDocument(doc: SourceDocument) {
  const raw = record.safeParse(doc.data);
  if (!raw.success || !isCalendarDate(raw.data.date)) throw new ImportError('INVALID_DATE', doc.id);
  const carId = reference(raw.data.car, 'cars');
  if (!carId) throw new ImportError('INVALID_CAR', doc.id);
  const rawBookings = raw.data.bookings ?? [];
  if (!Array.isArray(rawBookings) && !record.safeParse(rawBookings).success) {
    throw new ImportError('INVALID_BOOKINGS', doc.id);
  }
  const entries = Array.isArray(rawBookings) ? rawBookings : Object.values(rawBookings);
  const bookings = entries.map(value => {
    const parsed = z.object({
      id: z.string().min(1),
      startTime: z.number().int().min(0).max(1440),
      endTime: z.number().int().min(0).max(1440),
      distance: z.number().int().nonnegative().optional(),
      comment: z.string().optional().nullable(),
      byUser: z.unknown(),
      users: z.array(z.unknown()).optional(),
      destination: z.unknown().optional(),
      recurrenceId: z.unknown().optional(),
      logged: z.unknown().optional(),
    }).safeParse(value);
    if (!parsed.success || parsed.data.startTime >= parsed.data.endTime) {
      throw new ImportError('INVALID_BOOKING', doc.id);
    }
    const b = parsed.data;
    const byUserId = reference(b.byUser, 'users');
    const userIds = (b.users ?? []).map(user => reference(user, 'users'));
    if (!byUserId || userIds.some(id => !id)) throw new ImportError('INVALID_USER', doc.id);
    const validUserIds = userIds.filter((id): id is string => id !== null);
    const recurrenceId = reference(b.recurrenceId, 'recurrence');
    const logged = reference(b.logged, 'trips');
    if ((b.recurrenceId != null && b.recurrenceId !== '' && !recurrenceId)
      || (b.logged != null && b.logged !== '' && !logged)) {
      throw new ImportError('INVALID_LINK', doc.id);
    }
    return {
      id: b.id, startTime: b.startTime, endTime: b.endTime, distance: b.distance ?? 0,
      comment: b.comment ?? null, byUserId, userIds: [...new Set(validUserIds.length ? validUserIds : [byUserId])],
      recurrenceId, logged, destination: b.destination,
    };
  });
  if (new Set(bookings.map(booking => booking.id)).size !== bookings.length) {
    throw new ImportError('DUPLICATE_BOOKING', doc.id);
  }
  return { id: doc.id, date: raw.data.date, carId, bookings, createTime: sourceDate(doc.createTime) };
}

export async function importBookingSnapshot(
  projectId: string,
  documents: SourceDocument[],
  sourceRecurrenceIds?: ReadonlySet<string>,
  invalidRecurrenceIds?: ReadonlySet<string>,
  invalidTripIds?: ReadonlySet<string>,
  sourceTripIds?: ReadonlySet<string>,
  requireSourceConfirmation = false,
  timezone?: string,
  scope: SyncScope = 'initial',
  diagnostics?: { traceId: string; publishedParents: Map<string, string> },
): Promise<void> {
  const started = performance.now();
  const settings = await prisma.settings.findUnique({ where: { id: 'main' }, select: { timezone: true } });
  const zone = timezone ?? settings?.timezone;
  const { today, timezone: resolvedTimezone } = syncCalendar(zone);
  const cutoff = syncCutoff(zone, scope);
  const parsed = documents.filter(doc => {
    const raw = record.safeParse(doc.data);
    return !raw.success || !isCalendarDate(raw.data.date) || raw.data.date >= cutoff;
  }).map(parseDocument);
  const groups = new Map<string, typeof parsed>();
  for (const source of parsed) {
    const key = `${source.date}:${source.carId}`;
    groups.set(key, [...(groups.get(key) ?? []), source]);
  }
  const sources: typeof parsed = [];
  const historicalDuplicates = new Set<string>();
  for (const [key, group] of groups) {
    if (group.length === 1) {
      sources.push(group[0]);
      continue;
    }
    if (group[0].date >= today || group.some(source => source.bookings.length !== 1 || !source.createTime)) {
      throw new ImportError('DUPLICATE_IDENTITY', 'snapshot');
    }
    const ordered = [...group].sort((a, b) => b.createTime!.getTime() - a.createTime!.getTime());
    const winner = ordered[0];
    if (ordered.some((source, i) => i > 0 && (
      source.createTime!.getTime() === ordered[i - 1].createTime!.getTime()
      || source.bookings[0].startTime >= winner.bookings[0].endTime
      || winner.bookings[0].startTime >= source.bookings[0].endTime
    ))) throw new ImportError('DUPLICATE_IDENTITY', 'snapshot');
    historicalDuplicates.add(key);
    sources.push(winner);
  }
  if (new Set(sources.flatMap(source => source.bookings.map(booking => booking.id))).size
      !== sources.reduce((sum, source) => sum + source.bookings.length, 0)) {
    throw new ImportError('DUPLICATE_IDENTITY', 'snapshot');
  }
  const transactionStarted = performance.now();
  const result = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('firebase-booking-import', 0))`;
    const mappings = await tx.firebaseSyncBookingDocument.findMany({ where: { projectId } });
    const mappedIds = new Set(mappings.map(mapping => mapping.parentId));
    const sourceIds = new Set(sources.map(source => source.id));
    const deleted = await tx.dateCarBooking.findMany({
      where: {
        id: { in: mappings.filter(mapping => !sourceIds.has(mapping.id)).map(mapping => mapping.parentId) },
        date: { gte: cutoff },
      },
      select: { id: true, date: true, carId: true },
    });
    const parsedIds = new Set(parsed.map(source => source.id));
    const replacedIds = deleted.filter(parent => {
      const group = groups.get(`${parent.date}:${parent.carId}`);
      return parent.date < today && group
        && (group.some(source => source.id === parent.id) || !parsedIds.has(parent.id));
    }).map(parent => parent.id);
    await tx.firebaseSyncBookingDocument.deleteMany({ where: { projectId, parentId: { in: replacedIds } } });
    await tx.dateCarBooking.deleteMany({ where: { id: { in: replacedIds } } });
    const cars = new Set((await tx.car.findMany({
      where: { id: { in: [...new Set(sources.map(source => source.carId))] } }, select: { id: true },
    })).map(car => car.id));
    const parents = await tx.dateCarBooking.findMany({
      where: { OR: [
        { id: { in: sources.map(source => source.id) } },
        { carId: { in: [...cars] }, date: { in: [...new Set(sources.map(source => source.date))] } },
      ] },
    });
    const parentsById = new Map(parents.map(parent => [parent.id, parent]));
    const parentsByDate = new Map(parents.map(parent => [`${parent.date}:${parent.carId}`, parent]));
    const newParents: Prisma.DateCarBookingCreateManyInput[] = [];
    for (const source of sources) {
      if (!cars.has(source.carId)) {
        throw new ImportError('UNKNOWN_CAR', source.id);
      }
      const byDate = parentsByDate.get(`${source.date}:${source.carId}`);
      if (byDate && byDate.id !== source.id) throw new ImportError('PARENT_ID_CONFLICT', source.id);
      const byId = parentsById.get(source.id);
      if (byId && (byId.date !== source.date || byId.carId !== source.carId)) {
        throw new ImportError('PARENT_ID_CONFLICT', source.id);
      }
      if (byId && !mappedIds.has(byId.id)) throw new ImportError('UNMANAGED_PARENT', source.id);
      if (!byId) newParents.push({ id: source.id, date: source.date, carId: source.carId });
      mappedIds.add(source.id);
    }
    await tx.dateCarBooking.createMany({ data: newParents });
    await tx.dateCarBooking.updateMany({
      where: { id: { in: sources.filter(source => parentsById.has(source.id)).map(source => source.id) } },
      data: { updatedAt: new Date() },
    });
    const mappingIds = new Set(mappings.map(mapping => mapping.id));
    await tx.firebaseSyncBookingDocument.createMany({
      data: sources.filter(source => !mappingIds.has(source.id))
        .map(source => ({ projectId, id: source.id, parentId: source.id })),
    });

    const allBookings = sources.flatMap(source => source.bookings);
    const bookingIds = allBookings.map(booking => booking.id);
    const existingBookings = await tx.booking.findMany({
      where: { id: { in: bookingIds } }, include: { users: true },
    });
    const bookingsById = new Map(existingBookings.map(booking => [booking.id, booking]));
    const userIds = [...new Set(allBookings.flatMap(booking => [booking.byUserId, ...booking.userIds]))];
    const knownUsers = new Set((await tx.user.findMany({
      where: { id: { in: userIds } }, select: { id: true },
    })).map(user => user.id));
    const recurrenceIds = [...new Set(allBookings.flatMap(booking => booking.recurrenceId ? [booking.recurrenceId] : []))];
    const tripIds = [...new Set(allBookings.flatMap(booking => booking.logged ? [booking.logged] : []))];
    const recurrences = await tx.recurrence.findMany({
      where: { id: { in: recurrenceIds } }, select: { id: true, recurringEndDate: true },
    });
    const recurrenceMappings = await tx.firebaseSyncRecurrenceDocument.findMany({ where: { projectId, id: { in: recurrenceIds } } });
    const trips = await tx.trip.findMany({ where: { id: { in: tripIds } }, select: { id: true, timestamp: true } });
    const tripMappings = await tx.firebaseSyncTripDocument.findMany({ where: { projectId, id: { in: tripIds } } });
    const knownRecurrences = new Set(recurrences.map(item => item.id));
    const mappedRecurrences = new Set(recurrenceMappings.map(item => item.id));
    const knownTrips = new Set(trips.map(item => item.id));
    const mappedTrips = new Set(tripMappings.map(item => item.id));
    const lockedRecurrences = new Set(recurrences
      .filter(item => scope === 'recent' && item.recurringEndDate < cutoff
        && recurrenceMappings.some(mapping => mapping.id === item.id && mapping.sourcePresent))
      .map(item => item.id));
    const cutoffInstant = startOfLocalDate(cutoff, resolvedTimezone);
    const lockedTrips = new Set(trips
      .filter(item => scope === 'recent' && item.timestamp < cutoffInstant && mappedTrips.has(item.id))
      .map(item => item.id));
    const destinationCache = new Map<string, string | null>();
    const newBookings: Prisma.BookingCreateManyInput[] = [];
    const changedUsers: Prisma.BookingUserCreateManyInput[] = [];
    const changedBookingIds: string[] = [];
    let detachedRecurrences = 0;
    for (const source of sources) {
      for (const booking of source.bookings) {
        const existing = bookingsById.get(booking.id);
        if (existing && !mappedIds.has(existing.parentId)) throw new ImportError('UNMANAGED_BOOKING', source.id);
        const requiredUsers = [...new Set([booking.byUserId, ...booking.userIds])];
        if (requiredUsers.some(id => !knownUsers.has(id))) {
          throw new ImportError('UNKNOWN_USER', source.id);
        }
        let recurrenceId = booking.recurrenceId;
        if (recurrenceId) {
          if (requireSourceConfirmation && !sourceRecurrenceIds) {
            throw new ImportError('MISSING_RECURRENCE', source.id);
          } else if (invalidRecurrenceIds?.has(recurrenceId)) {
            if (source.date >= today) throw new ImportError('INVALID_RECURRENCE', source.id);
            recurrenceId = null;
            detachedRecurrences++;
          } else if (sourceRecurrenceIds && !sourceRecurrenceIds.has(recurrenceId)
            && !lockedRecurrences.has(recurrenceId)) {
            if (source.date >= today) throw new ImportError('MISSING_RECURRENCE', source.id);
            recurrenceId = null;
            detachedRecurrences++;
          } else if (!knownRecurrences.has(recurrenceId)) {
            throw new ImportError('MISSING_RECURRENCE', source.id);
          }
          if (recurrenceId && !mappedRecurrences.has(recurrenceId)) throw new ImportError('UNMANAGED_RECURRENCE', source.id);
        }
        let destinationId: string | null = null;
        let destinationText: string | null = null;
        if (booking.destination != null && booking.destination !== '') {
          const ref = reference(booking.destination, 'destinations');
          const cacheKey = JSON.stringify([ref, typeof booking.destination === 'string' ? booking.destination : null]);
          if (destinationCache.has(cacheKey)) destinationId = destinationCache.get(cacheKey)!;
          else {
            const byId = ref ? await tx.destination.findUnique({ where: { id: ref } }) : null;
            if (byId) destinationId = byId.id;
            else if (typeof booking.destination === 'string') {
              const matches = await tx.destination.findMany({
                where: { name: { equals: booking.destination, mode: 'insensitive' } }, take: 2,
              });
              if (matches.length === 1) destinationId = matches[0].id;
            }
            destinationCache.set(cacheKey, destinationId);
          }
          if (!destinationId) {
            if (typeof booking.destination !== 'string') throw new ImportError('UNKNOWN_DESTINATION', source.id);
            destinationText = booking.destination;
          }
        }
        if (booking.logged) {
          if (invalidTripIds?.has(booking.logged)) throw new ImportError('INVALID_TRIP', source.id);
          if ((requireSourceConfirmation && !sourceTripIds)
            || (sourceTripIds && !sourceTripIds.has(booking.logged) && !lockedTrips.has(booking.logged))) {
            throw new ImportError('MISSING_TRIP', source.id);
          }
          if (!knownTrips.has(booking.logged)) {
            throw new ImportError('MISSING_TRIP', source.id);
          }
          if (!mappedTrips.has(booking.logged)) throw new ImportError('UNMANAGED_TRIP', source.id);
        }
        const fields = {
          parentId: source.id, startTime: booking.startTime, endTime: booking.endTime,
          distance: booking.distance, comment: booking.comment, byUserId: booking.byUserId,
          recurrenceId, logged: booking.logged, destinationId, destinationText,
        };
        if (!existing) newBookings.push({ id: booking.id, ...fields });
        else if (Object.entries(fields).some(([key, value]) => existing[key as keyof typeof fields] !== value)) {
          await tx.booking.update({ where: { id: booking.id }, data: fields });
        }
        if (!existing || existing.users.length !== booking.userIds.length
          || existing.users.some(user => !booking.userIds.includes(user.userId))) {
          changedBookingIds.push(booking.id);
          changedUsers.push(...booking.userIds.map(userId => ({ bookingId: booking.id, userId })));
        }
      }
    }
    await tx.booking.createMany({ data: newBookings });
    await tx.bookingUser.deleteMany({ where: { bookingId: { in: changedBookingIds } } });
    await tx.bookingUser.createMany({ data: changedUsers });
    await tx.booking.deleteMany({
      where: { parentId: { in: sources.map(source => source.id) }, id: { notIn: bookingIds } },
    });
    await tx.firebaseSyncBookingDocument.deleteMany({
      where: { projectId, parentId: { in: deleted.map(parent => parent.id) } },
    });
    await tx.dateCarBooking.deleteMany({ where: { id: { in: deleted.map(parent => parent.id) } } });
    const importedParents = await tx.dateCarBooking.findMany({
      where: { id: { in: sources.map(source => source.id) } }, include: bookingInclude,
    });
    const users = await tx.user.findMany({ select: { id: true } });
    return { parents: importedParents, deleted, userIds: users.map(user => user.id), detachedRecurrences };
  });
  const transactionFinished = performance.now();
  if (historicalDuplicates.size || result.detachedRecurrences) {
    console.warn('[firebase-sync] historical booking exceptions', {
      duplicateGroups: historicalDuplicates.size, missingRecurrences: result.detachedRecurrences,
    });
  }
  let published = 0;
  for (const parent of result.parents) {
    const { updatedAt: _updatedAt, ...content } = serializeDateCarBooking(parent);
    const fingerprint = diagnostics && JSON.stringify(content);
    if (diagnostics && fingerprint && diagnostics.publishedParents.get(parent.id) === fingerprint) continue;
    publishBookingParent(parent, 'update', result.userIds, diagnostics?.traceId);
    if (diagnostics && fingerprint) diagnostics.publishedParents.set(parent.id, fingerprint);
    published++;
  }
  for (const parent of result.deleted) {
    for (const userId of result.userIds) {
      if (diagnostics) sendEvent(`bookings:${userId}`, 'remove', parent, diagnostics.traceId);
      else sendEvent(`bookings:${userId}`, 'remove', parent);
    }
    diagnostics?.publishedParents.delete(parent.id);
  }
  if (diagnostics) {
    const currentIds = new Set(result.parents.map(parent => parent.id));
    for (const id of diagnostics.publishedParents.keys()) {
      if (!currentIds.has(id)) diagnostics.publishedParents.delete(id);
    }
    console.info('[firebase-sync] booking import phases', {
      traceId: diagnostics.traceId,
      preparationMs: transactionStarted - started,
      transactionMs: transactionFinished - transactionStarted,
      publishMs: performance.now() - transactionFinished,
      publishedParents: published,
      removedParents: result.deleted.length,
    });
  }
}
