import { z } from 'zod';
import prisma from '../db/prisma';
import { serializeTrip } from '../lib/serializers';
import { sendEvent } from '../lib/sse';
import type { Prisma } from '../generated/prisma/client';
import { ImportError, reference, sourceDate, type SourceDocument } from './source';
import { startOfLocalDate, syncCalendar, syncCutoff, type SyncScope } from './calendar';

const integer = z.number().int().min(-2147483648).max(2147483647);
const tripSchema = z.object({
  car: z.unknown(),
  byUser: z.unknown(),
  users: z.array(z.unknown()).optional(),
  odo: integer,
  distance: integer,
  cost: z.number().finite(),
  comment: z.string().nullable().optional(),
  timestamp: z.unknown(),
});

function parseDocument(doc: SourceDocument) {
  const parsed = tripSchema.safeParse(doc.data);
  if (!parsed.success) throw new ImportError('INVALID_TRIP', doc.id);
  const trip = parsed.data;
  const carId = reference(trip.car, 'cars');
  const byUserId = reference(trip.byUser, 'users');
  const userIds = (trip.users ?? []).map(user => reference(user, 'users'));
  if (!carId) throw new ImportError('INVALID_CAR', doc.id);
  if (!byUserId || userIds.some(id => !id)) throw new ImportError('INVALID_USER', doc.id);
  const validUserIds = userIds.filter((id): id is string => id !== null);
  const timestamp = sourceDate(trip.timestamp);
  if (!timestamp) throw new ImportError('INVALID_TIMESTAMP', doc.id);
  return {
    id: doc.id, carId, byUserId,
    userIds: [...new Set(validUserIds.length ? validUserIds : [byUserId])],
    odo: trip.odo, distance: trip.distance, cost: trip.cost, comment: trip.comment ?? null, timestamp,
  };
}

export function inspectTripDocuments(documents: SourceDocument[]) {
  const valid: ReturnType<typeof parseDocument>[] = [];
  const invalid: { doc: SourceDocument; error: ImportError }[] = [];
  for (const doc of documents) {
    try {
      valid.push(parseDocument(doc));
    } catch (error) {
      if (!(error instanceof ImportError)) throw error;
      invalid.push({ doc, error });
    }
  }
  return { valid, invalid };
}

export function tripsInWindow(documents: SourceDocument[], cutoff: string, timezone: string): SourceDocument[] {
  const start = startOfLocalDate(cutoff, timezone).getTime();
  return documents.filter(doc => {
    const raw = z.record(z.string(), z.unknown()).safeParse(doc.data);
    const timestamp = raw.success ? sourceDate(raw.data.timestamp) : null;
    return !timestamp || timestamp.getTime() >= start;
  });
}

