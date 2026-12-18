// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscoveryLedger } from '../discovery-ledger';
import {
  resetDiscoveryTransport,
  setDiscoveryTransport,
  TAILSCALE_CONSENT_KEY,
  type DiscoveryFetchResult,
  type DiscoveryTransport,
} from '../discovery-client';
import type { DiscoveryReport, DiscoverySource, ProbeResult } from '../probe-contract';

// ---------------------------------------------------------------------------
// The fixture is 35.5A's ACTUAL run against the reference box, transcribed from
// the wave lead's dispatch, not an idealised version of it:
//
//   :8087  qwen3.8-27b       answered  content_field=content  reasoning_model=true
//   :8088  muse-glimmer-30b  answered  content_field=content  reasoning_model=true
//   :8089  gemma4-26b-a4b    answered  content_field=content  reasoning_model=false
//   :8090  models:[]  advertised_but_dead:[{local,"502 Backend unavailable."},
//                                          {llama4-maverick,"503 no backends"}]
//                     duplicate_ids:["llama4-maverick"]
//   :8788  reachable_not_serving: "GET /v1/models returned 404 Not Found: Not found"
//
// Two details of that run are load-bearing and are why the fixture is not
// prettied up:
//
//   1. Every answering model has `content_field: "content"`. Section 9's
//      example shows `"reasoning"`, but that is what a STARVED budget produces.
//      At the contract's own max_tokens of 256 these models fill both fields.
//      A ledger that keys its reasoning badge off `content_field` shows nothing
//      on either of Jesse's reasoning models at the real budget.
//   2. :8090 answered 502 on one run and 503 on another. Both strings are in
//      the fixture and both must reach the screen verbatim; normalising them
//      into one category throws away the diagnostic.
// ---------------------------------------------------------------------------

const NOW = Date.parse('2026-08-26T06:00:00Z');
const FRESH = '2026-08-26T05:59:50Z'; // 10 seconds old
const OLD = '2026-08-26T03:00:00Z'; // 3 hours old

function serving(
  endpoint: string,
  id: string,
  reasoningModel: boolean,
  completionMs: number,
  probeTokens: number,
): ProbeResult {
  return {
    endpoint,
    source: 'tailscale',
    peer: 'rigrun-elite',
    latency_ms: 4,
    probed_at: FRESH,
    serving: {
      models: [
        {
          id,
          answered: true,
          completion_ms: completionMs,
          // The LIVE value at max_tokens: 256. Not section 9's example value.
          content_field: 'content',
          reasoning_model: reasoningModel,
          probe_tokens: probeTokens,
        },
      ],
      advertised_but_dead: [],
      duplicate_ids: [],
    },
    reachable_not_serving: null,
    refused: null,
  };
}

