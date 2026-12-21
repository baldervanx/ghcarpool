import {
  listenToBookingChanges, listenToRecurrenceChanges, listenToTripChanges,
  type BookingSnapshotSource,
} from '../fb-sync/booking-listener';
import * as trips from '../fb-sync/trips';
import * as bookings from '../fb-sync/bookings';
import { importErrorDetails } from '../fb-sync/source';

describe('Firebase query window', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-20T12:00:00Z'));
    jest.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('limits each collection at the source using the configured local date', () => {
    const calls: Array<{ collection: string; field: string; value: string | Date }> = [];
    const source: BookingSnapshotSource = {
      collection: collection => ({
        where: (field, _operator, value) => {
          calls.push({ collection, field, value });
          return { onSnapshot: () => () => {} };
        },
      }),
    };
    const stop = [
      listenToBookingChanges(source, 'demo-test'),
      listenToTripChanges(source, 'demo-test'),
      listenToRecurrenceChanges(source, 'demo-test'),
    ];
    expect(calls).toEqual([
      { collection: 'date-car-bookings', field: 'date', value: '2025-12-20' },
      { collection: 'trips', field: 'timestamp', value: new Date('2025-12-19T23:00:00Z') },
      { collection: 'recurrence', field: 'recurringEndDate', value: '2025-12-20' },
    ]);
    stop.forEach(close => close());
  });

  it('keeps the same listener across days without re-reading the query', () => {
    jest.spyOn(bookings, 'importBookingSnapshot').mockResolvedValue();
    const values: Array<string | Date> = [];
    const callbacks: Array<(snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void> = [];
    const unsubscribe = jest.fn();
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: (_field, _operator, value) => {
          values.push(value);
          return { onSnapshot: onNext => { callbacks.push(onNext); return unsubscribe; } };
        },
      }),
    };
    const stop = listenToBookingChanges(source, 'demo-test', undefined, 'Europe/Stockholm');
    jest.advanceTimersByTime(8 * 24 * 60 * 60 * 1000);
    expect(values).toEqual(['2025-12-20']);
    expect(unsubscribe).not.toHaveBeenCalled();
    const data = jest.fn(() => ({}));
    callbacks[0]({ docs: [{ id: 'old', data }] });
    expect(data).toHaveBeenCalledTimes(1);
    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('logs source timestamps, queue time and the same trace for a queued snapshot', async () => {
    let finishFirst!: () => void;
    const importer = jest.spyOn(bookings, 'importBookingSnapshot')
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockResolvedValueOnce();
    type Snapshot = {
      docs: Array<{ id: string; data(): unknown }>;
      docChanges(): Array<{ type: 'modified' | 'removed'; doc: { id: string; updateTime: Date } }>;
    };
    let emit!: (snapshot: Snapshot) => void;
    const source: BookingSnapshotSource = {
      collection: () => ({ where: () => ({
        onSnapshot: onNext => { emit = onNext; return () => {}; },
      }) }),
    };
    const stop = listenToBookingChanges(source, 'demo-test');
    const updateTime = new Date('2026-12-20T11:59:59Z');
    emit({ docs: [], docChanges: () => [{ type: 'modified', doc: { id: 'one', updateTime } }] });
    emit({ docs: [], docChanges: () => [
      { type: 'modified', doc: { id: 'one', updateTime } },
      { type: 'removed', doc: { id: 'two', updateTime } },
    ] });
    jest.advanceTimersByTime(50);
    finishFirst();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const traceId = importer.mock.calls[1][9]?.traceId;
    expect(traceId).toMatch(/^fbsync-/);
    expect(console.info).toHaveBeenCalledWith('[firebase-sync] snapshot received', expect.objectContaining({
      traceId, changes: [
        { type: 'modified', sourceUpdatedAt: updateTime.toISOString() },
        { type: 'removed' },
      ],
    }));
    expect(console.info).toHaveBeenCalledWith('[firebase-sync] snapshot imported', expect.objectContaining({
      traceId, queueMs: 50, totalMs: 50,
    }));
    stop();
  });

  it('uses the last day of February when the current date is a leap day', () => {
    jest.setSystemTime(new Date('2028-02-29T12:00:00Z'));
    const values: Array<string | Date> = [];
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: (_field, _operator, value) => {
          values.push(value);
          return { onSnapshot: () => () => {} };
        },
      }),
    };
    const stop = listenToTripChanges(source, 'demo-test');
    expect(values).toEqual([new Date('2027-02-27T23:00:00Z')]);
    stop();
  });

  it('does not reopen the trip listener at midnight across daylight saving time', () => {
    jest.setSystemTime(new Date('2026-03-29T21:59:00Z'));
    const values: Array<string | Date> = [];
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: (_field, _operator, value) => {
          values.push(value);
          return { onSnapshot: () => () => {} };
        },
      }),
    };
    const stop = listenToTripChanges(source, 'demo-test', undefined, 'Europe/Stockholm');
    jest.advanceTimersByTime(60000);
    expect(values).toEqual([new Date('2025-03-28T23:00:00Z')]);
    stop();
  });

  it('reopens after a listener error and ignores callbacks from the failed listener', () => {
    const callbacks: Array<(snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void> = [];
    const errors: Array<(error: Error) => void> = [];
    const unsubscribe = jest.fn();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: () => ({
          onSnapshot: (onNext, onError) => {
            callbacks.push(onNext);
            errors.push(onError);
            return unsubscribe;
          },
        }),
      }),
    };
    const stop = listenToBookingChanges(source, 'demo-test');
    errors[0](new Error('listener unavailable'));
    jest.advanceTimersByTime(5000);
    expect(callbacks).toHaveLength(2);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    const data = jest.fn();
    callbacks[0]({ docs: [{ id: 'old', data }] });
    expect(data).not.toHaveBeenCalled();
    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });

  it('backs off repeated listener failures and resets after receiving a snapshot', async () => {
    jest.spyOn(bookings, 'importBookingSnapshot').mockResolvedValue();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const callbacks: Array<(snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void> = [];
    const errors: Array<(error: Error) => void> = [];
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: () => ({
          onSnapshot: (onNext, onError) => {
            callbacks.push(onNext);
            errors.push(onError);
            return () => {};
          },
        }),
      }),
    };
    const stop = listenToBookingChanges(source, 'demo-test');
    errors[0](new Error('unavailable'));
    jest.advanceTimersByTime(5000);
    errors[1](new Error('unavailable'));
    jest.advanceTimersByTime(5000);
    expect(callbacks).toHaveLength(2);
    jest.advanceTimersByTime(5000);
    expect(callbacks).toHaveLength(3);
    callbacks[2]({ docs: [] });
    await Promise.resolve();
    errors[2](new Error('unavailable'));
    jest.advanceTimersByTime(5000);
    expect(callbacks).toHaveLength(4);
    stop();
  });

  it('backs off repeated failed imports until a newer snapshot arrives', async () => {
    jest.spyOn(bookings, 'importBookingSnapshot').mockRejectedValue(new Error('private data'));
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    let emit!: (snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void;
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: () => ({ onSnapshot: onNext => { emit = onNext; return () => {}; } }),
      }),
    };
    const stop = listenToBookingChanges(source, 'demo-test');
    emit({ docs: [] });
    await Promise.resolve();
    expect(errors.mock.calls[0][1]).toMatchObject({ retryInMs: 5000 });
    jest.advanceTimersByTime(5000);
    await Promise.resolve();
    expect(errors.mock.calls[1][1]).toMatchObject({ retryInMs: 10000 });
    emit({ docs: [] });
    await Promise.resolve();
    expect(errors.mock.calls[2][1]).toMatchObject({ retryInMs: 5000 });
    stop();
  });

  it('reports safe error type and sync source location without exception contents', () => {
    const error = new TypeError('private booking details');
    error.stack = 'TypeError: private booking details\n    at parse (/app/fb-sync/bookings.js:12:34)';
    expect(importErrorDetails(error)).toEqual({
      code: 'IMPORT_FAILED', errorType: 'TypeError', origin: 'bookings.js:12:34',
    });
  });

  it('uses the latest 30-day boundary when a recent listener reconnects', () => {
    const values: Array<string | Date> = [];
    let fail!: (error: Error) => void;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: (_field, _operator, value) => {
          values.push(value);
          return { onSnapshot: (_onNext, onError) => { fail = onError; return () => {}; } };
        },
      }),
    };
    const stop = listenToBookingChanges(source, 'demo-test', undefined, 'Europe/Stockholm', 'recent');
    expect(values).toEqual(['2026-11-20']);
    jest.advanceTimersByTime(5 * 24 * 60 * 60 * 1000);
    fail(new Error('listener unavailable'));
    jest.advanceTimersByTime(5000);
    expect(values).toEqual(['2026-11-20', '2026-11-25']);
    stop();
  });

  it('moves recent listeners forward every 30 days without a daily reread', () => {
    const calls: Array<{ collection: string; value: string | Date }> = [];
    const close = jest.fn();
    const source: BookingSnapshotSource = {
      collection: collection => ({
        where: (_field, _operator, value) => {
          calls.push({ collection, value });
          return { onSnapshot: () => close };
        },
      }),
    };
    const stops = [
      listenToBookingChanges(source, 'demo-test', undefined, 'Europe/Stockholm', 'recent'),
      listenToTripChanges(source, 'demo-test', undefined, 'Europe/Stockholm', 'recent'),
      listenToRecurrenceChanges(source, 'demo-test', undefined, 'Europe/Stockholm', 'recent'),
    ];
    jest.advanceTimersByTime(29 * 24 * 60 * 60 * 1000);
    expect(calls).toHaveLength(3);
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(calls.slice(3)).toEqual([
      { collection: 'date-car-bookings', value: '2026-12-20' },
      { collection: 'trips', value: new Date('2026-12-19T23:00:00Z') },
      { collection: 'recurrence', value: '2026-12-20' },
    ]);
    expect(close).toHaveBeenCalledTimes(3);
    stops.forEach(stop => stop());
    jest.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
    expect(calls).toHaveLength(6);
  });

  it('retries when opening the scheduled replacement listener fails', () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const close = jest.fn();
    const where = jest.fn()
      .mockReturnValueOnce({ onSnapshot: () => close })
      .mockImplementationOnce(() => { throw new Error('listener unavailable'); })
      .mockReturnValueOnce({ onSnapshot: () => close });
    const source: BookingSnapshotSource = { collection: () => ({ where }) };
    const stop = listenToBookingChanges(source, 'demo-test', undefined, 'Europe/Stockholm', 'recent');
    jest.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
    expect(where).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(5000);
    expect(where).toHaveBeenCalledTimes(3);
    expect(where.mock.calls[2][2]).toBe('2026-12-20');
    stop();
  });

  it.each(['listener error', 'scheduled refresh'])(
    'finishes an interrupted import before processing its replacement snapshot after %s', async reason => {
    let finishFirst!: () => void;
    const importSnapshot = jest.spyOn(bookings, 'importBookingSnapshot')
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockResolvedValueOnce();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const callbacks: Array<(snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void> = [];
    const errors: Array<(error: Error) => void> = [];
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: () => ({
          onSnapshot: (onNext, onError) => {
            callbacks.push(onNext);
            errors.push(onError);
            return () => {};
          },
        }),
      }),
    };
    const states: boolean[] = [];
    const stop = listenToBookingChanges(source, 'demo-test', {
      onCollectionState: (_collection, ready) => states.push(ready),
    }, 'Europe/Stockholm', 'recent');
    callbacks[0]({ docs: [{ id: 'old', data: () => ({}) }] });
    if (reason === 'listener error') {
      errors[0](new Error('listener unavailable'));
      jest.advanceTimersByTime(5000);
    } else {
      jest.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
    }
    callbacks[1]({ docs: [{ id: 'new', data: () => ({}) }] });
    expect(importSnapshot).toHaveBeenCalledTimes(1);
    finishFirst();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(importSnapshot).toHaveBeenCalledTimes(2);
    expect(importSnapshot.mock.calls[1][1][0].id).toBe('new');
    expect(states).toEqual([false, false, false, true]);
    stop();
  });

  it('does not confirm an obsolete trip snapshot while a newer one is waiting', async () => {
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    jest.spyOn(trips, 'importTripSnapshot')
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve; }));
    jest.spyOn(trips, 'inspectTripDocuments').mockReturnValue({ valid: [], invalid: [] });
    let emit!: (snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void;
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: () => ({ onSnapshot: onNext => { emit = onNext; return () => {}; } }),
      }),
    };
    const dependencies: { tripIds?: ReadonlySet<string> } = {};
    const stop = listenToTripChanges(source, 'demo-test', dependencies);
    emit({ docs: [{ id: 'first', data: () => ({}) }] });
    emit({ docs: [{ id: 'second', data: () => ({}) }] });
    finishFirst();
    await Promise.resolve();
    await Promise.resolve();
    expect(dependencies.tripIds).toBeUndefined();
    finishSecond();
    await Promise.resolve();
    await Promise.resolve();
    expect(dependencies.tripIds).toEqual(new Set(['second']));
    stop();
  });

  it('does not confirm a trip that aged out while its snapshot was importing', async () => {
    jest.spyOn(trips, 'importTripSnapshot').mockResolvedValue();
    jest.spyOn(trips, 'inspectTripDocuments').mockReturnValue({ valid: [], invalid: [] });
    let emit!: (snapshot: { docs: ReadonlyArray<{ id: string; data(): unknown }> }) => void;
    const source: BookingSnapshotSource = {
      collection: () => ({
        where: () => ({ onSnapshot: onNext => { emit = onNext; return () => {}; } }),
      }),
    };
    const dependencies: { tripIds?: ReadonlySet<string> } = {};
    const stop = listenToTripChanges(source, 'demo-test', dependencies);
    emit({ docs: [
      { id: 'expired', data: () => ({ timestamp: new Date('2025-12-19T12:00:00Z') }) },
      { id: 'current', data: () => ({ timestamp: new Date('2025-12-20T12:00:00Z') }) },
    ] });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(dependencies.tripIds).toEqual(new Set(['current']));
    stop();
  });
});
