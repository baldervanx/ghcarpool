import { isFirebaseReadOnly, readSyncConfig } from '../fb-sync/config';
import { commitPreview } from '../services/operation-service';

const valid = {
  NODE_ENV: 'development',
  FIREBASE_SYNC: 'emulator',
  FIREBASE_SYNC_PROJECT_ID: 'demo-carpool',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/carpool_test_sync',
};

it('leaves normal PostgreSQL operation untouched', () => {
  expect(readSyncConfig({})).toBeNull();
  expect(isFirebaseReadOnly({})).toBe(false);
});

it('keeps synchronized data read-only even when the listener is stopped', () => {
  expect(isFirebaseReadOnly({ FIREBASE_SYNC: 'off', FIREBASE_READ_ONLY: 'true' })).toBe(true);
  expect(isFirebaseReadOnly(valid)).toBe(true);
  expect(() => isFirebaseReadOnly({ FIREBASE_READ_ONLY: 'yes' })).toThrow();
  expect(() => isFirebaseReadOnly({ FIREBASE_READ_ONLY: 'true', FIREBASE_SYNC: 'invalid' })).toThrow();
});

it('requires an explicitly configured local emulator and disposable database', () => {
  expect(readSyncConfig(valid)).toEqual({ projectId: 'demo-carpool', database: 'carpool_test_sync' });
  for (const env of [
    { ...valid, NODE_ENV: 'production' },
    { ...valid, FIREBASE_SYNC: 'true' },
    { ...valid, FIRESTORE_EMULATOR_HOST: 'example.com:8080' },
    { ...valid, DATABASE_URL: 'postgresql://test:test@localhost/carpool' },
    { ...valid, DATABASE_URL: 'postgresql://test:test@example.com/carpool_test_sync' },
    { ...valid, DATABASE_URL: 'postgresql://test:test@localhost/carpool_test_sync?host=example.com' },
    { ...valid, FIREBASE_SYNC_PROJECT_ID: 'production' },
  ]) expect(() => readSyncConfig(env)).toThrow();
});

it.each([valid, { FIREBASE_SYNC: 'off', FIREBASE_READ_ONLY: 'true' }])(
  'blocks operation commits from alternative transports in read-only mode', async env => {
  jest.replaceProperty(process, 'env', { ...process.env, ...env });
  try {
    const result = await commitPreview({
      userId: 'user', clientId: 'client', transport: 'mcp',
      isAdmin: false, permissions: ['carpool:bookings:write'],
    }, 'booking', 'preview', 'some-key', []);
    expect(result.status).toBe('rejected');
    expect(result.issues[0].code).toBe('FIREBASE_READ_ONLY');
  } finally {
    jest.restoreAllMocks();
  }
});