function report(overrides: Partial<DiscoveryReport> = {}): DiscoveryReport {
  return {
    swept: true,
    not_swept_reason: null,
    generated_at: FRESH,
    gpus: [
      {
        name: 'AMD Radeon RX 9070 XT',
        vram_gb: 16,
        vram_known: true,
        vram_source: 'windows-registry-qwMemorySize',
        type: 'amd',
        driver: null,
        source: 'backend detector (internal/detect)',
        error: null,
      },
    ],
    sweeps: [
      {
        source: 'local',
        started_at: FRESH,
        duration_ms: 900,
        endpoints_scanned: 18,
        results: [
          {
            endpoint: 'http://127.0.0.1:11434',
            source: 'local',
            peer: null,
            latency_ms: 1,
            probed_at: FRESH,
            serving: {
              models: [
                {
                  id: 'gemma4:e4b',
                  answered: true,
                  completion_ms: 400,
                  content_field: 'content',
                  reasoning_model: false,
                  probe_tokens: 12,
                },
              ],
              advertised_but_dead: [],
              duplicate_ids: [],
            },
            reachable_not_serving: null,
            refused: null,
          },
        ],
        refused: null,
        notes: [],
      },
      {
        source: 'tailscale',
        started_at: FRESH,
        duration_ms: 4200,
        endpoints_scanned: 72,
        results: [
          serving('http://100.64.0.1:8087', 'qwen3.8-27b', true, 1210, 42),
          {
            endpoint: 'http://100.64.0.1:8088',
            source: 'tailscale',
            peer: 'rigrun-elite',
            latency_ms: 4,
            probed_at: FRESH,
            serving: {
              models: [
                {
                  id: 'muse-glimmer-30b',
                  answered: true,
                  completion_ms: 900,
                  content_field: 'content',
                  reasoning_model: true,
                  probe_tokens: 76,
                },
                {
                  // Probed, given the full 256-token budget, and still returned
                  // nothing. It sits in models[] with answered:false rather
                  // than in advertised_but_dead[], because a producer may
                  // report the same failure either way and the ledger must be
                  // honest under both.
                  id: 'gemma4-26b-a4b-preview',
                  answered: false,
                  completion_ms: 0,
                  content_field: 'none',
                  reasoning_model: false,
                  probe_tokens: 256,
                },
              ],
              advertised_but_dead: [],
              duplicate_ids: [],
            },
            reachable_not_serving: null,
            refused: null,
          },
          {
            // THE LINE. Advertised, served none, and a DIFFERENT message per id.
            endpoint: 'http://100.64.0.1:8090',
            source: 'tailscale',
            peer: 'rigrun-elite',
            latency_ms: 4,
            probed_at: FRESH,
            serving: {
              models: [],
              advertised_but_dead: [
                { id: 'local', reason: '502 Backend unavailable.' , unchecked: false },
                { id: 'llama4-maverick', reason: '503 no backends' , unchecked: false },
              ],
              duplicate_ids: ['llama4-maverick'],
            },
            reachable_not_serving: null,
            refused: null,
          },
        ],
        refused: null,
        notes: [
          'workstation is this machine; swept as local',
          'not probed, reported offline by tailscale: [handset mdm-host]',
        ],
      },
      {
        source: 'configured',
        started_at: FRESH,
        duration_ms: 40,
        endpoints_scanned: 1,
        results: [
          {
            endpoint: 'http://127.0.0.1:8788',
            source: 'configured',
            peer: null,
            latency_ms: 0,
            probed_at: FRESH,
            serving: null,
            reachable_not_serving: {
              reason: 'GET /v1/models returned 404 Not Found: Not found',
            },
            refused: null,
          },
        ],
        refused: null,
        notes: [],
      },
    ],
    sources_skipped: [{ source: 'lan', reason: 'LAN sweep not enabled' }],
    ports_probed: [1234, 8000, 8080, 11434],
    ...overrides,
  };
}

/** Transport that hands back one report and records what was swept. */
function stubTransport(
  latest: DiscoveryFetchResult,
  sweepResult?: DiscoveryFetchResult,
): { transport: DiscoveryTransport; sweeps: DiscoverySource[][] } {
  const sweeps: DiscoverySource[][] = [];
  return {
    sweeps,
    transport: {
      latest: async () => latest,
      sweep: async (sources) => {
        sweeps.push([...sources]);
        return sweepResult ?? latest;
      },
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  localStorage.removeItem(TAILSCALE_CONSENT_KEY);
});

afterEach(() => {
  vi.useRealTimers();
  resetDiscoveryTransport();
});

describe('discovery ledger — the :8090 line', () => {
  it("states '2 advertised, 0 answered' with the server's own message, verbatim", async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    const line = await screen.findByTestId('advertised-dead-http-100-64-0-1-8090');
    expect(line.textContent).toContain('2 advertised, 0 answered');
    expect(line.textContent).toContain('Not offered');

    // BOTH server messages reach the screen, unnormalised. :8090 answered 502
    // on one run and 503 on the next; a UI that folded them into "the proxy is
    // down" would throw away the only diagnostic in the line.
    expect(screen.getByText('local - 502 Backend unavailable.')).toBeInTheDocument();
    expect(screen.getByText('llama4-maverick - 503 no backends')).toBeInTheDocument();
  });

  it('never renders an unanswered model as available', async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);
    await screen.findByTestId('advertised-dead-http-100-64-0-1-8090');

    // The model that spent its whole budget and said nothing is named under
    // "Found but not usable", WITH the token count -- because "burned 256
    // tokens and returned empty" is a different problem from "refused in no
    // tokens at all", and at max_tokens: 16 two working models looked like the
    // second one.
    const spent = screen.getByText('gemma4-26b-a4b-preview - no reason given').parentElement;
    expect(spent?.textContent).toContain('spent 256 tokens');

    // Exactly three round-trips completed: gemma4:e4b, qwen3.8-27b,
    // muse-glimmer-30b. Anything more means an id that never answered has been
    // rendered as though it had.
    expect(screen.getAllByText('answered')).toHaveLength(3);

    for (const id of ['local', 'llama4-maverick', 'gemma4-26b-a4b-preview']) {
      const badge = screen
        .queryAllByText(id, { exact: true })
        .filter((el) => el.parentElement?.textContent?.includes('answered'));
      expect(badge).toHaveLength(0);
    }
  });

  it('reports duplicate ids instead of collapsing them', async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    const dupes = await screen.findByTestId('duplicates-http-100-64-0-1-8090');
    expect(within(dupes).getByText('Duplicate ids')).toBeInTheDocument();
    expect(dupes.textContent).toContain('llama4-maverick');
    expect(dupes.textContent).toContain('defect upstream');
  });
});

