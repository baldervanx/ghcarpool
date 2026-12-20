import 'dotenv/config';
import { Client } from 'pg';
import { readSyncConfig } from '../fb-sync/config';
import { importErrorDetails } from '../fb-sync/source';

class PreparationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export async function prepareFirebaseReadDatabase(env: NodeJS.ProcessEnv, args: string[]): Promise<void> {
  const config = readSyncConfig(env);
  if (!config || (config.mode !== 'live' && env.NODE_ENV !== 'test')) {
    throw new PreparationError('SYNC_NOT_CONFIGURED', 'Firebase read mode must be explicitly configured');
  }
  if (args.length !== 3 || args[0] !== '--confirm-reset'
    || args[1] !== config.projectId || args[2] !== config.database) {
    throw new PreparationError('CONFIRMATION_REQUIRED', 'Confirm the Firebase project and PostgreSQL database with --confirm-reset');
  }

  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '10s'");
    const result = await client.query<{ database: string; listener: boolean; importer: boolean }>(
      `SELECT current_database() AS database,
        pg_try_advisory_xact_lock(hashtextextended('firebase-booking-listener', 0)) AS listener,
        pg_try_advisory_xact_lock(hashtextextended('firebase-booking-import', 0)) AS importer`,
    );
    const state = result.rows[0];
    if (!state || state.database !== config.database || !state.listener || !state.importer) {
      throw new PreparationError('DATABASE_OR_LOCK', 'Database mismatch or synchronization is running');
    }
    const existing = await client.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM "FirebaseSyncState"
        UNION ALL SELECT 1 FROM "FirebaseSyncBookingDocument"
        UNION ALL SELECT 1 FROM "FirebaseSyncTripDocument"
        UNION ALL SELECT 1 FROM "FirebaseSyncRecurrenceDocument"
      ) AS present
    `);
    if (existing.rows[0]?.present !== false) {
      throw new PreparationError('SYNC_STATE_EXISTS', 'Database already contains Firebase synchronization state');
    }
    for (const table of ['BookingUser', 'Booking', 'DateCarBooking', 'TripUser', 'Trip', 'Recurrence']) {
      await client.query(`DELETE FROM "${table}"`);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  prepareFirebaseReadDatabase(process.env, process.argv.slice(2))
    .then(() => console.info('[firebase-sync] test bookings, trips and series cleared'))
    .catch(error => {
      console.error('[firebase-sync] database preparation failed',
        error instanceof PreparationError ? { code: error.code } : importErrorDetails(error));
      process.exitCode = 1;
    });
}
