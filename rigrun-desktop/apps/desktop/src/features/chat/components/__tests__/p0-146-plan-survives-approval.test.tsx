// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-146 — the defect the mock hid, asserted where the user meets it.
 *
 * codeModeStore.test.ts stubbed `apiFetch` to answer the `approve` command with
 * a body containing `plan`. The real endpoint never does: handleCodeModeAction
 * answers approve and resume with CodeModeStatusResponse — {state, active,
 * summary} — deliberately, "to avoid reading plan fields concurrently with the
 * executor". GET /v1/code/mode, which the 2s poller calls, is the same type.
 *
 * The store then applied `plan: status.plan ?? null` to every response, so:
 *
 *   press Approve  →  the plan panel empties
 *   every poll     →  it stays empty
 *
 * and CodeModePanel renders the step list behind `{plan && …}`, which means the
 * progress display is blank for the entire execution it exists to show. The
 * store test could not see any of that: its fixture answered approve with a
 * plan, so it asserted the fixture back.
 *
 * This drives the REAL panel over the REAL store with the shapes the Go
 * handlers actually write, and reads the rendered step text. Revert the
 * status-only branch in codeModeStore.applyStatus and this file goes red on the
 * pixels, not on an internal field.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));

// P0-218: spread the real module, override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-146: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// P0-225. store-registry is NOT a store — three free functions and two Maps,
// so it takes the `@/lib/api` conversion rather than the store-seeding one.
// `registerStoreReset`/`registerStoreRef` are `Map.set` and safe real;
// `resetAllStores` destroys SecureStorage and purges three localStorage
// prefixes, so it is the named override — the apiFetch/apiFetchRaw rule.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

import { CodeModePanel } from '../code-mode-panel';
import { useCodeModeStore } from '@/stores/codeModeStore';

/** internal/server.CodeModeStatusResponse. */
function statusResponse(state: string) {
  return { state, active: state !== 'Off', summary: `State is ${state}` };
}

/** internal/server.CodeModePlanResponse, as `task` writes it. */
function reviewWithPlan() {
  return {
    ...statusResponse('Review'),
    formatted_plan: '1. Read src/index.ts\n2. Add the toggle',
    plan: {
      id: 'plan-1',
      description: 'Add a dark mode toggle',
      status: 'pending',
      progress: '0/2',
      steps: [
        { id: 's1', description: 'Read src/index.ts', status: 'Pending' },
        { id: 's2', description: 'Add the toggle', status: 'Pending' },
      ],
    },
  };
}

describe('P0-146: the approved plan stays on screen while it executes', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    useCodeModeStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useCodeModeStore.getState().stopPolling();
    useCodeModeStore.getState().reset();
  });

  it('still shows the steps after Approve, whose response carries no plan', async () => {
    // The panel's mount calls fetchStatus() — a status-only GET.
    apiFetchMock.mockResolvedValueOnce(statusResponse('Idle'));
    render(<CodeModePanel />);
    await act(async () => { await Promise.resolve(); });

    // The user submits a task. `task` is the plan-bearing response.
    apiFetchMock.mockResolvedValueOnce(reviewWithPlan());
    await act(async () => { await useCodeModeStore.getState().submitTask('Add a dark mode toggle'); });
    expect(screen.getByText(/Plan: Add a dark mode toggle/)).toBeInTheDocument();
    expect(screen.getByText(/Step 1: Read src\/index\.ts/)).toBeInTheDocument();

    // The user presses Approve. The server answers status-only.
    apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));
    await act(async () => {
      screen.getByRole('button', { name: 'Approve' }).click();
      await Promise.resolve();
    });

    expect(useCodeModeStore.getState().state).toBe('Executing');
    expect(
      screen.queryByText(/Plan: Add a dark mode toggle/),
      'the plan panel emptied the moment the user approved the plan',
    ).toBeInTheDocument();
    expect(screen.getByText(/Step 1: Read src\/index\.ts/)).toBeInTheDocument();
    expect(screen.getByText(/Step 2: Add the toggle/)).toBeInTheDocument();

    // And the Executing controls are the ones on screen, so this is the state
    // whose progress the panel is meant to be showing.
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
  });

  it('still shows the steps after a poll tick, whose GET carries no plan', async () => {
    vi.useFakeTimers();
    try {
      apiFetchMock.mockResolvedValueOnce(statusResponse('Idle'));
      render(<CodeModePanel />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      apiFetchMock.mockResolvedValueOnce(reviewWithPlan());
      await act(async () => { await useCodeModeStore.getState().submitTask('Add a dark mode toggle'); });

      apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));
      await act(async () => { await useCodeModeStore.getState().approve(); });

      for (let i = 0; i < 3; i++) {
        apiFetchMock.mockResolvedValueOnce(statusResponse('Executing'));
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      }

      expect(
        screen.queryByText(/Step 2: Add the toggle/),
        'three polls of a status-only GET blanked the plan the poller was polling for',
      ).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
