// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-307 — four fields crossed the IPC boundary and this card, which
// exists to say what works, threw them away on arrival.
//
// WHY THIS FILE EXISTS SEPARATELY FROM THE GATE
// --------------------------------------------
// scripts/wiring-gate.mjs RULE 8 is now ENFORCED, and it is what stops these
// four going unread again. But RULE 8 counts NAMES, and it says so in its own
// blind-spot list: "a renderer that declares its own unrelated `version` counts
// as reading the bridge's". A type annotation naming `cacheEntries` satisfies
// it. Rendering the number does not follow from that, and rendering is the
// thing a user gets.
//
// So the gate proves the name is uttered in the renderer and this file proves
// the VALUE reaches the screen. Neither is sufficient on its own and that is
// the point: P3-285's `chatBackend` had a sanitiser test proving it crossed the
// boundary and nothing proving anyone rendered it, and it was unrendered for a
// full day with every gate green.
//
// THE THREE-STATE RULE IS THE SUBJECT, NOT AN EDGE CASE
// ----------------------------------------------------
// electron/preload/api.ts says it in as many words: "Do NOT default these at
// the reading site -- 0 entries, a 0% hit rate and 'not FIPS' are real
// measurements, and rendering an unknown as one of them is the P3-22 defect."
// A backend that does not report `fips_mode` has not told us it is off. The
// last case below is the one that would regress silently, because `?? false`
// reads as defensive and produces a confident lie.

import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import enSidebar from '../../../locales/en/sidebar.json';
import { SystemStatusCard } from '../system-status-card';

vi.mock('@/stores/modelStore', () => ({
  useModelStore: (selector: (s: { cloudConfigured: boolean }) => unknown) =>
    selector({ cloudConfigured: false }),
}));

/**
 * Drive the card through the ELECTRON branch, which is the one the packaged
 * app takes and the one that receives the main-process sanitiser's camelCase
 * projection — the transport P3-285's field died on.
 */
function mountWithHealth(health: Record<string, unknown>) {
  (window as unknown as { rigrun?: unknown }).rigrun = {
    backend: { getHealth: async () => health },
    setup: { listModels: async () => ({ models: [] }) },
  };
  return render(<SystemStatusCard />);
}

const OK = {
  status: 'ok',
  ollamaStatus: 'ok',
  cloudStatus: 'not_configured',
  version: '0.2.0',
};

