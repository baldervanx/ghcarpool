import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteLatestTrip } from './delete-trip';

type Ref = { collection: string; id: string };
type Data = Record<string, any>;

const firestore = vi.hoisted(() => ({
  collections: {} as Record<string, Record<string, Data>>,
  beforeTransaction: undefined as (() => void) | undefined,
  writes: [] as string[]
}));

vi.mock('@/db/firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => {
  const ref = (collection: string, id: string): Ref => ({ collection, id });
  const snapshot = (reference: Ref) => {
    const data = firestore.collections[reference.collection]?.[reference.id];
    return { id: reference.id, ref: reference, exists: () => !!data, data: () => data };
  };
  return {
    collection: (_db: unknown, name: string) => ({ name }),
    doc: (_db: unknown, name: string, id: string) => ref(name, id),
    refEqual: (a: Ref, b: Ref) => a.collection === b.collection && a.id === b.id,
    where: (_field: string, _op: string, value: Ref) => value,
    query: (collection: { name: string }, car: Ref) => ({ ...collection, car }),
    getDocsFromServer: async (q: { name: string; car: Ref }) => ({
      docs: Object.entries(firestore.collections[q.name] || {})
        .filter(([, data]) => data.car?.id === q.car.id)
        .map(([id]) => snapshot(ref(q.name, id)))
    }),
    runTransaction: async (_db: unknown, callback: (transaction: {
      get: (ref: Ref) => Promise<ReturnType<typeof snapshot>>;
      update: (ref: Ref, data: Data) => void;
      delete: (ref: Ref) => void;
    }) => Promise<void>) => {
      firestore.beforeTransaction?.();
      const writes: Array<() => void> = [];
      await callback({
        get: async reference => snapshot(reference),
        update: (reference, data) => writes.push(() => {
          Object.assign(firestore.collections[reference.collection][reference.id], data);
          firestore.writes.push(`update:${reference.id}`);
        }),
        delete: reference => writes.push(() => {
          delete firestore.collections[reference.collection][reference.id];
          firestore.writes.push(`delete:${reference.id}`);
        })
      });
      writes.forEach(write => write());
    }
  };
});

const car = { collection: 'cars', id: 'car1' };
const owner = { collection: 'users', id: 'user1' };
const trip = { collection: 'trips', id: 'trip1' };
const otherTrip = { collection: 'trips', id: 'other' };

beforeEach(() => {
  firestore.writes = [];
  firestore.beforeTransaction = undefined;
  firestore.collections = {
    trips: {
      older: { car, byUser: owner, odo: 100 },
      trip1: { car, byUser: owner, odo: 110 }
    },
    'date-car-bookings': {
      day1: { car, bookings: [{ id: 'a', logged: trip }, { id: 'b', logged: otherTrip }] },
      day2: { car, bookings: [{ id: 'c', logged: trip }] },
      day3: { car, bookings: [{ id: 'd' }] }
    }
  };
});

describe('deleteLatestTrip', () => {
  it('deletes the trip and unlinks all its bookings without changing other bookings', async () => {
    await deleteLatestTrip('car1', 'trip1', 'user1');
    expect(firestore.collections.trips.trip1).toBeUndefined();
    expect(firestore.collections.trips.older).toBeDefined();
    expect(firestore.collections['date-car-bookings'].day1.bookings).toEqual([
      { id: 'a' }, { id: 'b', logged: otherTrip }
    ]);
    expect(firestore.collections['date-car-bookings'].day2.bookings).toEqual([{ id: 'c' }]);
    expect(firestore.writes).toEqual(['update:day1', 'update:day2', 'delete:trip1']);
  });

  it('also deletes trips without linked bookings', async () => {
    firestore.collections['date-car-bookings'] = {};
    await deleteLatestTrip('car1', 'trip1', 'user1');
    expect(firestore.writes).toEqual(['delete:trip1']);
  });

  it('refuses to delete another user’s trip or a trip that is no longer the latest', async () => {
    await expect(deleteLatestTrip('car1', 'trip1', 'other')).rejects.toThrow('tillhör inte dig');
    firestore.collections.trips.newer = { car, byUser: owner, odo: 120 };
    await expect(deleteLatestTrip('car1', 'trip1', 'user1')).rejects.toThrow('inte längre bilens senaste');
    expect(firestore.writes).toEqual([]);
  });

  it('refuses ambiguous equal odometer readings', async () => {
    firestore.collections.trips.newer = { car, byUser: owner, odo: 110 };
    await expect(deleteLatestTrip('car1', 'trip1', 'user1')).rejects.toThrow('inte längre bilens senaste');
    expect(firestore.writes).toEqual([]);
  });

  it('does not write if the trip changes before the transaction', async () => {
    firestore.beforeTransaction = () => { firestore.collections.trips.trip1.odo = 111; };
    await expect(deleteLatestTrip('car1', 'trip1', 'user1')).rejects.toThrow('har ändrats');
    expect(firestore.writes).toEqual([]);
  });

  it('keeps a booking that was relinked to another trip before the transaction', async () => {
    firestore.beforeTransaction = () => {
      firestore.collections['date-car-bookings'].day1.bookings[0].logged = otherTrip;
    };
    await deleteLatestTrip('car1', 'trip1', 'user1');
    expect(firestore.collections['date-car-bookings'].day1.bookings[0].logged).toEqual(otherTrip);
  });
});
