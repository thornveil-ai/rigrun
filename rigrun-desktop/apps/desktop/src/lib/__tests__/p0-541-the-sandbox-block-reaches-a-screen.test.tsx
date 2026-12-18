// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-541 -- `/health`'s `sandbox` block finally has a reader.
 *
 * WHAT WAS BROKEN. P0-353 put the block on `/health`, P0-432 gave the reading
 * an age, and P0-409 filed the freshness risk. Three waves of work, and
 * `grep sandbox` over apps/desktop/src returned THREE TEST FIXTURES and nothing
 * else. `SystemStatusCard` had no row, the Capabilities tab's Code Execution
 * section said nothing, and the Ready step -- the product's one consolidated
 * degradation report -- covered three dependencies of eight.
 *
 * So on the default configuration of this product, which is a machine with no
 * container engine, the app said NOTHING about the fact that code the model
 * writes would run on the user's own machine.
 *
 * THE NULL CASE IS THE WHOLE JOB AND IT IS TESTED FIRST.
 *
 * `isolated` is `boolean | null | undefined` on the wire. The server sends an
 * explicit `null` when its last container reading has expired, and an older
 * backend sends no block at all. NEITHER IS `false`. A falsy check collapses
 * two of three states into "not isolated", which is the `?? false` mistake
 * Wave 53 deleted from the composer -- and this is the more consequential place
 * to repeat it, because a user who believes their code was sandboxed will paste
 * code they otherwise would not.
 *
 * No network: `fetch` is stubbed per case and answers `/health` only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';

import {
  parseSandboxHealth,
  sandboxTone,
  sandboxIsGood,
  sandboxIsPreparing,
  sandboxObservedAgeSeconds,
  sandboxReason,
} from '../sandbox-posture';
import { SystemStatusCard } from '@/features/sidebar/system-status-card';

// ---------------------------------------------------------------------------
// 1. THE PREDICATE
// ---------------------------------------------------------------------------