beforeEach(() => {
  // Nothing here may reach the network. The browser branch of this component
  // fetches a backend URL directly, and a stray fetch from a test is how a
  // suite starts depending on a machine.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('P3-307 test: no test in this file may perform a fetch');
    }),
  );
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { rigrun?: unknown }).rigrun;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('P3-307 — the health fields that crossed the boundary are rendered', () => {
  it('renders the cache measurements the backend reported', async () => {
    mountWithHealth({ ...OK, cacheEntries: 1523, cacheHitRate: 0.73 });

    await waitFor(() => expect(screen.getByText(enSidebar['systemStatus.cache'])).toBeInTheDocument());
    // 0.73 is a RATE; the card renders a percentage, so a change that forwards
    // the raw number would read as "0% hits" on a cache doing real work.
    expect(screen.getByText(/1523 entries · 73% hits/)).toBeInTheDocument();
  });

  it('renders a cold cache as a measurement, not as an absence', async () => {
    // A cold cache is a fact about the backend, not a missing answer, and it
    // must not be rendered the same way as one.
    //
    // THIS USED TO PIN THE EXACT STRING /0 entries . 0% hits/. The card now
    // routes a measured zero through its own arm -- systemStatus.cacheStatsNoHits,
    // "0 entries . no hits yet" -- precisely because that arm asserts a measured
    // zero and is a different claim from silence, which is what P3-307 is about.
    // The old assertion therefore failed on WORDING while the property it
    // defends was strengthened. Pinned to the substance instead: the zero is
    // named, and the not-reported copy is nowhere near it. A rule matched on
    // exact wording is the class that shipped a literal backspace for a year
    // (P0-2101).
    mountWithHealth({ ...OK, cacheEntries: 0, cacheHitRate: 0 });

    await waitFor(() =>
      expect(
        screen.getByText(/0 entries/),
        'a measured zero is not rendered at all',
      ).toBeInTheDocument(),
    );
    // Scoped to the CACHE row, and derived from the locale rather than typed:
    // several other rows legitimately read "Not reported", so a global query
    // for that copy matches them and says nothing about this one.
    const expected = (enSidebar['systemStatus.cacheStatsNoHits'] as string).replace(
      '{{entries}}',
      '0',
    );
    expect(
      screen.getByText(expected),
      'a measured zero is not going through the measured-zero arm, which is the '
        + 'distinction P3-307 exists to keep',
    ).toBeInTheDocument();
  });

  it('renders the FIPS posture the backend reported, in all three states', async () => {
    const { unmount: u1 } = mountWithHealth({ ...OK, fipsMode: true, fipsAvailable: true });
    await waitFor(() => expect(screen.getByText(enSidebar['systemStatus.fips'])).toBeInTheDocument());
    expect(screen.getByText(new RegExp(enSidebar['systemStatus.fipsOn']))).toBeInTheDocument();
    u1();
    cleanup();

    // SC-13: available but not engaged is a different answer from unavailable,
    // and settings-privacy-tab.tsx asserts the second one in prose from a
    // single observation against a single backend.
    const { unmount: u2 } = mountWithHealth({ ...OK, fipsMode: false, fipsAvailable: true });
    await waitFor(() =>
      expect(screen.getByText(new RegExp(enSidebar['systemStatus.fipsOff']))).toBeInTheDocument(),
    );
    u2();
    cleanup();

    mountWithHealth({ ...OK, fipsMode: false, fipsAvailable: false });
    await waitFor(() =>
      expect(screen.getByText(enSidebar['systemStatus.fipsUnavailable'])).toBeInTheDocument(),
    );
  });

  it('says NOT REPORTED for a backend that omitted them, never "off" or "0"', async () => {
    // A backend predating P3-77, or one whose sanitiser drops the fields again.
    mountWithHealth(OK);

    await waitFor(() => expect(screen.getByText(enSidebar['systemStatus.fips'])).toBeInTheDocument());

    // This asserted `toHaveLength(2)` — a census of the whole card rather than
    // a statement about the two rows it is about. FINISH.md P3-79 gave the
    // Memory row the same treatment (it used to answer from an Ollama model
    // NAME and claimed "Not installed" about a backend that reported nothing),
    // so a third honest "Not reported" appeared and a count broke on a change
    // that extended this row's own principle. Naming the rows says what is
    // meant and does not break when a fourth field learns the same lesson.
    const unreported = screen
      .getAllByText(enSidebar['systemStatus.notReported'])
      .map((el) => el.parentElement?.parentElement?.textContent ?? '');
    for (const label of [enSidebar['systemStatus.fips'], enSidebar['systemStatus.cache']]) {
      expect(
        unreported.some((row) => row.includes(label)),
        `${label} did not say "${enSidebar['systemStatus.notReported']}" for a backend that ` +
          `omitted it; rows that did: ${unreported.join(' | ') || '(none)'}`,
      ).toBe(true);
    }
    expect(screen.queryByText(new RegExp(enSidebar['systemStatus.fipsOff']))).not.toBeInTheDocument();
    expect(screen.queryByText(/entries/)).not.toBeInTheDocument();
  });

  it('does not invent a hit rate for a backend that reported only entries', async () => {
    mountWithHealth({ ...OK, cacheEntries: 12 });

    await waitFor(() => expect(screen.getByText(/12 entries · —% hits/)).toBeInTheDocument());
  });
});
