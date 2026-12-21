import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { importBookingSnapshot } from './bookings';
import { importErrorDetails, sourceDate, type SourceDocument } from './source';
import { importTripSnapshot, inspectTripDocuments, tripsInWindow } from './trips';
import { importRecurrenceSnapshot, inspectRecurrenceDocuments, recurrencesInWindow } from './recurrences';
import { startOfLocalDate, syncCalendar, syncCutoff, type SyncScope } from './calendar';
import prisma from '../db/prisma';
import { loadLiveCredential, type readSyncConfig } from './config';

type SyncConfig = NonNullable<ReturnType<typeof readSyncConfig>>;

const LISTENER_REFRESH_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_RETRY_MS = 5 * 60 * 1000;

function retryDelay(failures: number): number {
  return Math.min(5000 * 2 ** Math.min(failures, 6), MAX_RETRY_MS);
}

interface BookingSnapshotQuery {
  onSnapshot(
    onNext: (snapshot: {
      docs: ReadonlyArray<{ id: string; data(): unknown; createTime?: unknown }>;
      docChanges?(): ReadonlyArray<{ type: 'added' | 'modified' | 'removed'; doc: { id: string; updateTime?: unknown } }>;
    }) => void,
    onError: (error: Error) => void,
  ): () => void;
}

export interface BookingSnapshotSource {
  collection(name: string): {
    where(field: string, operator: '>=', value: string | Date): BookingSnapshotQuery;
  };
}

interface SyncDependencies {
  recurrenceIds?: ReadonlySet<string>;
  tripIds?: ReadonlySet<string>;
  invalidRecurrenceIds?: ReadonlySet<string>;
  invalidTripIds?: ReadonlySet<string>;
  refreshBookings?: () => void;
  onCollectionState?: (collection: string, ready: boolean) => void;
}

export function listenToBookingChanges(db: BookingSnapshotSource, projectId: string, dependencies?: SyncDependencies, timezone?: string, scope: SyncScope = 'initial'): () => void {
  const publishedParents = new Map<string, string>();
  return listenToCollectionChanges(db, 'date-car-bookings', projectId,
    (id, docs, traceId) => importBookingSnapshot(
      id, docs, dependencies?.recurrenceIds, dependencies?.invalidRecurrenceIds, dependencies?.invalidTripIds,
      dependencies?.tripIds, dependencies !== undefined, timezone, scope, { traceId, publishedParents },
    ), {
      registerRefresh: refresh => { if (dependencies) dependencies.refreshBookings = refresh; },
      onSnapshot: () => dependencies?.onCollectionState?.('date-car-bookings', false),
      onImported: () => dependencies?.onCollectionState?.('date-car-bookings', true),
      onUnavailable: () => dependencies?.onCollectionState?.('date-car-bookings', false),
    }, timezone, scope);
}

export function listenToTripChanges(db: BookingSnapshotSource, projectId: string, dependencies?: SyncDependencies, timezone?: string, scope: SyncScope = 'initial'): () => void {
  return listenToCollectionChanges(db, 'trips', projectId, async (id, docs) => {
    await importTripSnapshot(id, docs, timezone, scope);
  }, {
    onSnapshot: () => {
      if (dependencies) {
        dependencies.tripIds = undefined;
        dependencies.invalidTripIds = undefined;
        dependencies.onCollectionState?.('trips', false);
      }
    },
    onImported: docs => {
      if (dependencies) {
        const { timezone: zone } = syncCalendar(timezone);
        const cutoff = syncCutoff(timezone, scope);
        const inWindow = tripsInWindow(docs, cutoff, zone);
        dependencies.tripIds = new Set(inWindow.map(doc => doc.id));
        dependencies.invalidTripIds = new Set(inspectTripDocuments(inWindow).invalid.map(item => item.doc.id));
        dependencies.refreshBookings?.();
        dependencies.onCollectionState?.('trips', true);
      }
    },
    onUnavailable: () => {
      if (dependencies) {
        dependencies.tripIds = undefined;
        dependencies.invalidTripIds = undefined;
        dependencies.onCollectionState?.('trips', false);
      }
    },
  }, timezone, scope);
}

