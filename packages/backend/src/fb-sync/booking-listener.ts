import { Client } from 'pg';
import { importBookingSnapshot, importErrorDetails, type SourceDocument } from './bookings';
import type { readSyncConfig } from './config';

type SyncConfig = NonNullable<ReturnType<typeof readSyncConfig>>;

export interface BookingSnapshotSource {
  collection(name: string): {
    onSnapshot(
      onNext: (snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void,
      onError: (error: Error) => void,
    ): () => void;
  };
}

export function listenToBookingChanges(db: BookingSnapshotSource, projectId: string): () => void {
  let stopped = false;
  let unsubscribe: (() => void) | undefined;
  let listenerRetry: ReturnType<typeof setTimeout> | undefined;
  let importRetry: ReturnType<typeof setTimeout> | undefined;
  let pending: SourceDocument[] | undefined;
  let importing = false;

  async function flush(): Promise<void> {
    if (stopped || importing || importRetry || !pending) return;
    importing = true;
    while (!stopped && pending) {
      const snapshot = pending;
      pending = undefined;
      try {
        await importBookingSnapshot(projectId, snapshot);
        console.info('[firebase-sync] bookings imported', { documents: snapshot.length });
      } catch (error) {
        console.error('[firebase-sync] booking import failed; retrying', importErrorDetails(error));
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
    console.error('[firebase-sync] booking listener failed; retrying', {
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
    console.info('[firebase-sync] listening', { collection: 'date-car-bookings' });
    unsubscribe = db.collection('date-car-bookings').onSnapshot(
      snapshot => {
        if (stopped) return;
        try {
          pending = snapshot.docs.map(doc => ({ id: doc.id, data: doc.data() }));
          void flush();
        } catch (error) {
          retryListener(error);
        }
      },
      retryListener,
    );
  }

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
  listenToBookingChanges(getFirestore(firebase), config.projectId);
  console.warn('[firebase-sync] experimental booking import; trips and recurrence are not synchronized');
}
