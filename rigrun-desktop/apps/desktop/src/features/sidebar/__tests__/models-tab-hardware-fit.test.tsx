// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';

const { mockApiFetch, mockApiFetchRaw } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockApiFetchRaw: vi.fn().mockResolvedValue({ ok: true, body: null }),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    apiFetchRaw: mockApiFetchRaw,
    getBackendUrl: vi.fn().mockReturnValue(''),
    getBackendUrlAsync: vi.fn().mockResolvedValue(''),
    getFileApiBase: vi.fn().mockReturnValue(''),
    API_BASE: '',
  };
});

import { useModelStore } from '@/stores/modelStore';
import { SettingsModelsTab } from '../settings-models-tab';

describe('B31: SettingsModelsTab respects 16 GB registry VRAM and never claims fitUnknown while GPU probe is still in flight', () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
    mockApiFetchRaw.mockReset();
    mockApiFetchRaw.mockResolvedValue({ ok: true, body: null });
    delete (window as unknown as Record<string, unknown>).rigrun;
    useModelStore.setState({
      recommendation: null,
      recommendationKnown: null,
      vramKnown: null,
      gpuInfo: null,
      localModels: [],
      pullProgress: {},
    });
  });

  afterEach(() => cleanup());

  it('does not falsely claim graphics memory could not be read or enable 44 GB downloads while status/recommended requests are still pending', async () => {
    const neverSettles = new Promise<never>(() => {});
    mockApiFetch.mockImplementation((path: string) => {
      if (path === '/models/local') return Promise.resolve({ models: [] });
      if (path === '/models/cloud') return Promise.resolve({ configured: false, models: [] });
      if (path === '/health') return Promise.resolve({ air_gapped: false });
      if (path === '/models/local/status' || path === '/models/local/recommended') {
        return neverSettles;
      }
      return Promise.resolve({});
    });

    render(<SettingsModelsTab />);
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledWith('/models/local'));

    expect(
      screen.queryByText(/could not read this PC's graphics memory/i),
    ).toBeNull();

    const llama70bDownload = screen.queryByRole('button', { name: /Download llama3\.3:70b/i }) as HTMLButtonElement | null;
    if (llama70bDownload) {
      expect(llama70bDownload.disabled).toBe(true);
    }
  });

  it('recognises AMD Radeon RX 9070 XT 16 GB from /models/local even before slow /models/local/status finishes and marks 44 GB models too large', async () => {
    const neverSettles = new Promise<never>(() => {});
    mockApiFetch.mockImplementation((path: string) => {
      if (path === '/models/local') {
        return Promise.resolve({
          models: [],
          gpu: {
            name: 'AMD Radeon RX 9070 XT',
            vram_gb: 16,
            vram_known: true,
            vram_source: 'windows-registry-qwMemorySize',
            is_available: true,
            type: 'amd',
          },
        });
      }
      if (path === '/models/cloud') return Promise.resolve({ configured: false, models: [] });
      if (path === '/health') return Promise.resolve({ air_gapped: false });
      if (path === '/models/local/status' || path === '/models/local/recommended') {
        return neverSettles;
      }
      return Promise.resolve({});
    });

    render(<SettingsModelsTab />);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Download llama3\.3:70b/i })).toBeNull();
    });

    expect(screen.queryByText(/could not read this PC's graphics memory/i)).toBeNull();
    expect(screen.getAllByText(/Too large for this PC/i).length).toBeGreaterThan(0);
    const gemma12bBtn = screen.getByRole('button', { name: /Download gemma3:12b/i }) as HTMLButtonElement;
    expect(gemma12bBtn.disabled).toBe(false);
  });
});
