import { z } from 'zod';
import prisma from '../db/prisma';
import { bookingInclude, publishBookingParent } from '../lib/booking-events';
import { isCalendarDate, isRecurringDays } from '../lib/recurrence';
import { ImportError, sourceDate, type SourceDocument } from './source';
import { syncCalendar, syncCutoff, type SyncScope } from './calendar';

const recurrenceSchema = z.object({
  isMultiDay: z.boolean().nullable().optional(),
  recurringStartDate: z.unknown(),
  recurringEndDate: z.unknown(),
  recurringDays: z.unknown(),
  createdAt: z.unknown().optional(),
  updatedAt: z.unknown().optional(),
});

function parseDocument(doc: SourceDocument) {
  const parsed = recurrenceSchema.safeParse(doc.data);
  if (!parsed.success) throw new ImportError('INVALID_RECURRENCE', doc.id);
  const source = parsed.data;
  if (!isCalendarDate(source.recurringStartDate) || !isCalendarDate(source.recurringEndDate)
    || source.recurringStartDate > source.recurringEndDate || !isRecurringDays(source.recurringDays)) {
    throw new ImportError('INVALID_RECURRENCE', doc.id);
  }
  const createdAt = source.createdAt === undefined ? undefined : sourceDate(source.createdAt);
  const updatedAt = source.updatedAt === undefined ? undefined : sourceDate(source.updatedAt);
  if (createdAt === null || updatedAt === null) throw new ImportError('INVALID_TIMESTAMP', doc.id);
  return {
    id: doc.id,
    isMultiDay: source.isMultiDay ?? null,
    recurringStartDate: source.recurringStartDate,
    recurringEndDate: source.recurringEndDate,
    recurringDays: [...source.recurringDays].sort(),
    createdAt,
    updatedAt,
  };
}

export function inspectRecurrenceDocuments(documents: SourceDocument[]) {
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

export function recurrencesInWindow(documents: SourceDocument[], cutoff: string): SourceDocument[] {
  return documents.filter(doc => {
    const raw = z.record(z.string(), z.unknown()).safeParse(doc.data);
    const end = raw.success ? raw.data.recurringEndDate : undefined;
    return !isCalendarDate(end) || end >= cutoff;
  });
}

export async function importRecurrenceSnapshot(projectId: string, documents: SourceDocument[], timezone?: string, scope: SyncScope = 'initial', traceId?: string): Promise<void> {
  const started = performance.now();
  if (new Set(documents.map(doc => doc.id)).size !== documents.length) {
    throw new ImportError('DUPLICATE_IDENTITY', 'snapshot');
  }
  const settings = await prisma.settings.findUnique({ where: { id: 'main' }, select: { timezone: true } });
  const zone = timezone ?? settings?.timezone;
  const { today } = syncCalendar(zone);
  const cutoff = syncCutoff(zone, scope);
  const inWindow = recurrencesInWindow(documents, cutoff);
  const { valid: sources, invalid } = inspectRecurrenceDocuments(inWindow);
  for (const { doc, error } of invalid) {
    const raw = z.record(z.string(), z.unknown()).safeParse(doc.data);
    const start = raw.success ? raw.data.recurringStartDate : undefined;
    const end = raw.success ? raw.data.recurringEndDate : undefined;
    if (!isCalendarDate(end) || end >= today
      || (start != null && (!isCalendarDate(start) || start >= today))) throw error;
  }
  const transactionStarted = performance.now();
  const result = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('firebase-booking-import', 0))`;
    const mappings = await tx.firebaseSyncRecurrenceDocument.findMany({ where: { projectId } });
    const mappedIds = new Set(mappings.map(mapping => mapping.id));
    const sourceIds = new Set(inWindow.map(source => source.id));
    const absent = await tx.recurrence.findMany({
      where: { id: { in: mappings.filter(mapping => !sourceIds.has(mapping.id)).map(mapping => mapping.id) } },
      select: { id: true, recurringEndDate: true },
    });
    const missingIds = absent.filter(item => item.recurringEndDate >= cutoff).map(item => item.id);
    const missingSet = new Set(missingIds);
    const newlyMissingIds = mappings
      .filter(mapping => mapping.sourcePresent && missingSet.has(mapping.id)).map(mapping => mapping.id);
    await tx.firebaseSyncRecurrenceDocument.updateMany({
      where: { projectId, id: { in: missingIds } }, data: { sourcePresent: false },
    });

    const changedIds: string[] = [];
    for (const source of sources) {
      const existing = await tx.recurrence.findUnique({ where: { id: source.id } });
      if (existing && !mappedIds.has(source.id)) throw new ImportError('UNMANAGED_RECURRENCE', source.id);
      const { id, ...fields } = source;
      const changed = !existing || existing.isMultiDay !== fields.isMultiDay
        || existing.recurringStartDate !== fields.recurringStartDate
        || existing.recurringEndDate !== fields.recurringEndDate
        || JSON.stringify(existing.recurringDays) !== JSON.stringify(fields.recurringDays)
        || (fields.createdAt !== undefined && existing.createdAt.getTime() !== fields.createdAt.getTime())
        || (fields.updatedAt !== undefined && existing.updatedAt.getTime() !== fields.updatedAt.getTime());
      if (changed) {
        await tx.recurrence.upsert({ where: { id }, create: { id, ...fields }, update: fields });
        changedIds.push(id);
      }
      await tx.firebaseSyncRecurrenceDocument.upsert({
        where: { projectId_id: { projectId, id } },
        create: { projectId, id }, update: { sourcePresent: true },
      });
    }

    const retained = await tx.firebaseSyncRecurrenceDocument.findMany({
      where: { projectId, sourcePresent: false, id: { in: newlyMissingIds } }, select: { id: true },
    });
    await tx.dateCarBooking.updateMany({
      where: { bookings: { some: { recurrenceId: { in: changedIds } } } }, data: { updatedAt: new Date() },
    });
    const parents = await tx.dateCarBooking.findMany({
      where: { bookings: { some: { recurrenceId: { in: changedIds } } } }, include: bookingInclude,
    });
    const users = await tx.user.findMany({ select: { id: true } });
    return { parents, userIds: users.map(user => user.id), retained };
  });
  const transactionFinished = performance.now();
  for (const parent of result.parents) publishBookingParent(parent, 'update', result.userIds, traceId);
  if (traceId) console.info('[firebase-sync] recurrence import phases', {
    traceId,
    preparationMs: transactionStarted - started,
    transactionMs: transactionFinished - transactionStarted,
    publishMs: performance.now() - transactionFinished,
    publishedParents: result.parents.length,
  });
  for (const { id } of result.retained) {
    console.warn('[firebase-sync] missing recurrence retained until reconciliation', { documentId: id });
  }
  for (const { doc, error } of invalid) {
    console.warn('[firebase-sync] historical recurrence quarantined', { documentId: doc.id, code: error.code });
  }
}
