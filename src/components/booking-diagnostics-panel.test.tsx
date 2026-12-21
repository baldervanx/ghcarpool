import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BookingDiagnosticsPanel } from './booking-diagnostics-panel';
import { clearBookingDiagnostics, startBookingTrace } from '@/lib/booking-diagnostics';

afterEach(() => {
  cleanup();
  clearBookingDiagnostics();
  vi.unstubAllEnvs();
});

describe('BookingDiagnosticsPanel', () => {
  it('is collapsed until opened and can clear the persisted log', async () => {
    vi.stubEnv('VITE_BOOKING_DIAGNOSTICS', 'true');
    startBookingTrace('Bokning');
    render(<BookingDiagnosticsPanel />);

    const toggle = screen.getByRole('button', { name: 'Bokningsdiagnostik' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(toggle);
    expect(screen.getByText(/Bokning startar/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Rensa logg' }));
    expect(screen.getByText('Inga bokningshändelser ännu.')).toBeTruthy();
    expect(localStorage.getItem('booking-diagnostics-v1')).toBeNull();
  });
});
