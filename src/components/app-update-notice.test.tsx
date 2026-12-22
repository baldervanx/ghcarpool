import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppUpdateNotice } from './app-update-notice';

const response = (id: string) => ({
  ok: true,
  json: async () => ({ id }),
});

beforeEach(() => {
  vi.stubEnv('BASE_URL', '/');
  vi.stubGlobal('__APP_BUILD_ID__', 'current-build');
  vi.stubGlobal('__APP_VERSION_CHECK_ENABLED__', true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('app version check', () => {
  it('does not check for a version on the development server', () => {
    vi.stubGlobal('__APP_VERSION_CHECK_ENABLED__', false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<AppUpdateNotice />);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not show an update for the current build', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response('current-build'));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { render(<AppUpdateNotice />); });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith('/version.json', expect.objectContaining({ cache: 'no-store' }));
    expect(screen.queryByRole('button', { name: 'Uppdatera appen' })).toBeNull();
  });

  it('offers an update after returning to the app when the build changes', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response('current-build'))
      .mockResolvedValueOnce(response('new-build'));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { render(<AppUpdateNotice />); });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(screen.queryByText('Ny version finns')).toBeNull();
    fireEvent.focus(window);
    expect(await screen.findByRole('button', { name: 'Uppdatera appen' })).not.toBeNull();
    expect(screen.getByText(/alla sparningar är klara/)).not.toBeNull();
  });

  it('reports an invalid response and allows retrying', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      .mockResolvedValueOnce(response('new-build'));
    vi.stubGlobal('fetch', fetchMock);
    render(<AppUpdateNotice />);

    fireEvent.click(await screen.findByRole('button', { name: 'Försök igen' }));
    expect(await screen.findByRole('button', { name: 'Uppdatera appen' })).not.toBeNull();
  });

  it('retains the update notice if a later check fails', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response('new-build'))
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    render(<AppUpdateNotice />);

    expect(await screen.findByRole('button', { name: 'Uppdatera appen' })).not.toBeNull();
    fireEvent.focus(window);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Uppdatera appen' })).not.toBeNull();
  });

  it('checks again while the home page stays open', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response('current-build'))
      .mockResolvedValueOnce(response('new-build'));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { render(<AppUpdateNotice />); });

    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000); });
    expect(screen.getByRole('button', { name: 'Uppdatera appen' })).not.toBeNull();
  });
});