describe('discovery ledger — the reasoning badge', () => {
  it('is driven by reasoning_model, NOT by content_field', async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);
    await screen.findByTestId('advertised-dead-http-100-64-0-1-8090');

    // Every model in this fixture reports content_field: "content" — the live
    // value at max_tokens: 256. If the badge were keyed off that field, both
    // of these would be missing, which is the failure this wave exists to stop.
    expect(
      screen.getByTestId('reasoning-http-100-64-0-1-8087-qwen3.8-27b'),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('reasoning-http-100-64-0-1-8088-muse-glimmer-30b'),
    ).toBeInTheDocument();

    // ...and a model that is NOT a reasoning model does not get one.
    expect(screen.getAllByText('reasoning model')).toHaveLength(2);
  });

  it('prints "usage not reported" rather than "0 tokens"', async () => {
    const zeroUsage = report();
    zeroUsage.sweeps[0].results[0].serving!.models[0].probe_tokens = 0;
    const { transport } = stubTransport({ ok: true, report: zeroUsage });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    // Zero means the server reported no usage, not that no tokens were spent.
    expect(await screen.findByText('usage not reported')).toBeInTheDocument();
    expect(screen.queryByText('0 tokens')).toBeNull();
  });
});

describe('discovery ledger — scope, notes, and what was not looked at', () => {
  it('prints how many endpoints each sweep scanned, not just what answered', async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    const tail = await screen.findByTestId('sweep-tailscale');
    // 72 attempted, 3 produced a result. Without the first number, 69 silent
    // omissions are indistinguishable from 69 machines that are not there.
    expect(tail.textContent).toContain('72 endpoints scanned');
    expect(tail.textContent).toContain('3 answered');
  });

  it('renders the sweep notes verbatim — "I skipped these, and why"', async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    const notes = await screen.findByTestId('notes-tailscale');
    expect(notes.textContent).toContain('workstation is this machine; swept as local');
    expect(notes.textContent).toContain(
      'not probed, reported offline by tailscale: [handset mdm-host]',
    );
  });

  it('names the sources it did not sweep, and the ports it did try', async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    const skipped = await screen.findByTestId('sources-skipped');
    expect(skipped.textContent).toContain('lan');
    expect(skipped.textContent).toContain('LAN sweep not enabled');

    // The original session guessed five ports and concluded the machine was
    // empty. The three live servers were on ports it never tried.
    expect(screen.getByText(/1234, 8000, 8080, 11434/)).toBeInTheDocument();
  });

  it('says a source refused rather than reporting it as empty', async () => {
    const refusedTailnet = report();
    refusedTailnet.sweeps[1] = {
      ...refusedTailnet.sweeps[1],
      results: [],
      endpoints_scanned: 0,
      refused: { reason: 'tailscale is not installed' },
      notes: [],
    };
    const { transport } = stubTransport({ ok: true, report: refusedTailnet });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    const tail = await screen.findByTestId('sweep-tailscale');
    expect(tail.textContent).toContain('tailscale is not installed');
  });
});

