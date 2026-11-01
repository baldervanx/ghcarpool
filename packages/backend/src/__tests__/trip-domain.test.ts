import { parseTripLogCommand, resolveTripReading, tripCost } from '../domain/trip';
import { distanceWarnings } from '../services/warning-service';

describe('authoritative trip command and odometer rules', () => {
  it.each([
    [12320, '45', 12345, 25],
    [12398, '05', 12405, 7],
    [12320, '00045', 100045, 87725],
  ])('expands baseline %s suffix %s without losing zeroes', (baseline, suffix, odo, distance) => {
    const result = resolveTripReading(baseline, { finalDigits: String(suffix) });
    if (Number(distance) > 9999) expect(result.issues[0].code).toBe('INVALID_DISTANCE');
    else expect(result).toEqual({ odo, distance, issues: [] });
  });
  it('never interprets equal suffixes as a rollover', () => {
    expect(resolveTripReading(12345, { finalDigits: '45' }).issues[0].code).toBe('AMBIGUOUS_READING');
  });
  it.each([225, 1000])('asks for a full reading if booked distance %s implies more rollovers', booked => {
    expect(resolveTripReading(12320, { finalDigits: '45' }, booked).issues[0].code).toBe('AMBIGUOUS_READING');
  });
  it.each([0, -1, 10000])('rejects distance %s', distance => {
    expect(resolveTripReading(12320, { odo: 12320 + distance }).issues[0].severity).toBe('blocker');
  });
  it('includes exactly 9999 km', () => {
    expect(resolveTripReading(12320, { odo: 22319 }).distance).toBe(9999);
  });
  it('preserves suffix strings and rejects client-derived financial fields', () => {
    expect(parseTripLogCommand({ carId: 'CAR', finalDigits: '05' }).finalDigits).toBe('05');
    expect(() => parseTripLogCommand({ carId: 'CAR', odo: 12345, cost: 0 })).toThrow(/Sträcka och kostnad/);
  });
  it.each([
    { carId: 'CAR', finalDigits: 5 },
    { carId: 'CAR', finalDigits: '' },
    { carId: 'CAR', odo: 12345.5 },
    { carId: 'CAR', odo: Number.MAX_SAFE_INTEGER },
    { carId: 'CAR', odo: 12345, finalDigits: '45' },
    { carId: 'CAR', odo: 12345, userIds: ['A', 'A'] },
    { carId: 'CAR', odo: 12345, userIds: [] },
    { carId: 'CAR', odo: 12345, comment: 'x'.repeat(2001) },
  ])('rejects invalid command %j', command => expect(() => parseTripLogCommand(command)).toThrow());
  it('keeps the command restricted to the core fields', () => {
    expect(parseTripLogCommand({ carId: 'CAR', odo: 12345, bookingId: 'B', comment: 'Note', userIds: ['A'] }))
      .toEqual({ carId: 'CAR', odo: 12345, bookingId: 'B', comment: 'Note', userIds: ['A'] });
  });
});

describe('preserved strict warning boundaries', () => {
  it.each([[80, true], [81, false], [119, false], [120, true]])('100 km booking, actual %s, warns %s', (distance, warns) => {
    expect(distanceWarnings(Number(distance), 100).length > 0).toBe(warns);
  });
  it.each([[3, true], [4, false], [6, false], [7, true]])('5 km booking, actual %s, warns %s', (distance, warns) => {
    expect(distanceWarnings(Number(distance), 5).length > 0).toBe(warns);
  });
  it('warns above, not at, 500 km without a booking', () => {
    expect(distanceWarnings(500)).toEqual([]);
    expect(distanceWarnings(501)[0].code).toBe('LONG_TRIP');
  });
});

describe('nearest cent half-up monetary snapshots', () => {
  it.each([[1, 1.005, 1.01], [3, 0.335, 1.01], [7, 1.5, 10.5], [9999, 0, 0], [1, 1e-7, 0]])(
    '%s km at %s costs %s', (distance, rate, expected) => expect(tripCost(distance, rate)).toBe(expected),
  );
  it.each([-1, NaN, Infinity])('rejects invalid rate %s', rate => expect(() => tripCost(1, rate)).toThrow());
});
