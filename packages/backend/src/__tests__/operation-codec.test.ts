import { commandHash, jsonValue } from '../services/operation-codec';
import { addCalendarDays, localClock, localTimeInstants } from '../domain/time';

describe('immutable operation commands', () => {
  it('canonicalizes nested object keys but preserves ordered participants and leading zeros', () => {
    expect(commandHash({ b: 2, a: { y: null, x: '05' } }))
      .toBe(commandHash({ a: { x: '05', y: null }, b: 2 }));
    expect(commandHash({ suffix: '05' })).not.toBe(commandHash({ suffix: '5' }));
    expect(commandHash({ ids: ['A', 'B'] })).not.toBe(commandHash({ ids: ['B', 'A'] }));
  });

  it('rejects non-finite values rather than producing success-shaped nulls', () => {
    expect(() => jsonValue({ distance: NaN })).toThrow();
    expect(() => jsonValue({ distance: Infinity })).toThrow();
    expect(jsonValue({ absent: undefined, distance: 0, allowed: false })).toEqual({ allowed: false, distance: 0 });
  });

  it('preserves special JSON property names as data rather than object prototypes', () => {
    const input: unknown = JSON.parse('{"__proto__":{"admin":true},"value":1}');
    const output = jsonValue(input);
    expect(JSON.parse(JSON.stringify(output))).toEqual(input);
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(commandHash(input)).not.toBe(commandHash({ value: 1 }));
  });
});

describe('absolute local booking times', () => {
  it('anchors today to Stockholm rather than process timezone', () => {
    expect(localClock(new Date('2026-10-16T22:30:00Z'))).toEqual({ date: '2026-10-17', minute: 30 });
  });

  it('recognizes nonexistent and ambiguous local minutes', () => {
    expect(localTimeInstants('2026-03-29', 150)).toHaveLength(0);
    expect(localTimeInstants('2026-10-25', 150).map(value => value.toISOString()))
      .toEqual(['2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z']);
  });

  it('preserves adjacent booking boundaries and end-of-day 1440', () => {
    expect(localTimeInstants('2026-10-17', 1440)).toEqual(localTimeInstants('2026-10-18', 0));
    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(localTimeInstants('2026-02-30', 60)).toEqual([]);
    expect(localTimeInstants('2026-10-17', 0.5)).toEqual([]);
  });
});
