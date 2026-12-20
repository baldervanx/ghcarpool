import { startBookingSync } from '../fb-sync/booking-listener';
import { loadLiveCredential } from '../fb-sync/config';
import { Client } from 'pg';
import { cert, initializeApp } from 'firebase-admin/app';

jest.mock('pg', () => ({
  Client: jest.fn().mockImplementation(() => ({
    connect: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ rows: [{ name: 'carpool_read', locked: true }] }),
    on: jest.fn(),
  })),
}));
jest.mock('../db/prisma', () => ({
  __esModule: true,
  default: {
    settings: { findUnique: jest.fn().mockResolvedValue(null) },
    firebaseSyncState: { findUnique: jest.fn().mockResolvedValue({ projectId: 'carpool-prod' }) },
  },
}));
jest.mock('../fb-sync/config', () => ({
  ...jest.requireActual('../fb-sync/config'),
  loadLiveCredential: jest.fn(),
}));
jest.mock('firebase-admin/app', () => ({
  cert: jest.fn().mockReturnValue({ token: 'test-credential' }),
  initializeApp: jest.fn().mockReturnValue({ name: 'firebase-booking-sync' }),
}));
jest.mock('firebase-admin/firestore', () => ({
  getFirestore: jest.fn().mockReturnValue({
    collection: () => ({ where: () => ({ onSnapshot: () => () => {} }) }),
  }),
}));

const config = {
  mode: 'live', projectId: 'carpool-prod', database: 'carpool_read',
  credentialPath: '/run/secrets/firebase.json',
} as const;
const account = {
  projectId: 'carpool-prod', clientEmail: 'sync@carpool-prod.iam.gserviceaccount.com', privateKey: 'test-key',
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.mocked(loadLiveCredential).mockReturnValue(account);
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it('starts the live listener using the validated service account and approved project', async () => {
  await startBookingSync(config);
  expect(loadLiveCredential).toHaveBeenCalledWith(config);
  expect(cert).toHaveBeenCalledWith(account);
  expect(initializeApp).toHaveBeenCalledWith({
    projectId: config.projectId, credential: { token: 'test-credential' },
  }, 'firebase-booking-sync');
});

it('fails before connecting to PostgreSQL when the service-account key is invalid', async () => {
  jest.mocked(cert).mockImplementationOnce(() => { throw new Error('private-test-value'); });
  await expect(startBookingSync(config)).rejects.toThrow('Invalid Firebase service-account credentials');
  expect(Client).not.toHaveBeenCalled();
  expect(initializeApp).not.toHaveBeenCalled();
});
