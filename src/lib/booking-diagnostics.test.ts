import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  localStorage.clear();
});

describe('booking diagnostics', () => {
  it('does not record anything in normal builds', async () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'false');
    const diagnostics = await import('./booking-diagnostics');
    diagnostics.startBookingTrace('Bokning').log('Transaktion startar');
    diagnostics.recordBookingDiagnostic('Bokningslyssnare: snapshot mottagen');
    expect(diagnostics.getBookingDiagnostics()).toEqual([]);
    expect(localStorage.length).toBe(0);
  });

  it('restores and clears the log across app reloads', async () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
    const first = await import('./booking-diagnostics');
    first.startBookingTrace('Bokning').log('Transaktion startar');
    first.recordBookingDiagnostic('Bokningslyssnare: snapshot mottagen');
    const saved = first.getBookingDiagnostics();

    vi.resetModules();
    const reloaded = await import('./booking-diagnostics');
    expect(reloaded.getBookingDiagnostics()).toEqual(saved);
    reloaded.startBookingTrace('Radering');
    expect(reloaded.getBookingDiagnostics().at(-1)?.text).toContain('#2');
    reloaded.clearBookingDiagnostics();

    vi.resetModules();
    const cleared = await import('./booking-diagnostics');
    expect(cleared.getBookingDiagnostics()).toEqual([]);
  });

  it('notifies subscribers and keeps only bounded, sanitized diagnostics', async () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
    const diagnostics = await import('./booking-diagnostics');
    const listener = vi.fn();
    const unsubscribe = diagnostics.subscribeToBookingDiagnostics(listener);
    const trace = diagnostics.startBookingTrace('Bokning');
    for (let i = 0; i < 1000; i++) trace.log('Väntar');
    trace.error('Misslyckades', { code: 'permission-denied', message: 'private data' });

    expect(diagnostics.getBookingDiagnostics()).toHaveLength(1000);
    expect(diagnostics.getBookingDiagnostics().at(-1)?.text).toContain('felkod=permission-denied');
    expect(diagnostics.getBookingDiagnostics().at(-1)?.text).not.toContain('private data');
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });

  it('reports unavailable storage without interrupting an operation', async () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
    const diagnostics = await import('./booking-diagnostics');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
    expect(() => diagnostics.startBookingTrace('Bokning').log('Transaktion startar')).not.toThrow();
    expect(diagnostics.getBookingDiagnostics()).toHaveLength(2);
    expect(diagnostics.getBookingDiagnosticState().persistenceWarning).toContain('bara i minnet');
  });

  it('reports an invalid saved log rather than silently replacing it', async () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
    localStorage.setItem('booking-diagnostics-v1', '{invalid');
    const diagnostics = await import('./booking-diagnostics');
    diagnostics.startBookingTrace('Bokning');
    expect(diagnostics.getBookingDiagnosticState().persistenceWarning).toContain('Kunde inte läsa');
    expect(localStorage.getItem('booking-diagnostics-v1')).toBe('{invalid');
  });
});
