import { Client } from 'pg';
import { importBookingSnapshot } from './bookings';
import { importErrorDetails, type SourceDocument } from './source';
import { importTripSnapshot, inspectTripDocuments } from './trips';
import { importRecurrenceSnapshot, inspectRecurrenceDocuments } from './recurrences';
import type { readSyncConfig } from './config';

type SyncConfig = NonNullable<ReturnType<typeof readSyncConfig>>;

export interface BookingSnapshotSource {
  collection(name: string): {
    onSnapshot(
      onNext: (snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown; createTime?: unknown }> }) => void,
      onError: (error: Error) => void,
    ): () => void;
  };
}

interface SyncDependencies {
  recurrenceIds?: ReadonlySet<string>;
  invalidRecurrenceIds?: ReadonlySet<string>;
  invalidTripIds?: ReadonlySet<string>;
  refreshBookings?: () => void;
}

export function listenToBookingChanges(db: BookingSnapshotSource, projectId: string, dependencies?: SyncDependencies): () => void {
  return listenToCollectionChanges(db, 'date-car-bookings', projectId,
    (id, docs) => importBookingSnapshot(
      id, docs, dependencies?.recurrenceIds, dependencies?.invalidRecurrenceIds, dependencies?.invalidTripIds,
    ), {
      registerRefresh: refresh => { if (dependencies) dependencies.refreshBookings = refresh; },
    });
}

export function listenToTripChanges(db: BookingSnapshotSource, projectId: string, dependencies?: SyncDependencies): () => void {
  return listenToCollectionChanges(db, 'trips', projectId, async (id, docs) => {
    await importTripSnapshot(id, docs);
    dependencies?.refreshBookings?.();
  }, {
    onSnapshot: docs => {
      if (dependencies) {
        dependencies.invalidTripIds = new Set(inspectTripDocuments(docs).invalid.map(item => item.doc.id));
        dependencies.refreshBookings?.();
      }
    },
  });
}

export function listenToRecurrenceChanges(db: BookingSnapshotSource, projectId: string, dependencies?: SyncDependencies): () => void {
  return listenToCollectionChanges(db, 'recurrence', projectId, async (id, docs) => {
    await importRecurrenceSnapshot(id, docs);
    dependencies?.refreshBookings?.();
  }, {
    onSnapshot: docs => {
      if (dependencies) {
        dependencies.recurrenceIds = new Set(docs.map(doc => doc.id));
        dependencies.invalidRecurrenceIds = new Set(inspectRecurrenceDocuments(docs).invalid.map(item => item.doc.id));
        dependencies.refreshBookings?.();
      }
    },
  });
}

function listenToCollectionChanges(
  db: BookingSnapshotSource,
  collection: string,
  projectId: string,
  importSnapshot: (projectId: string, documents: SourceDocument[]) => Promise<void>,
  options?: {
    onSnapshot?: (documents: SourceDocument[]) => void;
    registerRefresh?: (refresh: () => void) => void;
  },
): () => void {
  let stopped = false;
  let unsubscribe: (() => void) | undefined;
  let listenerRetry: ReturnType<typeof setTimeout> | undefined;
  let importRetry: ReturnType<typeof setTimeout> | undefined;
  let pending: SourceDocument[] | undefined;
  let latest: SourceDocument[] | undefined;
  let importing = false;

  async function flush(): Promise<void> {
    if (stopped || importing || importRetry || !pending) return;
    importing = true;
    while (!stopped && pending) {
      const snapshot = pending;
      pending = undefined;
      try {
        await importSnapshot(projectId, snapshot);
        console.info('[firebase-sync] snapshot imported', { collection, documents: snapshot.length });
      } catch (error) {
        console.error('[firebase-sync] import failed; retrying', { collection, ...importErrorDetails(error) });
        if (!pending) pending = snapshot;
        importRetry = setTimeout(() => {
          importRetry = undefined;
          void flush();
        }, 5000);
        break;
      }
    }
    importing = false;
  }

  function retryListener(error: unknown): void {
    if (stopped || listenerRetry) return;
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    console.error('[firebase-sync] listener failed; retrying', {
      collection,
      code: typeof code === 'number' || (typeof code === 'string' && /^[a-z0-9-]+$/.test(code))
        ? code : 'unknown',
    });
    unsubscribe?.();
    unsubscribe = undefined;
    listenerRetry = setTimeout(() => {
      listenerRetry = undefined;
      try { watch(); } catch (error) { retryListener(error); }
    }, 5000);
  }

  function watch(): void {
    if (stopped) return;
    console.info('[firebase-sync] listening', { collection });
    unsubscribe = db.collection(collection).onSnapshot(
      snapshot => {
        if (stopped) return;
        try {
          pending = snapshot.docs.map(doc => ({ id: doc.id, data: doc.data(), createTime: doc.createTime }));
          latest = pending;
          options?.onSnapshot?.(pending);
          void flush();
        } catch (error) {
          retryListener(error);
        }
      },
      retryListener,
    );
  }

  options?.registerRefresh?.(() => {
    if (stopped || !latest) return;
    pending = latest;
    if (importRetry) {
      clearTimeout(importRetry);
      importRetry = undefined;
    }
    void flush();
  });
  watch();
  return () => {
    stopped = true;
    unsubscribe?.();
    if (listenerRetry) clearTimeout(listenerRetry);
    if (importRetry) clearTimeout(importRetry);
  };
}

export async function startBookingSync(config: SyncConfig): Promise<void> {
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
  lease.on('error', () => {
    console.error('[firebase-sync] database lease lost; stopping backend');
    process.exit(1);
  });
  lease.on('end', () => {
    console.error('[firebase-sync] database lease ended; stopping backend');
    process.exit(1);
  });
  const { initializeApp } = require('firebase-admin/app') as typeof import('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore') as typeof import('firebase-admin/firestore');
  const firebase = initializeApp({ projectId: config.projectId }, 'firebase-booking-sync');
  const firestore = getFirestore(firebase);
  const dependencies: SyncDependencies = {};
  listenToRecurrenceChanges(firestore, config.projectId, dependencies);
  listenToTripChanges(firestore, config.projectId, dependencies);
  listenToBookingChanges(firestore, config.projectId, dependencies);
  console.warn('[firebase-sync] experimental import; use only with isolated emulator data');
}
