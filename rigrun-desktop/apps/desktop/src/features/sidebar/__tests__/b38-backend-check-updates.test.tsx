// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

vi.mock('@/lib/preference-store', () => ({
  readPreference: vi.fn(async () => null),
  writePreference: vi.fn(async () => {}),
  deletePreference: vi.fn(async () => {}),
  isElectronAvailable: () => true,
  SecretStorageUnavailableError: class extends Error {},
  SECRET_STORAGE_REFUSAL_REMEDY: 'remedy',
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    refreshBackendUrlCache: vi.fn(async () => {}),
    DEFAULT_BACKEND_URL: 'http://localhost:8787',
    apiFetch: vi.fn(async () => {
      throw new Error('apiFetch must not run unstubbed');
    }),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw must not run unstubbed');
    }),
  };
});

import { SettingsBackendTab } from '../settings-backend-tab';

const checkForUpdatesMock = vi.fn();

beforeEach(() => {
  checkForUpdatesMock.mockReset();
  (globalThis as { rigrun?: unknown }).rigrun = {
    updates: {
      checkForUpdates: checkForUpdatesMock,
    },
  };
});

afterEach(() => {
  cleanup();
  delete (globalThis as { rigrun?: unknown }).rigrun;
  vi.clearAllMocks();
});

describe('B38: Settings > Backend > Updates provides a manual Check for updates button', () => {
  it('answers that Air-gapped mode is on when updates:check refuses under Air-gapped posture', async () => {
    checkForUpdatesMock.mockResolvedValueOnce({
      checked: false,
      available: false,
      reason: 'Air-gapped mode is on. Turn it off in Settings > Routing to check for updates.',
    });

    render(<SettingsBackendTab />);

    const btn = screen.getByRole('button', { name: 'Check for updates' });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(checkForUpdatesMock).toHaveBeenCalledTimes(1);
      expect(
        screen.getByText(/Air-gapped mode is on\. Turn it off in Settings > Routing to check for updates\./i),
      ).toBeInTheDocument();
    });
  });

  it('reports up-to-date and available verdicts from updates:check', async () => {
    checkForUpdatesMock
      .mockResolvedValueOnce({ checked: true, available: false, version: '1.0.0' })
      .mockResolvedValueOnce({ checked: true, available: true, version: '1.2.0' });

    render(<SettingsBackendTab />);

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => {
      expect(screen.getByText('RigRun is up to date.')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => {
      expect(screen.getByText('Version 1.2.0 is available.')).toBeInTheDocument();
    });
  });

  it('shows a clean human sentence instead of a raw ENOENT path when app-update.yml is absent in an unpacked build', async () => {
    checkForUpdatesMock
      .mockResolvedValueOnce({
        checked: false,
        available: false,
        reason: 'this build does not include an update feed',
      })
      .mockResolvedValueOnce({
        checked: false,
        available: false,
        error:
          "Error: ENOENT: no such file or directory, open 'C:\\Users\\Jesse\\AppData\\Local\\Temp\\win-unpacked\\resources\\app-update.yml'",
      });

    render(<SettingsBackendTab />);

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => {
      const status = screen.getByRole('status');
      expect(status).toHaveTextContent(
        'Could not check for updates: this build does not include an update feed.',
      );
      expect(status.textContent).not.toMatch(/ENOENT|app-update\.yml|C:\\/i);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => {
      const status = screen.getByRole('status');
      expect(status).toHaveTextContent(
        'Could not check for updates: this build does not include an update feed.',
      );
      expect(status.textContent).not.toMatch(/ENOENT|app-update\.yml|C:\\/i);
    });
  });

  it('S12: states clearly that automatic update checks are off by default and keeps the Experimental checkbox unchecked', async () => {
    const prefStore = await import('@/lib/preference-store');
    vi.mocked(prefStore.readPreference).mockImplementation(async (key: string) => {
      if (key === 'show_experimental_features') return 'true';
      return null;
    });

    render(<SettingsBackendTab />);

    expect(screen.getByText(/Automatic update checks are off by default/i)).toBeInTheDocument();
    expect(screen.getByText(/Never checks while Air-gapped mode is on\./i)).toBeInTheDocument();

    const checkbox = await screen.findByRole('checkbox', {
      name: /Check for updates automatically/i,
    });
    expect(checkbox).not.toBeChecked();
  });

  it('U7: turns offline net::ERR_NAME_NOT_RESOLVED into plain connection wording', async () => {
    checkForUpdatesMock
      .mockResolvedValueOnce({
        checked: false,
        available: false,
        reason: 'could not reach the update server — check your internet connection',
      })
      .mockResolvedValueOnce({
        checked: false,
        available: false,
        error: 'net::ERR_NAME_NOT_RESOLVED',
      })
      .mockRejectedValueOnce(new Error('net::ERR_INTERNET_DISCONNECTED'));

    render(<SettingsBackendTab />);

    for (let i = 0; i < 3; i++) {
      fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
      await waitFor(() => {
        const status = screen.getByRole('status');
        expect(status.textContent).toMatch(/could not reach the update server/i);
        expect(status.textContent).toMatch(/connection/i);
        expect(status.textContent).not.toMatch(/net::ERR_/i);
      });
    }
  });
});
