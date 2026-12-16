// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
  };
});

import { ModelSelector } from '../model-selector';
import { useModelStore } from '@/stores/modelStore';

describe('BB6 — model picker refreshes installed local models when opened', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    useModelStore.setState({
      localModels: [
        {
          name: 'gemma3:4b',
          size: 3_000_000_000,
          size_human: '3.0 GB',
          digest: 'sha256:aaa',
          modified_at: '2026-12-01T00:00:00Z',
          parameter_size: '4B',
        },
      ],
      cloudModels: [],
      loadingLocal: false,
      loadingCloud: false,
      localError: null,
      cloudError: null,
      cloudConfigured: false,
      localModelStatus: { ollamaHealthy: true, runningModels: [] },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('fetches /models/local on open and shows a model pulled while the app was running', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/models/local') {
        return {
          models: [
            {
              name: 'gemma3:4b',
              size: 3_000_000_000,
              size_human: '3.0 GB',
              digest: 'sha256:aaa',
              modified_at: '2026-12-01T00:00:00Z',
              parameter_size: '4B',
            },
            {
              name: 'gemma4:12b',
              size: 8_200_000_000,
              size_human: '8.2 GB',
              digest: 'sha256:bbb',
              modified_at: '2026-12-02T00:00:00Z',
              parameter_size: '12B',
            },
          ],
        };
      }
      return { models: [], configured: false };
    });

    render(<ModelSelector value="auto" onChange={() => {}} />);

    // Mount should NOT have refetched /models/local because localModels was already populated.
    expect(apiFetchMock).not.toHaveBeenCalledWith('/models/local');

    // Opening the picker triggers a refresh and merges the newly pulled model in.
    fireEvent.click(screen.getByRole('button', { name: /Model:/i }));

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/models/local');
    });
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /gemma4:12b/i })).toBeTruthy();
    });
    expect(screen.getByRole('option', { name: /gemma3:4b/i })).toBeTruthy();
  });
});
