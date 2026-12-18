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
      throw new Error('B36: apiFetchRaw reached the network in an offline About test');
    }),
  };
});

import { SettingsDialog } from '@/features/sidebar/settings-dialog';
import { __resetModalLayersForTest } from '@/hooks/use-modal-layer';

describe('B36 — About offers the licence, open-source notices, and source address', () => {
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

  it('About offers the licence and the notices', async () => {
    const openLegalDoc = vi.fn().mockResolvedValue({ ok: true, error: null });
    (window as unknown as { rigrun?: unknown }).rigrun = {
      file: { openLegalDoc },
    };

    render(<SettingsDialog isOpen onClose={() => {}} initialTab="about" />);

    const noticesBtn = screen.getByRole('button', { name: 'Open-source notices' });
    fireEvent.click(noticesBtn);
    await waitFor(() => expect(openLegalDoc).toHaveBeenCalledWith('thirdParty'));

    const licenceBtn = screen.getByRole('button', { name: 'Read the licence' });
    fireEvent.click(licenceBtn);
    await waitFor(() => expect(openLegalDoc).toHaveBeenCalledWith('licence'));

    expect(screen.getByText(/thornveil-ai\/rigrun/)).toBeDefined();
  });

  it('prints the error when a legal document cannot be opened', async () => {
    const openLegalDoc = vi
      .fn()
      .mockResolvedValue({ ok: false, error: 'The file does not exist' });
    (window as unknown as { rigrun?: unknown }).rigrun = {
      file: { openLegalDoc },
    };

    render(<SettingsDialog isOpen onClose={() => {}} initialTab="about" />);

    fireEvent.click(screen.getByRole('button', { name: 'Read the licence' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('The file does not exist');
    });
  });
});