describe('P0-541 - sandboxTone is not a truthiness check', () => {
  it('an explicit null `isolated` is UNKNOWN, not "host"', () => {
    // This is the exact document the Go server writes past
    // sandbox.AvailabilityUnknownAfter: the status is "unknown", the age is
    // still published so a caller can see WHY, and `isolated` is null.
    const s = parseSandboxHealth({
      status: 'unknown',
      isolated: null,
      measured_age_seconds: 900,
      reason: "this server's last answer from the container engine is too old",
    });
    expect(s).not.toBeNull();
    expect(s!.isolated).toBeUndefined();
    expect(s!.measuredAgeSeconds).toBe(900);
    expect(sandboxTone(s)).toBe('unknown');
    expect(sandboxIsGood(s)).toBe(false);
  });

  it('a missing block is UNKNOWN, not "host"', () => {
    expect(parseSandboxHealth(undefined)).toBeNull();
    expect(sandboxTone(parseSandboxHealth(undefined))).toBe('unknown');
  });

  it('an unrecognised status yields null rather than a status this build repeats', () => {
    expect(parseSandboxHealth({ status: 'gvisor', isolated: true })).toBeNull();
  });

  it('only an explicit true is "isolated" and only an explicit false is "host"', () => {
    // UPDATED BY P0-1631/P0-1641, AND THE UPDATE IS THE ROW.
    //
    // `isolated: true` alone USED to be enough for this to read 'isolated'.
    // That is the defect: `isolated` is a `docker version` probe — a probe of
    // the DEPENDENCY — and this predicate feeds a green-ticked security claim
    // about where the user's code runs. It was true on a box where no container
    // could ever start, because rigrun-sandbox:latest existed on no machine on
    // earth. An OBSERVATION of a container running code is now required.
    //
    // P0-1628's lesson, one row later: when a row changes what a signal MEANS,
    // the tests reading that signal are part of its blast radius.
    expect(
      sandboxTone(
        parseSandboxHealth({
          status: 'ok',
          isolated: true,
          code_execution: { status: 'ready', observed_age_seconds: 4 },
        })
      )
    ).toBe('isolated');

    // The dependency alone is no longer a capability claim.
    expect(sandboxTone(parseSandboxHealth({ status: 'ok', isolated: true }))).toBe('unknown');
    expect(
      sandboxTone(
        parseSandboxHealth({ status: 'ok', isolated: true, code_execution: { status: 'unknown' } })
      )
    ).toBe('unknown');

    // THE DEGRADED HALF IS UNCHANGED, AND THAT IS DELIBERATE. P0-1641's
    // surprise is that the degraded path told the truth and the happy path
    // lied; fixing the second by weakening the first would trade one wrong
    // sentence for another.
    expect(sandboxTone(parseSandboxHealth({ status: 'unavailable', isolated: false }))).toBe('host');
    expect(
      sandboxTone(
        parseSandboxHealth({
          status: 'unavailable',
          isolated: false,
          code_execution: { status: 'ready', observed_age_seconds: 900 },
        })
      )
    ).toBe('host');

    // A string is not a boolean, and coercing one is how a proxy's
    // helpfulness becomes a security claim.
    expect(sandboxTone(parseSandboxHealth({ status: 'ok', isolated: 'true' }))).toBe('unknown');
  });

  it('a code_execution block this build does not recognise is absent, not "unknown"', () => {
    // P0-352's rule: a fact conveyed by the ABSENCE of a key cannot be told
    // apart from a backend that does not know the key exists. Parsing an
    // unrecognised status into a fabricated 'unknown' object would invent one.
    const s = parseSandboxHealth({
      status: 'ok',
      isolated: true,
      code_execution: { status: 'probably' },
    });
    expect(s).not.toBeNull();
    expect(s!.codeExecution).toBeUndefined();
    expect(sandboxTone(s)).toBe('unknown');
    expect(sandboxIsGood(s)).toBe(false);
  });

  it('a one-off image build is distinguishable from a machine that cannot run containers', () => {
    // P0-1631 ships the 1.9 KB recipe rather than the 1.35 GB image, so there
    // is a ~91 s window, once per machine, where execution is unavailable AND
    // about to work. A product that cannot tell that from a permanent failure
    // has to describe both as failure.
    const preparing = parseSandboxHealth({
      status: 'ok',
      isolated: true,
      code_execution: {
        status: 'unavailable',
        preparing: true,
        preparing_for_seconds: 40,
        reason: 'RigRun is preparing the container it runs code in.',
      },
    });
    expect(sandboxTone(preparing)).toBe('unknown');
    expect(sandboxIsPreparing(preparing)).toBe(true);
    expect(sandboxReason(preparing)).toMatch(/preparing the container/i);

    const cannot = parseSandboxHealth({
      status: 'unavailable',
      isolated: false,
      reason: 'the container engine this server would use is not responding',
    });
    expect(sandboxIsPreparing(cannot)).toBe(false);
  });

  it('the age quoted beside an isolated claim is the OBSERVATION age, not the probe age', () => {
    // A fresher wrong answer is a more believable wrong answer (P0-432's own
    // words). "Isolated in a container (checked 3s ago)" was quoting the age of
    // a `docker version` probe beside a claim that probe was not about.
    const s = parseSandboxHealth({
      status: 'ok',
      isolated: true,
      measured_age_seconds: 3,
      code_execution: { status: 'ready', observed_age_seconds: 47 },
    });
    expect(sandboxObservedAgeSeconds(s)).toBe(47);
    expect(s!.measuredAgeSeconds).toBe(3);
  });

  it('reads BOTH transports spelling of the same block', () => {
    const camel = parseSandboxHealth({
      status: 'unavailable',
      isolated: false,
      hostExecution: 'unclassified',
      measuredAgeSeconds: 4,
    });
    const snake = parseSandboxHealth({
      status: 'unavailable',
      isolated: false,
      host_execution: 'unclassified',
      measured_age_seconds: 4,
    });
    expect(camel).toEqual(snake);
  });

  it("host_execution keeps its EMPTY string, which is a third state", () => {
    // The schema is explicit that empty means the policy could not be
    // resolved, and that a caller must not read it as permission in either
    // direction. `|| undefined` here would collapse it into "absent".
    const s = parseSandboxHealth({ status: 'unavailable', isolated: false, host_execution: '' });
    expect(s!.hostExecution).toBe('');
  });
});

// ---------------------------------------------------------------------------
// 2. THE SCREEN
// ---------------------------------------------------------------------------

