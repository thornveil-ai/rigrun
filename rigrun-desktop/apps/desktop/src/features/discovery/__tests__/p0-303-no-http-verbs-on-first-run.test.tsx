// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-303 — a raw HTTP verb on the first-run screen.
//
// The discovery panel printed the backend's `not_swept_reason` verbatim, and
// the only sentence the HTTP server can put in that field is:
//
//   "discovery has not run on this server since it started;
//    POST /v1/discovery/probe to sweep"
//
// Wave 45 filed this as a Settings item. 49A found it on the ONBOARDING Ready
// step, which is the difference that matters: every new user passes it.
//
// TWO CLAIMS IN THE ROW WERE CHECKED BEFORE ANYTHING WAS BUILT.
//
//   REFUTED — "the string is shared with the CLI, which is why it was filed
//   rather than fixed". It is not shared. Five call sites produce a not-swept
//   report across `go-server` and the split is already clean:
//
//       internal/server/discovery_handlers.go:115   the ONLY HTTP one
//       internal/cli/doctor.go:399, :405            CLI only
//       internal/cli/doctor_inference.go:94, :97    CLI only
//
//   and the CLI's four are printed by `doctor_inference.go:133` into terminal
//   output that no renderer ever sees. So this is not a two-consumer design
//   question at all: a report arriving HERE with `swept === false` has exactly
//   one possible meaning, which the panel can state in its own words next to
//   the Probe button that is already on the same screen.
//
//   REFUTED — "'No sweep has run' renders under 'Last swept...', which P3-393
//   fixed in the discovery ledger panel and which is evidently reachable from
//   a second surface". There is no second surface: `sweptAt` is rendered in
//   exactly one place in the product (`discovery-ledger.tsx`), and both the
//   Settings tab and the onboarding Ready step render that same component. The
//   P3-393 fix — gating the timestamp on `report.swept` rather than on the
//   report having a `generated_at` — therefore already covers the first-run
//   screen. It is asserted below anyway, because "already covered" is a claim
//   about today's code and this is what keeps it true.
//
// THE GATE. The renderer now matches on the server's sentence, which is a
// cross-module text assumption (P3-361). The first test reads
// `go-server/internal/server/discovery_handlers.go` off disk and fails when
// that literal stops containing the marker — so the day the server switches to
// a URN (the right upstream fix, and a Go change this lane did not make), this
// says so instead of silently passing while the renderer falls back to
// printing whatever replaced it.
// ---------------------------------------------------------------------------

import React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DiscoveryLedger } from '../discovery-ledger';
import {
  resetDiscoveryTransport,
  setDiscoveryTransport,
  type DiscoveryFetchResult,
  type DiscoveryTransport,
} from '../discovery-client';
import type { DiscoveryReport } from '../probe-contract';

/** The marker the renderer keys on. Must stay identical to the component's. */
const NEVER_PROBED_MARK = 'discovery has not run on this server since it started';

/** The full sentence the HTTP server sends today, assembled as the Go code does. */
const SERVER_REASON = `${NEVER_PROBED_MARK}; POST /v1/discovery/probe to sweep`;

/** Any HTTP method followed by a path. The thing that must never reach a screen. */
const HTTP_VERB_AND_ROUTE = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//;

/**
 * Vitest runs from `rigrun-desktop/`, so the Go tree is one level up. Resolved
 * rather than hardcoded relative to this file so a move of the test still finds
 * the source it is gating against — and if it ever does not, the read throws
 * and the gate fails LOUD rather than quietly asserting nothing.
 */
const GO_HANDLER = join(
  process.cwd(),
  '..',
  'go-server',
  'internal',
  'server',
  'discovery_handlers.go',
);

function notSweptReport(reason: string | null): DiscoveryReport {
  return {
    swept: false,
    not_swept_reason: reason,
    generated_at: '2026-09-13T06:00:00Z',
    gpus: [],
    sweeps: [],
    sources_skipped: [],
    ports_probed: [],
  };
}