describe('discovery ledger — "we never looked" is not "there is nothing there"', () => {
  it('renders swept:false as its own state, with the reason', async () => {
    const { transport } = stubTransport({
      ok: true,
      report: report({
        swept: false,
        not_swept_reason: 'no discovery flags were passed',
        sweeps: [],
      }),
    });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    const block = await screen.findByTestId('not-swept');
    expect(block.textContent).toContain('No sweep has run');
    expect(block.textContent).toContain('no discovery flags were passed');

    // And crucially NOT the other message, which is a claim about the world.
    expect(screen.queryByText('Swept, and nothing answered')).toBeNull();
  });

  // FINISH.md 45E, found by driving the packaged build: the panel said
  // "Last swept 0 sec ago." in the header and "No sweep has run" two lines
  // below it, at the same time, on a server that had never probed. The
  // timestamp was gated on the report HAVING a generated_at rather than on the
  // report having swept anything, and every report carries a generated_at.
  it('does not claim a sweep time when nothing was swept', async () => {
    const { transport } = stubTransport({
      ok: true,
      report: report({
        swept: false,
        not_swept_reason: 'no discovery flags were passed',
        sweeps: [],
      }),
    });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    // The "we never looked" block is the state this report is in.
    await screen.findByTestId('not-swept');
    // So no sentence anywhere may date a sweep that did not happen.
    expect(screen.queryByText(/Last swept/)).toBeNull();
  });

  it('still dates the sweep when one did happen', async () => {
    const { transport } = stubTransport({ ok: true, report: report({ sweeps: [] }) });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    expect(await screen.findByText(/Last swept/)).toBeInTheDocument();
  });

  it('renders swept:true with no results as the different claim it is', async () => {
    const { transport } = stubTransport({
      ok: true,
      report: report({ sweeps: [], sources_skipped: [], ports_probed: [] }),
    });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    expect(await screen.findByText('Swept, and nothing answered')).toBeInTheDocument();
    expect(screen.queryByTestId('not-swept')).toBeNull();
  });
});

describe('discovery ledger — staleness', () => {
  it('labels an old result stale and a recent one with its age', async () => {
    const stale = report();
    stale.sweeps[0].results[0].probed_at = OLD;
    const { transport } = stubTransport({ ok: true, report: stale });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    const staleCell = await screen.findByTestId('stale-http-127-0-0-1-11434');
    expect(staleCell.textContent).toBe('stale - probed 3 hr ago');

    // The fresh rows are NOT marked stale, and print their own age.
    expect(screen.queryByTestId('stale-http-100-64-0-1-8087')).toBeNull();
    expect(screen.getAllByText('probed 10 sec ago').length).toBeGreaterThan(0);

    // And the ledger says, once, what the stale marks mean.
    expect(screen.getByText(/Re-probe to make them current/)).toBeInTheDocument();
  });

  it('treats an unreadable probe time as not-fresh rather than as now', async () => {
    const broken = report();
    broken.sweeps[0].results[0].probed_at = 'sometime';
    const { transport } = stubTransport({ ok: true, report: broken });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    expect(await screen.findByText('probe time unreadable')).toBeInTheDocument();
  });
});

describe('discovery ledger — unknown stays unknown', () => {
  it('renders a self-contradicting result as Unknown, neither offered nor written off', async () => {
    const contradictory = report();
    // Section 9: exactly one branch is non-null. This row claims two.
    contradictory.sweeps[1].results[0] = {
      ...contradictory.sweeps[1].results[0],
      refused: { reason: 'connection refused' },
    };
    const { transport } = stubTransport({ ok: true, report: contradictory });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    const cell = await screen.findByTestId('unknown-http-100-64-0-1-8087');
    expect(cell.textContent).toBe('Unknown');
    // Not "Down" (P3-132) and not healthy (P3-166).
    expect(cell.textContent).not.toMatch(/down|offline|healthy/i);
    expect(screen.getByText(/neither offered nor written off/)).toBeInTheDocument();

    // The model it claimed is not offered.
    expect(screen.queryByText('qwen3.8-27b')).toBeNull();
  });

  it('shows a configured endpoint that failed, rather than hiding it as noise', async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    // The user named this address. Its failure is theirs to see, verbatim.
    const configured = await screen.findByTestId('sweep-configured');
    expect(configured.textContent).toContain('GET /v1/models returned 404 Not Found: Not found');
  });
});

