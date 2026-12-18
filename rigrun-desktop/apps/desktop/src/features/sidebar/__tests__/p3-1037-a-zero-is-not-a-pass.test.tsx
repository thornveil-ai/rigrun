// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1037 -- "A zero presented as a pass", 2026-09-15 dumb-user audit.
//
// The System Status card read, in success green with a tick in front of it:
//
//     Response cache    ✓ 3 entries · 0% hits
//
// A 0% hit rate is the one number on that line that is not a success.
//
// THE CAUSE IS WHAT `ok` MEANS, AND IT MEANT TWO THINGS. Every other row in
// this card sets `ok` to a verdict -- `fipsMode === true`, the sandbox being
// isolated, the engine answering. `ok` is what paints the row `--c-success`
// and prefixes it with a tick. The cache row set it to `cacheEntries !==
// undefined`, i.e. "the backend answered at all", so the tick was a claim
// about the TRANSPORT rendered in the position where every neighbouring row
// makes a claim about the SUBJECT.
//
// WHY NOT SIMPLY COLOUR IT RED. A fresh cache with no hits has not failed; it
// has not yet been asked the same question twice. `ok: false` in this card is
// not an alarm -- it is `--c-text-secondary`, no tick, no colour -- so the
// unticked arm says "measured, and there is nothing to celebrate yet", which
// is the true statement.
//
// WHAT THIS FILE CANNOT SEE: the actual painted colour. jsdom resolves
// `var(--c-success)` to nothing, so the assertions below are on the TICK,
// which is plain text the component writes itself, and on the words. The tick
// and the colour are set from the same boolean on one line of JSX, so a
// regression cannot separate them -- but this test would not notice if that
// line were split.
//
// SAFETY: `fetch` is stubbed. Nothing here may reach a backend on :8787.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, screen, waitFor } from '@testing-library/react';
import { SystemStatusCard } from '../system-status-card';

vi.mock('@/stores/modelStore', () => ({
  useModelStore: (selector: (s: { cloudConfigured: boolean }) => unknown) =>
    selector({ cloudConfigured: false }),
}));

/** Serve one /health body to the card's browser branch. */
function serveHealth(body: Record<string, unknown>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        status: 'ok',
        ollama_status: 'ok',
        cloud_status: 'not_configured',
        version: '0.2.0',
        ...body,
      }),
    })),
  );
}

/** The cache row's rendered value, whitespace-collapsed. */
async function cacheLine(): Promise<string> {
  const label = await screen.findByText('Response cache');
  const row = label.parentElement;
  const value = row?.querySelector('span:nth-of-type(2)') ?? row?.lastElementChild;
  return (value?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

beforeEach(() => {
  // Browser branch: no preload bridge, so the card fetches /health.
  delete (window as unknown as { rigrun?: unknown }).rigrun;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the response-cache row does not tick a zero (P3-1037)', () => {
  it('a measured zero hit rate is stated in words and carries no tick', async () => {
    serveHealth({ cache_entries: 3, cache_hit_rate: 0 });
    render(<SystemStatusCard />);

    await waitFor(async () => {
      const line = await cacheLine();
      // The exact string the audit photographed, and the tick that made it a
      // claim of success.
      expect(line).not.toContain('0% hits');
      expect(line).not.toContain('✓');
      // The entry count is not hidden -- it is a real measurement and the
      // user paid for it.
      expect(line).toContain('3');
      expect(line.toLowerCase()).toContain('no hits yet');
    });
  });

  it('a real hit rate is a pass, and says so', async () => {
    serveHealth({ cache_entries: 12, cache_hit_rate: 0.25 });
    render(<SystemStatusCard />);

    await waitFor(async () => {
      const line = await cacheLine();
      // The inverse case, and the reason it is here: a "fix" that simply
      // removed the tick from the cache row forever would pass the test
      // above and fail this one.
      expect(line).toContain('✓');
      expect(line).toContain('25% hits');
    });
  });

  it('a hit rate the backend never reported is neither a zero nor a pass', async () => {
    // A backend that publishes entries but not a rate exists. Saying "no hits
    // yet" about it would assert a measurement nobody took -- a different
    // claim from silence, and the one the previous wording at least got
    // right by printing an em dash.
    serveHealth({ cache_entries: 5 });
    render(<SystemStatusCard />);

    await waitFor(async () => {
      const line = await cacheLine();
      expect(line).not.toContain('✓');
      expect(line.toLowerCase()).not.toContain('no hits yet');
      expect(line).toContain('—');
    });
  });

  it('a backend that reported nothing at all still says exactly that', async () => {
    serveHealth({});
    render(<SystemStatusCard />);

    await waitFor(async () => {
      const line = await cacheLine();
      expect(line).not.toContain('✓');
      expect(line).not.toContain('entries');
    });
  });
});
