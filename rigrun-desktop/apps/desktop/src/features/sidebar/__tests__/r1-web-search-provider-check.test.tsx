// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw must not be called in unit test');
    }),
  };
});

vi.mock('@/features/settings/voice-settings', () => ({
  VoiceSettings: () => null,
}));
vi.mock('@/features/settings/memory-facts-panel', () => ({
  MemoryFactsPanel: () => null,
}));
vi.mock('@/features/settings/tool-approval-settings', () => ({
  ToolApprovalSettings: () => null,
}));
vi.mock('../system-status-card', () => ({
  SystemStatusCard: () => null,
}));

import { SettingsCapabilitiesTab } from '../settings-capabilities-tab';

describe('R1(d) — Settings web search provider test check', () => {
  beforeEach(() => {
    localStorage.clear();
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/web-search/test') {
        return {
          ok: true,
          blocked: false,
          provider: 'Brave Search',
          results_count: 5,
          latency_ms: 210,
          reason: '',
          provider_order: ['Brave Search API', 'SearxNG', 'DuckDuckGo', 'Brave Search'],
          attempts: [
            { provider: 'Brave Search API', status: 'not_configured', detail: 'BRAVE_API_KEY not set' },
            { provider: 'SearxNG', status: 'unavailable', detail: 'not listening' },
            { provider: 'DuckDuckGo', status: 'error', detail: 'DuckDuckGo bot check (HTTP 202)' },
            { provider: 'Brave Search', status: 'ok', results_count: 5, latency_ms: 210 },
          ],
        };
      }
      return {};
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('calls POST /web-search/test and shows working provider + attempts', async () => {
    render(<SettingsCapabilitiesTab />);

    const btn = screen.getByTestId('web-search-test-button');
    fireEvent.click(btn);

    await waitFor(() => {
      const result = screen.getByTestId('web-search-test-result');
      expect(result.textContent).toContain('Brave Search');
      expect(result.textContent).toContain('5');
      expect(result.textContent).toContain('DuckDuckGo bot check (HTTP 202)');
    });

    expect(apiFetchMock).toHaveBeenCalledWith(
      '/web-search/test',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('shows failure reason when all search providers fail', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/web-search/test') {
        return {
          ok: false,
          blocked: false,
          provider: '',
          results_count: 0,
          latency_ms: 350,
          reason: 'DuckDuckGo bot check (HTTP 202); Brave Search rate limited (HTTP 429)',
          provider_order: ['Brave Search API', 'SearxNG', 'DuckDuckGo', 'Brave Search'],
          attempts: [
            { provider: 'DuckDuckGo', status: 'error', detail: 'DuckDuckGo bot check (HTTP 202)' },
            { provider: 'Brave Search', status: 'error', detail: 'Brave Search rate limited (HTTP 429)' },
          ],
        };
      }
      return {};
    });

    render(<SettingsCapabilitiesTab />);
    fireEvent.click(screen.getByTestId('web-search-test-button'));

    await waitFor(() => {
      const result = screen.getByTestId('web-search-test-result');
      expect(result.textContent).toContain('DuckDuckGo bot check (HTTP 202)');
      expect(result.textContent).toContain('Brave Search rate limited (HTTP 429)');
    });
  });

  it('shows blocked status when Air-gapped mode blocks external search', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/web-search/test') {
        return {
          ok: false,
          blocked: true,
          provider: '',
          results_count: 0,
          latency_ms: 0,
          reason: 'air_gapped',
          provider_order: ['Brave Search API', 'SearxNG', 'DuckDuckGo', 'Brave Search'],
          attempts: [
            {
              provider: 'Policy',
              status: 'blocked',
              detail: 'air_gapped',
            },
          ],
        };
      }
      return {};
    });

    render(<SettingsCapabilitiesTab />);
    fireEvent.click(screen.getByTestId('web-search-test-button'));

    await waitFor(() => {
      const result = screen.getByTestId('web-search-test-result');
      expect(result.textContent).toContain('Air-gapped mode is on');
    });
  });
});