export function listenToRecurrenceChanges(db: BookingSnapshotSource, projectId: string, dependencies?: SyncDependencies, timezone?: string, scope: SyncScope = 'initial'): () => void {
  return listenToCollectionChanges(db, 'recurrence', projectId, async (id, docs, traceId) => {
    await importRecurrenceSnapshot(id, docs, timezone, scope, traceId);
  }, {
    onSnapshot: () => {
      if (dependencies) {
        dependencies.recurrenceIds = undefined;
        dependencies.invalidRecurrenceIds = undefined;
        dependencies.onCollectionState?.('recurrence', false);
      }
    },
    onImported: docs => {
      if (dependencies) {
        const cutoff = syncCutoff(timezone, scope);
        const inWindow = recurrencesInWindow(docs, cutoff);
        dependencies.recurrenceIds = new Set(inWindow.map(doc => doc.id));
        dependencies.invalidRecurrenceIds = new Set(inspectRecurrenceDocuments(inWindow).invalid.map(item => item.doc.id));
        dependencies.refreshBookings?.();
        dependencies.onCollectionState?.('recurrence', true);
      }
    },
    onUnavailable: () => {
      if (dependencies) {
        dependencies.recurrenceIds = undefined;
        dependencies.invalidRecurrenceIds = undefined;
        dependencies.onCollectionState?.('recurrence', false);
      }
    },
  }, timezone, scope);
}