describe('discovery ledger — the tailnet sweep is opt-in', () => {
  it('states in one sentence what it will do, and probes nothing on the tailnet until asked', async () => {
    const { transport, sweeps } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    render(<DiscoveryLedger />);
    await screen.findByRole('button', { name: 'Re-probe' });

    expect(
      screen.getByText(/RigRun will ask Tailscale which machines are on your tailnet/),
    ).toBeInTheDocument();
    // Local-first, said out loud rather than implied.
    expect(screen.getByText(/A rig on your tailnet is local-first/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Re-probe' }));
    await waitFor(() => expect(sweeps).toHaveLength(1));
    expect(sweeps[0]).not.toContain('tailscale');

    await user.click(screen.getByRole('button', { name: 'Probe my tailnet' }));
    await waitFor(() => expect(sweeps).toHaveLength(2));
    expect(sweeps[1]).toContain('tailscale');
  });

  it('remembers a decline without re-asking, and never sweeps the tailnet after one', async () => {
    const { transport, sweeps } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    render(<DiscoveryLedger />);
    await screen.findByRole('button', { name: 'Not now' });
    await user.click(screen.getByRole('button', { name: 'Not now' }));

    expect(localStorage.getItem(TAILSCALE_CONSENT_KEY)).toBe('declined');
    expect(sweeps).toHaveLength(0);
    expect(
      screen.getByText('Not probing your tailnet. Nothing has been sent to any machine on it.'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Re-probe' }));
    await waitFor(() => expect(sweeps).toHaveLength(1));
    expect(sweeps[0]).not.toContain('tailscale');
  });
});

describe('discovery ledger — in progress is progress', () => {
  it('says what is being probed and roughly how long, instead of parking a disabled control', async () => {
    let release: (r: DiscoveryFetchResult) => void = () => {};
    const pending = new Promise<DiscoveryFetchResult>((resolve) => {
      release = resolve;
    });
    setDiscoveryTransport({
      latest: async () => ({ ok: true, report: report() }),
      sweep: async () => pending,
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    render(<DiscoveryLedger />);
    await user.click(await screen.findByRole('button', { name: 'Re-probe' }));

    const status = await screen.findByRole('status');
    // WHICH sources.
    expect(status.textContent).toContain('Probing: Local, Configured, Cloud');
    // WHAT it is doing.
    expect(status.textContent).toContain('Asking each endpoint for its model list');
    // ROUGHLY HOW LONG, plus why a slow model is not a broken one.
    expect(status.textContent).toContain('around 30 seconds');
    expect(status.textContent).toContain('up to 45 seconds');
    expect(status.textContent).toContain('elapsed');

    // The previous ledger is still on screen. A refresh does not blank it.
    expect(screen.getByText('qwen3.8-27b')).toBeInTheDocument();

    release({ ok: true, report: report() });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Re-probe' })).toBeEnabled());
  });
});

describe('discovery ledger — a backend without discovery is not an empty ledger', () => {
  it('says the backend cannot report discovery, and claims nothing about what is out there', async () => {
    setDiscoveryTransport({
      latest: async () => ({
        ok: false,
        failure: {
          kind: 'unsupported',
          url: 'http://localhost:8787/v1/discovery',
          detail: 'The requested resource was not found.',
        },
      }),
      sweep: async () => ({
        ok: false,
        failure: { kind: 'unsupported', url: 'http://localhost:8787/v1/discovery', detail: null },
      }),
    });

    render(<DiscoveryLedger />);

    expect(await screen.findByText('This backend cannot report discovery yet')).toBeInTheDocument();
    // FINISH.md P0-194. This asserted `/rigrun doctor/` — a command line, in a
    // string that had already been TRANSLATED into Arabic rather than removed,
    // which is what made it the worst of the five instances. The remedy is now
    // two things RigRun can do from inside itself, and the command must be
    // absent rather than present.
    expect(screen.getByText(/update RigRun to refresh the backend it ships with/)).toBeInTheDocument();
    expect(screen.queryByText(/rigrun doctor/)).toBeNull();
    // The damaging claim, absent: "we swept and there is nothing there".
    expect(screen.queryByText('Swept, and nothing answered')).toBeNull();
    expect(screen.queryByText('answered')).toBeNull();
  });
});

describe('discovery ledger — the GPU line comes from the backend', () => {
  it('prints what the backend detected, and names the detector', async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    expect(await screen.findByText('AMD Radeon RX 9070 XT, 16 GB')).toBeInTheDocument();
    // Attribution, so a future mismatch is traceable rather than mysterious.
    expect(screen.getByText('detected by windows-registry-qwMemorySize')).toBeInTheDocument();
  });

  it('says the backend did not report one rather than guessing', async () => {
    const { transport } = stubTransport({ ok: true, report: report({ gpus: null }) });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    expect(await screen.findByText('The backend did not report a GPU.')).toBeInTheDocument();
    expect(screen.getByText(/Virtual Display Driver/)).toBeInTheDocument();
  });

  it('shows a detection that ran and failed as an error, not as an absence', async () => {
    const { transport } = stubTransport({
      ok: true,
      report: report({
        gpus: [
          {
            name: '',
            vram_gb: null,
            vram_known: false,
            vram_source: null,
            type: 'unknown',
            driver: null,
            source: 'backend',
            error: 'rocm-smi: exit status 1',
          },
        ],
      }),
    });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    expect(
      await screen.findByText('GPU detection failed: rocm-smi: exit status 1'),
    ).toBeInTheDocument();
    expect(screen.queryByText('The backend did not report a GPU.')).toBeNull();
  });

  it('never prints "0 GB" for a VRAM the backend did not measure', async () => {
    const { transport } = stubTransport({
      ok: true,
      report: report({
        gpus: [
          {
            name: 'AMD Radeon RX 9070 XT',
            // P0-163: the producer sends null outright now. Before, its field
            // was a plain uint32 whose CPU path returned a hardcoded 4, so
            // this branch was unreachable in production.
            vram_gb: null,
            vram_known: false,
            vram_source: 'probe-failed',
            type: 'amd',
            driver: null,
            source: 'backend',
            error: null,
          },
        ],
      }),
    });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    expect(await screen.findByText('AMD Radeon RX 9070 XT, VRAM not reported')).toBeInTheDocument();
    expect(screen.queryByText(/0 GB/)).toBeNull();
  });

  it('refuses a figure the backend did not mark as known (P0-163)', async () => {
    const { transport } = stubTransport({
      ok: true,
      report: report({
        gpus: [
          {
            name: 'CPU Only',
            // The number the backend used to fabricate when no probe answered.
            // It is not 0, so the old `vram_gb === 0 -> null` defence could
            // not catch it, and the ledger printed "CPU Only, 4 GB" on a
            // machine holding a 16 GB card.
            vram_gb: 4,
            vram_known: false,
            vram_source: 'fallback-guess',
            type: 'cpu',
            driver: null,
            source: 'backend detector (internal/detect)',
            error: null,
          },
        ],
      }),
    });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    expect(await screen.findByText('CPU Only, VRAM not reported')).toBeInTheDocument();
    expect(screen.queryByText(/4 GB/)).toBeNull();
  });

  it('attributes the figure to the PROBE, not to the process that ran it', async () => {
    const { transport } = stubTransport({ ok: true, report: report() });
    setDiscoveryTransport(transport);

    render(<DiscoveryLedger />);

    // "detected by backend detector (internal/detect)" was printed for every
    // observation, fabricated ones included. A provenance label on a hardcoded
    // constant converts a guess into evidence; naming the probe does not.
    expect(
      await screen.findByText('detected by windows-registry-qwMemorySize'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/detected by backend detector/)).toBeNull();
  });
});
