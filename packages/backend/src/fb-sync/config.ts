export function readSyncConfig(env: NodeJS.ProcessEnv = process.env) {
  const mode = env.FIREBASE_SYNC ?? 'off';
  if (mode === 'off') return null;
  if (mode !== 'emulator') throw new Error('FIREBASE_SYNC must be off or emulator');
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') {
    throw new Error('FIREBASE_SYNC is only available in development or test');
  }
  const projectId = env.FIREBASE_SYNC_PROJECT_ID;
  if (!projectId || !/^demo-[a-z0-9-]+$/.test(projectId)) {
    throw new Error('FIREBASE_SYNC_PROJECT_ID must be a demo- project ID');
  }
  const host = env.FIRESTORE_EMULATOR_HOST;
  const match = /^(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})$/.exec(host ?? '');
  if (!match || Number(match[1]) > 65535) {
    throw new Error('FIRESTORE_EMULATOR_HOST must be a local emulator host and port');
  }
  let url: URL;
  try {
    url = new URL(env.DATABASE_URL ?? '');
  } catch {
    throw new Error('FIREBASE_SYNC requires a local test DATABASE_URL');
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || !database.includes('_test_')
    || [...url.searchParams.keys()].some(key => key !== 'schema')
    || (url.searchParams.has('schema') && url.searchParams.get('schema') !== 'public')) {
    throw new Error('FIREBASE_SYNC requires a local database with _test_ in its name');
  }
  return { projectId, database };
}

export function isFirebaseReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.FIREBASE_READ_ONLY ?? 'false';
  if (flag !== 'true' && flag !== 'false') {
    throw new Error('FIREBASE_READ_ONLY must be true or false');
  }
  const syncConfig = readSyncConfig(env);
  return flag === 'true' || syncConfig !== null;
}