function listenToCollectionChanges(
  db: BookingSnapshotSource,
  collection: string,
  projectId: string,
  importSnapshot: (projectId: string, documents: SourceDocument[], traceId: string) => Promise<void>,
  options?: {
    onSnapshot?: (documents: SourceDocument[]) => void;
    onImported?: (documents: SourceDocument[]) => void;
    onUnavailable?: () => void;
    registerRefresh?: (refresh: () => void) => void;
  },
  timezone?: string,
  scope: SyncScope = 'initial',
): () => void {
  let stopped = false;
  let unsubscribe: (() => void) | undefined;
  let listenerRetry: ReturnType<typeof setTimeout> | undefined;
  let importRetry: ReturnType<typeof setTimeout> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  type PendingSnapshot = { documents: SourceDocument[]; traceId: string; receivedAt: number; receivedMonotonic: number };
  let pending: PendingSnapshot | undefined;
  let latest: SourceDocument[] | undefined;
  let importing = false;
  let generation = 0;
  let importFailures = 0;
  let listenerFailures = 0;

  async function flush(): Promise<void> {
    if (stopped || importing || importRetry || !pending) return;
    importing = true;
    while (!stopped && pending) {
      const snapshot = pending;
      pending = undefined;
      const snapshotGeneration = generation;
      const importStarted = performance.now();
      try {
        await importSnapshot(projectId, snapshot.documents, snapshot.traceId);
        importFailures = 0;
        if (!stopped && generation === snapshotGeneration && !pending) options?.onImported?.(snapshot.documents);
        const finished = performance.now();
        console.info('[firebase-sync] snapshot imported', {
          collection, traceId: snapshot.traceId, documents: snapshot.documents.length,
          receivedAt: new Date(snapshot.receivedAt).toISOString(),
          queueMs: importStarted - snapshot.receivedMonotonic,
          importMs: finished - importStarted,
          totalMs: finished - snapshot.receivedMonotonic,
        });
      } catch (error) {
        if (stopped || generation !== snapshotGeneration) continue;
        const delay = pending ? 0 : retryDelay(importFailures++);
        console.error('[firebase-sync] import failed; retrying', {
          collection, traceId: snapshot.traceId, ...importErrorDetails(error), retryInMs: delay,
        });
        if (pending) continue;
        pending = snapshot;
        importRetry = setTimeout(() => {
          importRetry = undefined;
          void flush();
        }, delay);
        break;
      }
    }
    importing = false;
  }

  function disconnectListener(): void {
    generation++;
    unsubscribe?.();
    unsubscribe = undefined;
    latest = undefined;
    pending = undefined;
    if (importRetry) clearTimeout(importRetry);
    importRetry = undefined;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = undefined;
    options?.onUnavailable?.();
  }

  function retryListener(error: unknown): void {
    if (stopped || listenerRetry) return;
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    const delay = retryDelay(listenerFailures++);
    console.error('[firebase-sync] listener failed; retrying', {
      collection,
      code: typeof code === 'number' || (typeof code === 'string' && /^[a-z0-9_-]{1,64}$/i.test(code))
        ? code : 'unknown',
      retryInMs: delay,
    });
    disconnectListener();
    listenerRetry = setTimeout(() => {
      listenerRetry = undefined;
      try { watch(); } catch (error) { retryListener(error); }
    }, delay);
  }

  function scheduleRefresh(): void {
    if (scope !== 'recent') return;
    const refreshAt = Date.now() + LISTENER_REFRESH_INTERVAL_MS;
    const schedule = () => {
      if (stopped) return;
      const remaining = refreshAt - Date.now();
      if (remaining > 0) {
        refreshTimer = setTimeout(schedule, Math.min(remaining, MAX_TIMEOUT_MS));
        return;
      }
      refreshTimer = undefined;
      disconnectListener();
      try { watch(); } catch (error) { retryListener(error); }
    };
    schedule();
  }

  function watch(): void {
    if (stopped) return;
    const { timezone: zone } = syncCalendar(timezone);
    const cutoff = syncCutoff(timezone, scope);
    const field = collection === 'date-car-bookings' ? 'date'
      : collection === 'trips' ? 'timestamp' : 'recurringEndDate';
    const value = collection === 'trips' ? startOfLocalDate(cutoff, zone) : cutoff;
    const currentGeneration = ++generation;
    console.info('[firebase-sync] listening', { collection, cutoff });
    const close = db.collection(collection).where(field, '>=', value).onSnapshot(
      snapshot => {
        if (stopped || generation !== currentGeneration) return;
        try {
          const receivedAt = Date.now();
          const receivedMonotonic = performance.now();
          const documents = snapshot.docs.map(doc => ({ id: doc.id, data: doc.data(), createTime: doc.createTime }));
          const traceId = `fbsync-${randomUUID()}`;
          if (pending) console.info('[firebase-sync] pending snapshot superseded', {
            collection, traceId: pending.traceId, supersededBy: traceId,
          });
          pending = { documents, traceId, receivedAt, receivedMonotonic };
          latest = documents;
          const changes = snapshot.docChanges?.();
          console.info('[firebase-sync] snapshot received', {
            collection, traceId, receivedAt: new Date(receivedAt).toISOString(), documents: documents.length,
            ...(changes ? {
              changeCount: changes.length,
              changes: changes.slice(0, 10).map(change => {
                const updated = change.type === 'removed' ? null : sourceDate(change.doc.updateTime);
                return { type: change.type, ...(updated ? { sourceUpdatedAt: updated.toISOString() } : {}) };
              }),
              omittedChanges: Math.max(0, changes.length - 10),
            } : {}),
          });
          options?.onSnapshot?.(documents);
          listenerFailures = 0;
          importFailures = 0;
          if (importRetry) clearTimeout(importRetry);
          importRetry = undefined;
          void flush();
        } catch (error) {
          retryListener(error);
        }
      },
      error => {
        if (generation === currentGeneration) retryListener(error);
      },
    );
    if (stopped || generation !== currentGeneration) {
      close();
      return;
    }
    unsubscribe = close;
    scheduleRefresh();
  }

  options?.registerRefresh?.(() => {
    if (stopped || !latest) return;
    if (!pending) {
      pending = {
        documents: latest, traceId: `fbsync-${randomUUID()}`,
        receivedAt: Date.now(), receivedMonotonic: performance.now(),
      };
      console.info('[firebase-sync] dependency refresh queued', { collection, traceId: pending.traceId });
    }
    options?.onSnapshot?.(latest);
    if (importRetry) {
      clearTimeout(importRetry);
      importRetry = undefined;
    }
    void flush();
  });
  watch();
  return () => {
    stopped = true;
    generation++;
    unsubscribe?.();
    if (listenerRetry) clearTimeout(listenerRetry);
    if (importRetry) clearTimeout(importRetry);
    if (refreshTimer) clearTimeout(refreshTimer);
  };
}