export async function importTripSnapshot(projectId: string, documents: SourceDocument[], timezoneOverride?: string, scope: SyncScope = 'initial'): Promise<void> {
  if (new Set(documents.map(doc => doc.id)).size !== documents.length) {
    throw new ImportError('DUPLICATE_IDENTITY', 'snapshot');
  }
  const settings = await prisma.settings.findUnique({ where: { id: 'main' }, select: { timezone: true } });
  const zone = timezoneOverride ?? settings?.timezone;
  const { timezone } = syncCalendar(zone);
  const cutoff = syncCutoff(zone, scope);
  const inWindow = tripsInWindow(documents, cutoff, timezone);
  const { valid: sources, invalid } = inspectTripDocuments(inWindow);
  if (invalid.length) throw invalid[0].error;
  const result = await prisma.$transaction(async tx => {
    // Booking links and trip deletions must be serialized across the two listeners.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('firebase-booking-import', 0))`;
    const mappings = await tx.firebaseSyncTripDocument.findMany({ where: { projectId } });
    const mappedIds = new Set(mappings.map(mapping => mapping.id));
    const sourceIds = new Set(inWindow.map(doc => doc.id));
    const absent = await tx.trip.findMany({
      where: { id: { in: mappings.filter(mapping => !sourceIds.has(mapping.id)).map(mapping => mapping.id) } },
      select: { id: true, timestamp: true },
    });
    const start = startOfLocalDate(cutoff, timezone).getTime();
    const deletedIds = absent
      .filter(trip => trip.timestamp.getTime() >= start)
      .map(trip => trip.id);
    if (await tx.booking.findFirst({ where: { logged: { in: deletedIds } }, select: { id: true } })) {
      throw new ImportError('TRIP_STILL_REFERENCED', 'snapshot');
    }

    const existingTrips = await tx.trip.findMany({
      where: { id: { in: sources.map(source => source.id) } }, include: { users: true },
    });
    const tripsById = new Map(existingTrips.map(trip => [trip.id, trip]));
    const cars = new Set((await tx.car.findMany({
      where: { id: { in: [...new Set(sources.map(source => source.carId))] } }, select: { id: true },
    })).map(car => car.id));
    const users = new Set((await tx.user.findMany({
      where: { id: { in: [...new Set(sources.flatMap(source => [source.byUserId, ...source.userIds]))] } },
      select: { id: true },
    })).map(user => user.id));
    const changed = new Map<string, 'add' | 'update'>();
    const newTrips: Prisma.TripCreateManyInput[] = [];
    const newMappings: Prisma.FirebaseSyncTripDocumentCreateManyInput[] = [];
    const changedUsers: Prisma.TripUserCreateManyInput[] = [];
    const changedUserTripIds: string[] = [];
    for (const source of sources) {
      const existing = tripsById.get(source.id);
      if (existing && !mappedIds.has(source.id)) throw new ImportError('UNMANAGED_TRIP', source.id);
      if (!cars.has(source.carId)) {
        throw new ImportError('UNKNOWN_CAR', source.id);
      }
      const requiredUsers = [...new Set([source.byUserId, ...source.userIds])];
      if (requiredUsers.some(id => !users.has(id))) {
        throw new ImportError('UNKNOWN_USER', source.id);
      }
      const fields = {
        carId: source.carId, byUserId: source.byUserId, odo: source.odo, distance: source.distance,
        cost: source.cost, comment: source.comment, timestamp: source.timestamp,
      };
      if (existing && existing.carId === fields.carId && existing.byUserId === fields.byUserId
        && existing.odo === fields.odo && existing.distance === fields.distance && existing.cost === fields.cost
        && existing.comment === fields.comment && existing.timestamp.getTime() === fields.timestamp.getTime()
        && existing.users.length === source.userIds.length
        && existing.users.every(user => source.userIds.includes(user.userId))) continue;
      if (!existing) newTrips.push({ id: source.id, ...fields });
      else await tx.trip.update({ where: { id: source.id }, data: fields });
      if (!mappedIds.has(source.id)) newMappings.push({ projectId, id: source.id });
      changedUserTripIds.push(source.id);
      changedUsers.push(...source.userIds.map(userId => ({ tripId: source.id, userId })));
      changed.set(source.id, existing ? 'update' : 'add');
    }

    await tx.trip.createMany({ data: newTrips });
    await tx.firebaseSyncTripDocument.createMany({ data: newMappings });
    await tx.tripUser.deleteMany({ where: { tripId: { in: changedUserTripIds } } });
    await tx.tripUser.createMany({ data: changedUsers });
    await tx.firebaseSyncTripDocument.deleteMany({ where: { projectId, id: { in: deletedIds } } });
    await tx.trip.deleteMany({ where: { id: { in: deletedIds } } });
    const trips = await tx.trip.findMany({
      where: { id: { in: [...changed.keys()] } }, include: { users: true },
    });
    return { trips, changed, deletedIds };
  });
  for (const trip of result.trips) sendEvent('trips', result.changed.get(trip.id)!, serializeTrip(trip));
  for (const id of result.deletedIds) sendEvent('trips', 'remove', { id });
}
