import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppUpdateNotice } from './app-update-notice';

const response = (id: string) => ({ ok: true, json: async () => ({ id }) });

beforeEach(() => {
  vi.stubGlobal('__APP_BUILD_ID__', 'current-build');
  vi.stubGlobal('__APP_VERSION_CHECK_ENABLED__', true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('app version check', () => {
  it('does not request a version on the development server', () => {
    vi.stubGlobal('__APP_VERSION_CHECK_ENABLED__', false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<AppUpdateNotice />);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows an update after returning to the app', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(response('current-build')).mockResolvedValueOnce(response('new-build'));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { render(<AppUpdateNotice />); });
    expect(fetchMock).toHaveBeenCalledWith('/version.json', expect.objectContaining({ cache: 'no-store' }));
    expect(screen.queryByText('Ny version finns')).toBeNull();
    fireEvent.focus(window);
    expect(await screen.findByRole('button', { name: 'Uppdatera appen' })).toBeInTheDocument();
    expect(screen.getByText(/alla sparningar är klara/)).toBeInTheDocument();
  });

  it('reports an invalid response and allows retrying', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      .mockResolvedValueOnce(response('new-build')));
    render(<AppUpdateNotice />);
    fireEvent.click(await screen.findByRole('button', { name: 'Försök igen' }));
    expect(await screen.findByRole('button', { name: 'Uppdatera appen' })).toBeInTheDocument();
  });

  it('retains the update notice when a later check fails', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(response('new-build')).mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    render(<AppUpdateNotice />);
    expect(await screen.findByRole('button', { name: 'Uppdatera appen' })).toBeInTheDocument();
    fireEvent.focus(window);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Uppdatera appen' })).toBeInTheDocument();
  });

  it('checks again while the home page stays open', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response('current-build')).mockResolvedValueOnce(response('new-build')));
    await act(async () => { render(<AppUpdateNotice />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000); });
    expect(screen.getByRole('button', { name: 'Uppdatera appen' })).toBeInTheDocument();
  });
});