export async function startFirebaseListeners(
  firestore: BookingSnapshotSource,
  projectId: string,
  timezone: string,
  onFatal: (error: unknown) => void,
): Promise<() => void> {
  const initialized = await prisma.firebaseSyncState.findUnique({ where: { projectId } });
  let stopped = false;
  let stops: Array<() => void> = [];

  function start(scope: SyncScope): void {
    const ready = new Set<string>();
    let transitioning = false;
    const dependencies: SyncDependencies = {
      onCollectionState: (collection, isReady) => {
        if (scope !== 'initial' || stopped || transitioning) return;
        if (isReady) ready.add(collection);
        else ready.delete(collection);
        if (ready.size !== 3) return;
        transitioning = true;
        stops.forEach(stop => stop());
        void prisma.firebaseSyncState.upsert({
          where: { projectId },
          create: { projectId },
          update: {},
        }).then(() => {
          if (!stopped) start('recent');
        }).catch(onFatal);
      },
    };
    stops = [
      listenToRecurrenceChanges(firestore, projectId, dependencies, timezone, scope),
      listenToTripChanges(firestore, projectId, dependencies, timezone, scope),
      listenToBookingChanges(firestore, projectId, dependencies, timezone, scope),
    ];
  }

  start(initialized ? 'recent' : 'initial');
  return () => {
    stopped = true;
    stops.forEach(stop => stop());
  };
}

export async function startBookingSync(config: SyncConfig): Promise<void> {
  const { initializeApp, cert } = require('firebase-admin/app') as typeof import('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore') as typeof import('firebase-admin/firestore');
  let credential: ReturnType<typeof cert> | undefined;
  if (config.mode === 'live') {
    const account = loadLiveCredential(config);
    try {
      credential = cert(account);
    } catch {
      throw new Error('Invalid Firebase service-account credentials');
    }
  }
  const lease = new Client({ connectionString: process.env.DATABASE_URL });
  await lease.connect();
  const result = await lease.query<{ name: string; locked: boolean }>(
    "SELECT current_database() AS name, pg_try_advisory_lock(hashtextextended('firebase-booking-listener', 0)) AS locked",
  );
  const database = result.rows[0];
  if (!database || database.name !== config.database || !database.locked) {
    await lease.end();
    throw new Error('FIREBASE_SYNC database mismatch or another listener is already running');
  }
  lease.on('error', error => {
    console.error('[firebase-sync] database lease lost; stopping backend', importErrorDetails(error));
    process.exit(1);
  });
  lease.on('end', () => {
    console.error('[firebase-sync] database lease ended; stopping backend');
    process.exit(1);
  });
  const firebase = initializeApp({ projectId: config.projectId, credential }, 'firebase-booking-sync');
  const firestore = getFirestore(firebase);
  const settings = await prisma.settings.findUnique({ where: { id: 'main' }, select: { timezone: true } });
  const { timezone } = syncCalendar(settings?.timezone);
  await startFirebaseListeners(firestore, config.projectId, timezone, error => {
    console.error('[firebase-sync] could not persist initial import state; stopping backend', importErrorDetails(error));
    process.exit(1);
  });
  console.warn('[firebase-sync] read-only Firebase import started', { mode: config.mode, projectId: config.projectId });
}
