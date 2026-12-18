// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';

const apiFetch = vi.fn();
// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    getBackendUrl: () => 'http://localhost:8787',
    getApiBaseLive: () => 'http://localhost:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { RoutingSettings } from '../routing-settings';

/**
 * FINISH.md P3-166, the second half — stale health data must say it is stale.
 *
 * The 30-second poll's catch block read, verbatim, "Silently ignore health poll
 * failures", and did exactly that: the numbers already on screen stayed there,
 * under a heading that promises real-time status refreshed every 30s, for as
 * long as the backend stayed unreachable. A panel whose entire job is to say
 * whether things are up cannot answer "is this current?" with silence -- the
 * failure mode was indistinguishable from everything being fine.
 *
 * The stale reading is KEPT deliberately. The last known state is more useful
 * than an empty list, and 32F already made this panel faithful about what it
 * does know. What it needed was to stop implying the reading is fresh.
 */
const GET_CONFIG = {
  slider_position: 0.5,
  enabled_tiers: ['Cache', 'Local', 'Auto', 'Cloud', 'Haiku', 'Sonnet', 'Opus', 'GPT-4o'],
  daily_budget_cents: 0,
  daily_spent_cents: 0,
  session_budget_cents: 0,
  session_spent_cents: 0,
  budget_enforced: true,
  paranoid_mode: false,
};

const HEALTH_OK = {
  providers: [
    { tier: 'Local', state: 'closed', avg_latency_ms: 45, latency_estimated: false, last_check: '2026-01-01T00:00:00Z' },
  ],
};

describe('P3-166 — the routing health panel admits when it is not refreshing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('says nothing while the poll keeps landing', async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/routing/health') return HEALTH_OK;
      if (path === '/routing/config') return GET_CONFIG;
      return {};
    });

    render(<RoutingSettings />);
    await waitFor(() => expect(screen.getByText('Routing Settings')).toBeTruthy());

    await act(async () => {
      vi.advanceTimersByTime(31_000);
      await Promise.resolve();
    });

    expect(screen.queryByTestId('routing-health-stale')).toBeNull();
  });

  it('says so when the 30s refresh stops getting through', async () => {
    let pollCount = 0;
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/routing/health') {
        pollCount += 1;
        // The first call is the initial load; every poll after it fails.
        if (pollCount > 1) throw new Error('backend unreachable');
        return HEALTH_OK;
      }
      if (path === '/routing/config') return GET_CONFIG;
      return {};
    });

    render(<RoutingSettings />);
    await waitFor(() => expect(screen.getByText('Routing Settings')).toBeTruthy());
    expect(screen.queryByTestId('routing-health-stale')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(31_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByTestId('routing-health-stale')).toBeTruthy());

    // The last known reading is still on screen — this is a staleness notice,
    // not a wipe.
    expect(screen.getAllByText('Local').length).toBeGreaterThan(0);
  });
});
