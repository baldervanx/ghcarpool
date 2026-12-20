import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ServiceAccount } from 'firebase-admin/app';

export function readSyncConfig(env: NodeJS.ProcessEnv = process.env) {
  const mode = env.FIREBASE_SYNC ?? 'off';
  if (mode === 'off') return null;
  if (mode !== 'emulator' && mode !== 'live') throw new Error('FIREBASE_SYNC must be off, emulator or live');
  const projectId = env.FIREBASE_SYNC_PROJECT_ID;
  if (!projectId || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) throw new Error('Invalid Firebase project ID');
  let url: URL;
  try {
    url = new URL(env.DATABASE_URL ?? '');
  } catch {
    throw new Error('FIREBASE_SYNC requires a valid DATABASE_URL');
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !url.hostname || !database || database.includes('/')
    || [...url.searchParams.keys()].some(key => key !== 'schema')
    || url.searchParams.getAll('schema').some(value => value !== 'public')) {
    throw new Error('FIREBASE_SYNC requires a PostgreSQL database using the public schema');
  }
  if (mode === 'emulator') {
    if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') {
      throw new Error('FIREBASE_SYNC emulator is only available in development or test');
    }
    if (!projectId.startsWith('demo-')) throw new Error('Emulator requires a demo- project ID');
    const match = /^(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(env.FIRESTORE_EMULATOR_HOST ?? '');
    if (!match || Number(match[1]) > 65535) throw new Error('Emulator requires a local Firestore host and port');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !database.includes('_test_')) {
      throw new Error('Emulator requires a local database with _test_ in its name');
    }
    return { mode, projectId, database } as const;
  }
  if (env.NODE_ENV !== 'production' || projectId.startsWith('demo-')
    || env.FIREBASE_SYNC_APPROVED_PROJECT_ID !== projectId
    || env.FIREBASE_SYNC_APPROVED_DATABASE !== database
    || env.FIREBASE_SYNC_APPROVED_DATABASE_HOST !== url.hostname
    || env.FIREBASE_SYNC_APPROVED_DATABASE_PORT !== (url.port || '5432')) {
    throw new Error('Live Firebase sync requires an explicitly approved project and database in production');
  }
  if (env.FIRESTORE_EMULATOR_HOST || env.FIREBASE_AUTH_EMULATOR_HOST || env.DATASTORE_EMULATOR_HOST
    || (env.GOOGLE_CLOUD_PROJECT && env.GOOGLE_CLOUD_PROJECT !== projectId)
    || (env.GCLOUD_PROJECT && env.GCLOUD_PROJECT !== projectId)) {
    throw new Error('Live Firebase sync rejects emulator or conflicting project settings');
  }
  const credentialPath = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credentialPath || !isAbsolute(credentialPath)) {
    throw new Error('Live Firebase sync requires an absolute service-account credential path');
  }
  return { mode, projectId, database, credentialPath } as const;
}

export function loadLiveCredential(
  config: { projectId: string; credentialPath: string },
  read: (path: string, encoding: 'utf8') => string = readFileSync,
): ServiceAccount {
  let value: unknown;
  try {
    value = JSON.parse(read(config.credentialPath, 'utf8'));
  } catch {
    throw new Error('Cannot read Firebase service-account credentials');
  }
  if (!value || typeof value !== 'object'
    || !('type' in value) || value.type !== 'service_account'
    || !('project_id' in value) || value.project_id !== config.projectId
    || !('client_email' in value) || typeof value.client_email !== 'string'
    || !value.client_email.endsWith(`@${config.projectId}.iam.gserviceaccount.com`)
    || !('private_key' in value) || typeof value.private_key !== 'string' || !value.private_key) {
    throw new Error('Firebase service-account credentials do not match the approved project');
  }
  return { projectId: config.projectId, clientEmail: value.client_email, privateKey: value.private_key };
}

export function isFirebaseReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.FIREBASE_READ_ONLY ?? 'false';
  if (flag !== 'true' && flag !== 'false') {
    throw new Error('FIREBASE_READ_ONLY must be true or false');
  }
  const syncConfig = readSyncConfig(env);
  return flag === 'true' || syncConfig !== null;
}