function stubHealth(body: Record<string, unknown>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

const OK_HEALTH = { status: 'ok', version: 'test', ollama_status: 'connected' };

describe('P0-541 - the status card states where code runs', () => {
  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>).rigrun;
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('a backend with no sandbox block renders NOT KNOWN, never "runs on this machine"', async () => {
    stubHealth(OK_HEALTH);
    render(<SystemStatusCard />);
    await waitFor(() => expect(screen.queryByText('Code execution')).not.toBeNull());
    expect(screen.queryByText('Not known')).not.toBeNull();
    expect(screen.queryByText(/Runs on this machine/)).toBeNull();
    expect(screen.queryByText(/Isolated in a container/)).toBeNull();
  });

  it('an expired reading (isolated: null) renders NOT KNOWN, and the server reason is shown', async () => {
    const reason = "this server's last answer from the container engine is too old to describe the present";
    stubHealth({
      ...OK_HEALTH,
      sandbox: { status: 'unknown', isolated: null, measured_age_seconds: 900, reason },
    });
    render(<SystemStatusCard />);
    await waitFor(() => expect(screen.queryByText('Not known')).not.toBeNull());
    expect(screen.queryByText(/Runs on this machine/)).toBeNull();
    expect(screen.queryByText(reason)).not.toBeNull();
  });

  it('a machine with no container engine is told so plainly, in the product own words', async () => {
    const reason =
      'the container engine this server would use is not responding, so code runs on this machine instead of inside a container';
    stubHealth({
      ...OK_HEALTH,
      sandbox: { status: 'unavailable', isolated: false, measured_age_seconds: 2, reason },
    });
    render(<SystemStatusCard />);
    await waitFor(() => expect(screen.queryByText(/Runs on this machine/)).not.toBeNull());
    expect(screen.queryByText(reason)).not.toBeNull();
    // No errand. The product does not send anybody to a terminal or a website
    // over a degradation that is its own default configuration (P0-194).
    const card = screen.getByLabelText(/system status/i);
    expect(card.textContent).not.toMatch(/docker (run|install|desktop)/i);
    expect(card.textContent).not.toMatch(/https?:\/\//);
  });

  it('an isolated posture carries the AGE of the reading, because it is a prediction', async () => {
    stubHealth({
      ...OK_HEALTH,
      sandbox: {
        status: 'ok',
        isolated: true,
        measured_age_seconds: 3,
        host_execution: 'unclassified',
        // P0-1631/P0-1641. Without this block the card no longer claims
        // isolation at all, which is the point of the row: `isolated` is a
        // probe of the container ENGINE and this row is a claim about the
        // user's code. The age rendered is the OBSERVATION's.
        code_execution: { status: 'ready', observed_age_seconds: 3 },
      },
    });
    render(<SystemStatusCard />);
    // P0-409: an isolation claim describes an execution that has not happened,
    // and no refresh rate can make it a statement about a future run. The age
    // is what makes that visible rather than asserted in a comment.
    await waitFor(() =>
      expect(screen.queryByText(/Isolated in a container \(checked 3s ago\)/)).not.toBeNull(),
    );
  });

  it('a healthy engine with no container ever started does NOT get the tick', async () => {
    // THE ROW, ON THE SCREEN IT SHIPPED ON. P0-1641 drove the PACKAGED app
    // against the owner's real Docker 28.5.1 and this card read "Isolated in a
    // container (checked 17s ago)" while the same run's log said
    // `SANDBOX_POOL_WARMUP_ERR | docker run failed ... pull access denied for
    // rigrun-sandbox`.
    stubHealth({
      ...OK_HEALTH,
      sandbox: {
        status: 'ok',
        isolated: true,
        measured_age_seconds: 17,
        host_execution: 'unclassified',
        code_execution: {
          status: 'unavailable',
          image: 'rigrun-sandbox:latest',
          reason: 'the container RigRun runs code in is not on this machine yet',
        },
      },
    });
    render(<SystemStatusCard />);
    await waitFor(() => expect(screen.queryByText('Not known')).not.toBeNull());
    expect(screen.queryByText(/Isolated in a container/)).toBeNull();
    expect(
      screen.queryByText('the container RigRun runs code in is not on this machine yet')
    ).not.toBeNull();
    // Still no errand, in the new sentence as in the old ones.
    const card = screen.getByLabelText(/system status/i);
    expect(card.textContent).not.toMatch(/docker (run|build|install|desktop)/i);
    expect(card.textContent).not.toMatch(/https?:\/\//);
  });
});
