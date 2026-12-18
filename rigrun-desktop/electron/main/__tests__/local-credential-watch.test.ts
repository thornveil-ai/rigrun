// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-161 — the alarm for a server that gave this app no authority.
 *
 * WHAT THIS REPLACES. The check used to be a closure inside index.ts's
 * whenReady handler, and the only test of it asserted the text of its own
 * condition:
 *
 *	expect(source).toContain(
 *	  "if (effectiveMode === 'local' && serverEnabled && backendReady) {",
 *	);
 *
 * `backendReady` was the result of a 30-second blocking health probe, measured
 * against cold starts of 47 and 175 seconds. So the guard was false in exactly
 * the case it existed to explain, and the test made that permanent: any attempt
 * to remove the condition failed the suite.
 *
 * These are behavioural. Every case drives the real module with a real
 * subscription and asserts which sentence comes out.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { watchLocalCredential } from '../local-credential-watch';
import type { BackendReadiness } from '../backend-readiness';
import type { StartupNotice } from '../backend-process';
import type { LocalCredentialResult } from '../local-credential';

const GOOD: LocalCredentialResult = {
  ok: true,
  path: 'C:/profile/local-credential.json',
  username: 'local-owner',
  password: 'x'.repeat(47),
};

const MISSING: LocalCredentialResult = {
  ok: false,
  path: 'C:/profile/local-credential.json',
  reason: 'missing',
  detail: 'ENOENT',
};

function starting(phase: string, watchedMs: number): BackendReadiness {
  return { state: 'starting', phase, watchedMs, url: 'http://localhost:8901/health' };
}
const READY: BackendReadiness = {
  state: 'ready',
  watchedMs: 60_000,
  url: 'http://localhost:8901/health',
};
const UNREACHABLE: BackendReadiness = {
  state: 'unreachable',
  watchedMs: 1_000,
  url: 'http://localhost:8901/health',
};

/** A subscription, plus the handle that lets a test drive it. */
function bus() {
  const subs: Array<(r: BackendReadiness) => void> = [];
  return {
    subscribe: (cb: (r: BackendReadiness) => void) => {
      subs.push(cb);
      return () => {
        const i = subs.indexOf(cb);
        if (i >= 0) subs.splice(i, 1);
      };
    },
    push: (r: BackendReadiness) => subs.slice().forEach((s) => s(r)),
    get count() {
      return subs.length;
    },
  };
}

/** A controllable clock, so "the deadline elapsed" needs no real waiting. */
function clock() {
  const fired: Array<{ fn: () => void; cancelled: boolean }> = [];
  return {
    setTimer: (fn: () => void) => {
      const entry = { fn, cancelled: false };
      fired.push(entry);
      return entry;
    },
    clearTimer: (h: unknown) => {
      (h as { cancelled: boolean }).cancelled = true;
    },
    /** Fire every timer that has not been cancelled. */
    elapse: () => fired.filter((e) => !e.cancelled).forEach((e) => e.fn()),
  };
}

describe('P0-161: the local-credential alarm', () => {
  let notices: StartupNotice[];

  beforeEach(() => {
    notices = [];
  });

  function watch(over: Partial<Parameters<typeof watchLocalCredential>[0]> = {}) {
    const b = bus();
    const c = clock();
    const stop = watchLocalCredential({
      isLocalServer: true,
      url: 'http://localhost:8901/health',
      subscribe: b.subscribe,
      raise: (n) => notices.push(n),
      readCredential: () => GOOD,
      setTimer: c.setTimer,
      clearTimer: c.clearTimer,
      ...over,
    });
    return { bus: b, clock: c, stop };
  }

  it('says nothing when the server comes up and the credential is there', () => {
    const w = watch();
    w.bus.push(starting('resolving-chat-backend', 1_000));
    w.bus.push(READY);
    expect(notices).toEqual([]);
  });

  it('names the missing credential when the server comes up without one', () => {
    const w = watch({ readCredential: () => MISSING });
    w.bus.push(READY);
    expect(notices).toHaveLength(1);
    expect(notices[0].level).toBe('error');
    expect(notices[0].title).toContain('could not sign in to the local server');
    // The path, because "no credential on this machine" is what let it hide.
    expect(notices[0].body).toContain('local-credential.json');
  });

  // ------------------------------------------------------------------------
  // THE ONE THAT FAILS IF THE OLD SHAPE COMES BACK.
  // ------------------------------------------------------------------------
  it('FIRES when the port never answers at all', () => {
    const w = watch({ readCredential: () => GOOD });
    w.bus.push(UNREACHABLE);
    w.clock.elapse();
    expect(
      notices.map((n) => n.title),
      'a server that never opened its port produced no message at all — which is the ' +
        'silence a user experienced as a sign-in form they could not use',
    ).toContain('RigRun — the local server has not started');
    expect(notices[0].body).toContain('http://localhost:8901/health');
  });

  it('does NOT fire when the server is merely slow but still reporting', () => {
    // This is the whole lesson of P0-161 as an executable statement. The old
    // code gave the backend 30 seconds and then acted as though it were absent;
    // measured cold starts were 47 and 175 seconds. A server that names its
    // phase has bound its port and is working, and a stopwatch is not evidence
    // against it.
    const w = watch();
    w.bus.push(starting('resolving-chat-backend', 20_000));
    w.bus.push(starting('resolving-chat-backend', 120_000));
    w.bus.push(starting('opening-stores', 175_000));
    w.clock.elapse();
    expect(
      notices,
      'a deadline fired against a server that was reporting progress. That is the ' +
        '30-second timeout coming back wearing a different name.',
    ).toEqual([]);
  });

  it('still reports a missing credential after a start that outlived the deadline', () => {
    // And the alarm is not merely suppressed by slowness — it still arrives,
    // late, when the server finally answers. The old guard could not: by then
    // backendReady had been false for two minutes and the branch was gone.
    const w = watch({ readCredential: () => MISSING });
    w.bus.push(starting('resolving-chat-backend', 175_000));
    w.clock.elapse();
    expect(notices).toEqual([]);
    w.bus.push(READY);
    expect(notices).toHaveLength(1);
    expect(notices[0].title).toContain('could not sign in to the local server');
  });

  it('says nothing about a remote server, which provisions no local credential', () => {
    const w = watch({ isLocalServer: false, readCredential: () => MISSING });
    w.bus.push(READY);
    expect(notices).toEqual([]);
  });

  it('unsubscribes once it has answered, so it is not a permanent listener', () => {
    const w = watch();
    expect(w.bus.count).toBe(1);
    w.bus.push(READY);
    expect(w.bus.count).toBe(0);
  });

  it('can be stopped before it has answered', () => {
    const w = watch({ readCredential: () => MISSING });
    w.stop();
    w.bus.push(READY);
    w.clock.elapse();
    expect(notices).toEqual([]);
  });
});
