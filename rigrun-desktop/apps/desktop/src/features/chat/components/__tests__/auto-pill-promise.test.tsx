// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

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
    apiFetch: vi.fn().mockResolvedValue({}),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    apiErrorStatus: () => undefined,
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ModelSelector } from '../model-selector';
import { useModelStore } from '@/stores/modelStore';

/**
 * FINISH.md P3-133 — the Auto pill must name what will actually answer, or name
 * nothing.
 *
 * It used to name a model it had no way to know. `autoResolvedModel` picked a
 * LOCAL model — the served default, else the one tagged 'best', else the first
 * in the list — and rendered `→ Gemma4 E4B` beside the Auto pill BEFORE the
 * user had typed the message the router decides on. Auto weighs the prompt's
 * complexity, the slider, the budget, the circuit breakers and the
 * classification; the pill saw none of those, because none of them exist yet at
 * render time.
 *
 * The way it was wrong is the dangerous direction: it always promised local. On
 * a complex query the composer read `→ Gemma4 E4B` while the backend logged
 * `ROUTE_DECISION | model=auto tier=GPT-4o`. The user was told on-device and
 * got cloud.
 *
 * "Name what will actually answer" is unavailable before the prompt exists, so
 * this asserts the other branch of the acceptance: nothing. From the first
 * token the pill names the model that IS answering, which since P0-104 is also
 * the name persisted with the reply.
 */
describe('P3-133 — the Auto pill makes no pre-send promise', () => {
  beforeEach(() => {
    useModelStore.setState({
      localModels: [
        { name: 'gemma4:e4b', size: 4_000_000_000, digest: 'd1', modified_at: '' },
        { name: 'gemma4:26b', size: 26_000_000_000, digest: 'd2', modified_at: '' },
      ],
      cloudModels: [],
      favoritedCloudModels: [],
      loadingLocal: false,
      loadingCloud: false,
      servedModel: 'gemma4:e4b',
    } as never);
  });

  it('shows Auto and does not name a model before anything is sent', () => {
    render(<ModelSelector value="auto" onChange={() => {}} />);

    const trigger = screen.getAllByRole('button')[0];
    expect(trigger.textContent).toContain('Auto');
    expect(trigger.textContent).not.toContain('→');
    expect(trigger.textContent).not.toMatch(/gemma/i);
  });

  it('names the model that IS answering once the stream has started', () => {
    render(
      <ModelSelector
        value="auto"
        onChange={() => {}}
        isStreaming
        streamingModel="gemma4:26b"
      />,
    );

    const trigger = screen.getAllByRole('button')[0];
    expect(trigger.textContent).toContain('gemma4:26b');
    // Still not an arrow-prefixed prediction: this is a report, not a promise.
    expect(trigger.textContent).not.toContain('→');
  });

  it('leaves an explicitly chosen model alone', () => {
    render(<ModelSelector value="gemma4:26b" onChange={() => {}} />);
    const trigger = screen.getAllByRole('button')[0];
    expect(trigger.textContent).toMatch(/gemma4/i);
  });
});