function stubTransport(latest: DiscoveryFetchResult): DiscoveryTransport {
  return { latest: async () => latest, sweep: async () => latest };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(Date.parse('2026-09-13T06:00:10Z'));
});

afterEach(() => {
  vi.useRealTimers();
  resetDiscoveryTransport();
});

describe('P0-303 — the first run shows no HTTP verbs', () => {
  it('the sentence the renderer matches is still the one the server sends', async () => {
    // The gate. Reads the OTHER module's source rather than trusting a comment.
    const go = readFileSync(GO_HANDLER, 'utf8');

    expect(
      go,
      'go-server no longer sends the sentence discovery-ledger.tsx matches on — ' +
        'update NEVER_PROBED_MARK, or delete the match if the server now sends a code',
    ).toContain(NEVER_PROBED_MARK);

    // And the reason this row exists at all: the server sentence really does
    // hand an API route to whoever renders it.
    expect(go).toMatch(/POST \/v1\/discovery\/probe to sweep/);
  });

  it('renders the never-probed state without an HTTP method or route', async () => {
    setDiscoveryTransport(stubTransport({ ok: true, report: notSweptReport(SERVER_REASON) }));

    render(<DiscoveryLedger />);

    const block = await screen.findByTestId('not-swept');
    expect(block.textContent).toContain('No sweep has run');
    expect(
      block.textContent ?? '',
      'the first-run screen printed a raw HTTP verb and route at the user',
    ).not.toMatch(HTTP_VERB_AND_ROUTE);
    expect(block.textContent ?? '').not.toContain('/v1/discovery/probe');

    // P0-194: it is not enough to delete the errand — the remedy stays in-app,
    // and the copy points at a control that is on this very screen.
    expect(block.textContent).toMatch(/Probe now/);
    // And the control the copy names is really called that. It was labelled
    // "Re-probe" on a server that had never probed, because the label was
    // gated on the report EXISTING rather than on it having swept anything --
    // P3-393's predicate, one element across.
    expect(screen.getByRole('button', { name: 'Probe now' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Re-probe' })).toBeNull();
  });

  it('nothing anywhere on the panel carries a verb+route for this state', async () => {
    // Narrower assertions can pass while the string leaks into a heading, a
    // title attribute or a second block.
    setDiscoveryTransport(stubTransport({ ok: true, report: notSweptReport(SERVER_REASON) }));

    render(<DiscoveryLedger />);
    await screen.findByTestId('not-swept');

    expect(document.body.textContent ?? '').not.toMatch(HTTP_VERB_AND_ROUTE);
  });

  it('STILL prints a reason it does not recognise, verbatim', async () => {
    // The control, and the part that keeps this honest rather than merely
    // quiet: a new backend state must not be swallowed by the match above.
    setDiscoveryTransport(
      stubTransport({ ok: true, report: notSweptReport('the operator disabled discovery') }),
    );

    render(<DiscoveryLedger />);

    const block = await screen.findByTestId('not-swept');
    expect(block.textContent).toContain('the operator disabled discovery');
  });

  it('still says "no reason was given" when the field is empty', async () => {
    setDiscoveryTransport(stubTransport({ ok: true, report: notSweptReport(null) }));

    render(<DiscoveryLedger />);

    const block = await screen.findByTestId('not-swept');
    expect(block.textContent).toMatch(/No reason was given/i);
  });

  it('does not date a sweep that never happened — P3-393 holds on this surface too', async () => {
    setDiscoveryTransport(stubTransport({ ok: true, report: notSweptReport(SERVER_REASON) }));

    render(<DiscoveryLedger />);

    await screen.findByTestId('not-swept');
    expect(
      screen.queryByText(/Last swept/),
      '"Last swept" rendered above "No sweep has run" on the first-run screen',
    ).toBeNull();
  });
});
