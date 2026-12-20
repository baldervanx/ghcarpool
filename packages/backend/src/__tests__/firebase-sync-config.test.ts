import { isFirebaseReadOnly, loadLiveCredential, readSyncConfig } from '../fb-sync/config';
import { commitPreview } from '../services/operation-service';

const valid = {
  NODE_ENV: 'development',
  FIREBASE_SYNC: 'emulator',
  FIREBASE_SYNC_PROJECT_ID: 'demo-carpool',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/carpool_test_sync',
};
const live = {
  NODE_ENV: 'production',
  FIREBASE_SYNC: 'live',
  FIREBASE_SYNC_PROJECT_ID: 'carpool-prod',
  FIREBASE_SYNC_APPROVED_PROJECT_ID: 'carpool-prod',
  FIREBASE_SYNC_APPROVED_DATABASE: 'carpool_read',
  FIREBASE_SYNC_APPROVED_DATABASE_HOST: 'db',
  FIREBASE_SYNC_APPROVED_DATABASE_PORT: '5432',
  GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/firebase.json',
  DATABASE_URL: 'postgresql://test:test@db:5432/carpool_read',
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
  expect(readSyncConfig(valid)).toEqual({ mode: 'emulator', projectId: 'demo-carpool', database: 'carpool_test_sync' });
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

it('allows live read synchronization only for an explicitly approved project and database', () => {
  expect(readSyncConfig(live)).toEqual({
    mode: 'live', projectId: 'carpool-prod', database: 'carpool_read',
    credentialPath: '/run/secrets/firebase.json',
  });
  expect(isFirebaseReadOnly(live)).toBe(true);
  for (const env of [
    { ...live, NODE_ENV: 'development' },
    { ...live, FIREBASE_SYNC_APPROVED_PROJECT_ID: 'other-project' },
    { ...live, FIREBASE_SYNC_APPROVED_DATABASE: 'other' },
    { ...live, FIREBASE_SYNC_APPROVED_DATABASE_HOST: 'other' },
    { ...live, FIREBASE_SYNC_APPROVED_DATABASE_PORT: '5433' },
    { ...live, FIREBASE_SYNC_PROJECT_ID: 'demo-carpool', FIREBASE_SYNC_APPROVED_PROJECT_ID: 'demo-carpool' },
    { ...live, FIRESTORE_EMULATOR_HOST: 'localhost:8080' },
    { ...live, FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' },
    { ...live, DATASTORE_EMULATOR_HOST: 'localhost:8081' },
    { ...live, GCLOUD_PROJECT: 'other-project' },
    { ...live, GOOGLE_CLOUD_PROJECT: 'other-project' },
    { ...live, GOOGLE_APPLICATION_CREDENTIALS: 'relative.json' },
    { ...live, GOOGLE_APPLICATION_CREDENTIALS: '' },
    { ...live, DATABASE_URL: `${live.DATABASE_URL}?host=other` },
    { ...live, DATABASE_URL: `${live.DATABASE_URL}?schema=public&schema=other` },
  ]) expect(() => readSyncConfig(env)).toThrow();
});

it('validates the live credential project without exposing credential contents on failure', () => {
  const config = { projectId: 'carpool-prod', credentialPath: '/run/secrets/firebase.json' };
  const account = {
    type: 'service_account', project_id: config.projectId,
    client_email: 'sync@carpool-prod.iam.gserviceaccount.com', private_key: 'private-test-value',
  };
  expect(loadLiveCredential(config, () => JSON.stringify(account))).toEqual({
    projectId: config.projectId, clientEmail: account.client_email, privateKey: account.private_key,
  });
  for (const value of [
    { ...account, project_id: 'other-project' },
    { ...account, client_email: 'sync@other-project.iam.gserviceaccount.com' },
    { ...account, type: 'authorized_user' },
    { ...account, private_key: '' },
  ]) expect(() => loadLiveCredential(config, () => JSON.stringify(value)))
    .toThrow('Firebase service-account credentials do not match the approved project');
  expect(() => loadLiveCredential(config, () => { throw new Error('private-test-value'); }))
    .toThrow('Cannot read Firebase service-account credentials');
});

it.each([valid, live, { FIREBASE_SYNC: 'off', FIREBASE_READ_ONLY: 'true' }])(
  'blocks operation commits from alternative transports in read-only mode', async env => {
  jest.replaceProperty(process, 'env', { ...env });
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
