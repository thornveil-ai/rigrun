// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    apiFetchRaw: vi.fn().mockResolvedValue({ ok: true, body: null }),
  };
});

import { Onboarding } from '../onboarding';

describe('onboarding default model reaches the running server (B1)', () => {
  beforeEach(() => {
    localStorage.clear();
    mockApiFetch.mockReset();
    mockApiFetch.mockImplementation(async (path: string) => {
      if (path === '/health') {
        return { status: 'ok', version: '0.2.0', ollama_status: 'ok', cloud_status: 'not_configured' };
      }
      if (path === '/v1/models') {
        return { data: [{ id: 'gemma3:4b' }] };
      }
      if (path === '/v1/chat/completions') {
        return { choices: [{ message: { content: 'ok' } }] };
      }
      if (path === '/v1/models/default') {
        return { model: 'gemma3:4b' };
      }
      return {};
    });

    const prefs = new Map<string, string>();
    (window as unknown as Record<string, unknown>).rigrun = {
      preferences: {
        get: async (k: string) => prefs.get(k) ?? null,
        set: async (k: string, v: string) => {
          prefs.set(k, v);
        },
        delete: async (k: string) => {
          prefs.delete(k);
        },
      },
      backend: {
        getHealth: async () => ({
          status: 'ok',
          version: '0.2.0',
          ollamaStatus: 'ok',
          cloudStatus: 'not_configured',
        }),
      },
      setup: {
        checkOllama: async () => ({ installed: true, path: '/usr/bin/ollama' }),
        ollamaStatus: async () => ({ running: true }),
        startOllama: async () => ({ ready: true }),
        listModels: async () => ({
          models: [
            { name: 'gemma3:4b', size: 3_338_801_804 },
            { name: 'nomic-embed-text', size: 274_000_000 },
          ],
        }),
        installOllama: async () => ({ success: true }),
        pullModel: async () => ({ success: true }),
        gpuInfo: async () => ({
          present: true,
          name: 'Test GPU',
          type: 'nvidia',
          vramGB: 8,
          vramKnown: true,
          vramSource: 'nvidia-smi',
          detectedAt: '2026-11-16T00:00:00Z',
          error: null,
        }),
        modelStore: async () => ({ path: '/models', confirmed: true, source: 'home', freeBytes: 100e9 }),
        onInstallStatus: () => () => {},
        onPullProgress: () => () => {},
        complete: async () => true,
      },
    };
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
  });

  it('sends PUT /v1/models/default with the chosen model when finishing setup', async () => {
    localStorage.setItem('rigrun_onboarding_step', 'model-select');
    const onComplete = vi.fn();

    render(<Onboarding onComplete={onComplete} />);

    // Select Gemma 3 4B (already installed, so Continue skips download confirmation)
    const card = await screen.findByRole('radio', { name: /Gemma 3 4B/i });
    fireEvent.click(card);

    // Continue from ModelSelectStep -> ModelDownloadStep -> ReadyStep
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));

    // In ModelDownloadStep (installed already) click Continue if shown, then finish on Ready
    await waitFor(() => {
      const dlContinue = screen.queryByRole('button', { name: 'Continue' });
      if (dlContinue) fireEvent.click(dlContinue);
      expect(screen.queryByRole('button', { name: /Start chatting|Skip/i })).not.toBeNull();
    }, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Start chatting|Skip/i }));

    await waitFor(() => expect(onComplete).toHaveBeenCalled());

    const putCall = mockApiFetch.mock.calls.find(
      (c) => c[0] === '/v1/models/default' && (c[1] as RequestInit | undefined)?.method === 'PUT',
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String((putCall![1] as RequestInit).body))).toEqual({ model: 'gemma3:4b' });
  });
});
