import { z } from 'zod';
import prisma from '../db/prisma';
import { bookingInclude, publishBookingParent } from '../lib/booking-events';
import { isCalendarDate } from '../lib/recurrence';
import { sendEvent } from '../lib/sse';

export interface SourceDocument {
  id: string;
  data: unknown;
}

class ImportError extends Error {
  constructor(readonly code: string, readonly documentId: string) {
    super(code);
  }
}

const record = z.record(z.string(), z.unknown());

function reference(value: unknown, collection: string): string | null {
  if (value == null || value === '') return null;
  if (typeof value === 'string') return value;
  const parsed = z.object({ id: z.string().min(1), path: z.string() }).safeParse(value);
  if (!parsed.success || parsed.data.path !== `${collection}/${parsed.data.id}`) return null;
  return parsed.data.id;
}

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
  return { id: doc.id, date: raw.data.date, carId, bookings };
}

export async function importBookingSnapshot(projectId: string, documents: SourceDocument[]): Promise<void> {
  const sources = documents.map(parseDocument);
  if (new Set(sources.map(source => `${source.date}:${source.carId}`)).size !== sources.length
    || new Set(sources.flatMap(source => source.bookings.map(booking => booking.id))).size
      !== sources.reduce((sum, source) => sum + source.bookings.length, 0)) {
    throw new ImportError('DUPLICATE_IDENTITY', 'snapshot');
  }
  const result = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('firebase-booking-import', 0))`;
    const mappings = await tx.firebaseSyncBookingDocument.findMany({ where: { projectId } });
    const mappedIds = new Set(mappings.map(mapping => mapping.parentId));
    const sourceIds = new Set(sources.map(source => source.id));
    const deleted = await tx.dateCarBooking.findMany({
      where: { id: { in: mappings.filter(mapping => !sourceIds.has(mapping.id)).map(mapping => mapping.parentId) } },
      select: { id: true, date: true },
    });
    for (const source of sources) {
      if (!await tx.car.findUnique({ where: { id: source.carId } })) {
        throw new ImportError('UNKNOWN_CAR', source.id);
      }
      const byDate = await tx.dateCarBooking.findUnique({
        where: { date_carId: { date: source.date, carId: source.carId } },
      });
      if (byDate && byDate.id !== source.id) throw new ImportError('PARENT_ID_CONFLICT', source.id);
      const byId = await tx.dateCarBooking.findUnique({ where: { id: source.id } });
      if (byId && (byId.date !== source.date || byId.carId !== source.carId)) {
        throw new ImportError('PARENT_ID_CONFLICT', source.id);
      }
      if (byId && !mappedIds.has(byId.id)) throw new ImportError('UNMANAGED_PARENT', source.id);
      await tx.dateCarBooking.upsert({
        where: { id: source.id }, create: { id: source.id, date: source.date, carId: source.carId },
        update: { updatedAt: new Date() },
      });
      await tx.firebaseSyncBookingDocument.upsert({
        where: { projectId_id: { projectId, id: source.id } },
        create: { projectId, id: source.id, parentId: source.id }, update: {},
      });
      mappedIds.add(source.id);
    }
    for (const source of sources) {
      for (const booking of source.bookings) {
        const existing = await tx.booking.findUnique({ where: { id: booking.id }, select: { parentId: true } });
        if (existing && !mappedIds.has(existing.parentId)) throw new ImportError('UNMANAGED_BOOKING', source.id);
        const requiredUsers = [...new Set([booking.byUserId, ...booking.userIds])];
        if (await tx.user.count({ where: { id: { in: requiredUsers } } }) !== requiredUsers.length) {
          throw new ImportError('UNKNOWN_USER', source.id);
        }
        if (booking.recurrenceId && !await tx.recurrence.findUnique({ where: { id: booking.recurrenceId } })) {
          throw new ImportError('MISSING_RECURRENCE', source.id);
        }
        let destinationId: string | null = null;
        if (booking.destination != null && booking.destination !== '') {
          const ref = reference(booking.destination, 'destinations');
          const byId = ref ? await tx.destination.findUnique({ where: { id: ref } }) : null;
          if (byId) destinationId = byId.id;
          else if (typeof booking.destination === 'string') {
            const matches = await tx.destination.findMany({
              where: { name: { equals: booking.destination, mode: 'insensitive' } }, take: 2,
            });
            if (matches.length === 1) destinationId = matches[0].id;
          }
          if (!destinationId) throw new ImportError('UNKNOWN_DESTINATION', source.id);
        }
        if (booking.logged && !await tx.trip.findUnique({ where: { id: booking.logged } })) {
          throw new ImportError('MISSING_TRIP', source.id);
        }
        const fields = {
          parentId: source.id, startTime: booking.startTime, endTime: booking.endTime,
          distance: booking.distance, comment: booking.comment, byUserId: booking.byUserId,
          recurrenceId: booking.recurrenceId, logged: booking.logged, destinationId,
        };
        await tx.booking.upsert({
          where: { id: booking.id }, create: { id: booking.id, ...fields }, update: fields,
        });
        await tx.bookingUser.deleteMany({ where: { bookingId: booking.id } });
        await tx.bookingUser.createMany({
          data: booking.userIds.map(userId => ({ bookingId: booking.id, userId })),
        });
      }
    }
    for (const source of sources) {
      await tx.booking.deleteMany({
        where: { parentId: source.id, id: { notIn: source.bookings.map(booking => booking.id) } },
      });
    }
    await tx.firebaseSyncBookingDocument.deleteMany({ where: { projectId, id: { notIn: [...sourceIds] } } });
    await tx.dateCarBooking.deleteMany({ where: { id: { in: deleted.map(parent => parent.id) } } });
    const parents = await tx.dateCarBooking.findMany({
      where: { id: { in: sources.map(source => source.id) } }, include: bookingInclude,
    });
    const users = await tx.user.findMany({ select: { id: true } });
    return { parents, deleted, userIds: users.map(user => user.id) };
  });
  for (const parent of result.parents) publishBookingParent(parent, 'update', result.userIds);
  for (const parent of result.deleted) {
    for (const userId of result.userIds) sendEvent(`bookings:${userId}`, 'remove', parent);
  }
}

export function importErrorDetails(error: unknown): { code: string; documentId?: string } {
  if (error instanceof ImportError) return { code: error.code, documentId: error.documentId };
  if (error instanceof Error && 'code' in error && typeof error.code === 'string'
    && /^P\d{4}$/.test(error.code)) return { code: error.code };
  return { code: 'IMPORT_FAILED' };
}
