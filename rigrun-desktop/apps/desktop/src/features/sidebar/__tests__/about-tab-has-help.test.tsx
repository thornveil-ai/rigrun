// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getFileApiBase: () => 'http://127.0.0.1:8787/api/v1',
    getBackendUrlAsync: async () => 'http://127.0.0.1:8787',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('B37: apiFetchRaw reached the network in an offline Help test');
    }),
  };
});

import { SettingsDialog } from '@/features/sidebar/settings-dialog';
import { __resetModalLayersForTest } from '@/hooks/use-modal-layer';

describe('B37 — Get help lands on help that works offline', () => {
  const prevRigrun = (window as unknown as { rigrun?: unknown }).rigrun;

  beforeEach(() => {
    __resetModalLayersForTest();
    document.body.replaceChildren();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (q: string) => ({
        matches: false,
        media: q,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  });

  afterEach(() => {
    cleanup();
    __resetModalLayersForTest();
    (window as unknown as { rigrun?: unknown }).rigrun = prevRigrun;
    vi.clearAllMocks();
  });

  it('Get help lands on help that works', async () => {
    const openDataDir = vi.fn().mockResolvedValue({ ok: true, error: null });
    (window as unknown as { rigrun?: unknown }).rigrun = {
      file: { openDataDir },
    };

    const { unmount } = render(<SettingsDialog isOpen onClose={() => {}} initialTab="about" />);

    expect(screen.getByRole('heading', { name: 'Help' })).toBeDefined();

    fireEvent.click(
      screen.getByRole('button', { name: "Open the folder with RigRun's data and logs" }),
    );
    await waitFor(() => expect(openDataDir).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Check what is working on this PC' }));
    const capTabs = screen.getAllByRole('tab', { name: 'Capabilities' });
    expect(capTabs.length).toBeGreaterThan(0);
    for (const tab of capTabs) {
      expect(tab.getAttribute('aria-selected')).toBe('true');
    }

    unmount();

    render(<SettingsDialog isOpen onClose={() => {}} initialTab="about" />);
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }));
    const genTabs = screen.getAllByRole('tab', { name: 'General' });
    expect(genTabs.length).toBeGreaterThan(0);
    for (const tab of genTabs) {
      expect(tab.getAttribute('aria-selected')).toBe('true');
    }
  });
});
