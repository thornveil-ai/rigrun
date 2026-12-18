// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-175 — the launch that knew, and said nothing.
 *
 * When `startBackend()` cannot take a port it returns 'port-unavailable', and
 * index.ts skips the readiness watch. Both halves of that are right: there is no
 * process to poll, and the address the watch would have used is the DEFAULT
 * port, which in that situation is very likely held by whatever took it —
 * polling it would report a stranger's server as ours and sign the user in
 * to it.
 *
 * But skipping the watch left `getBackendReadiness()` at null for the life of
 * the window, and null means "nobody has looked yet" — which the renderer
 * renders as the startup screen. So the ONE launch where the app knows for
 * certain that no server exists was the launch that showed "starting…" with no
 * end and nothing to press, directly behind a modal dialog that had just said
 * the server did not start. Two correct decisions, one dead end.
 *
 * These pin the three properties that make the fix a fix rather than a message:
 * the state is published, it is 'unreachable' and not 'gone', and no socket is
 * opened to produce it.
 *
 * SAFETY. pinnedFetch is mocked and asserted unused, so nothing here can reach
 * 8787 or any other port.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fetchMock = vi.fn();
vi.mock('../net-fetch', () => ({ pinnedFetch: (...args: unknown[]) => fetchMock(...args) }));
vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  declareBackendNotStarted,
  getBackendReadiness,
  onBackendReadiness,
  __resetBackendReadinessForTests,
  type BackendReadiness,
} from '../backend-readiness';

const HEALTH_URL = 'http://localhost:8787/health';
const DETAIL = 'RigRun could not start its own server on this computer, so nothing is listening.';

describe('P0-175: a backend that never started says so', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    __resetBackendReadinessForTests();
  });

  afterEach(() => {
    __resetBackendReadinessForTests();
  });

  it('leaves a readable state behind, rather than the null the renderer reads as "still starting"', () => {
    expect(getBackendReadiness(), 'precondition: nothing has looked yet').toBeNull();

    declareBackendNotStarted(HEALTH_URL, DETAIL);

    const now = getBackendReadiness();
    expect(
      now,
      'readiness stayed null, so the renderer cannot tell "no server exists" from ' +
        '"the watcher has not spoken yet" — and renders the startup screen forever.',
    ).not.toBeNull();
    expect(now!.state).toBe('unreachable');
    expect(now!.url).toBe(HEALTH_URL);
    expect(now!.detail).toBe(DETAIL);
  });

  it("says 'unreachable', not 'gone' — nothing was here to leave", () => {
    // The same distinction probe() guards with `everAnswered`. 'gone' is a claim
    // that a server was running and stopped; an install whose server never
    // started has not lost one.
    declareBackendNotStarted(HEALTH_URL, DETAIL);
    expect(getBackendReadiness()!.state).not.toBe('gone');
  });

  it('reaches a subscriber that was already listening', () => {
    const seen: BackendReadiness[] = [];
    const stop = onBackendReadiness((r) => seen.push(r));
    try {
      declareBackendNotStarted(HEALTH_URL, DETAIL);
    } finally {
      stop();
    }
    expect(seen.map((s) => s.state)).toEqual(['unreachable']);
  });

  it('reaches a subscriber that arrives afterwards', () => {
    // The window is created before this runs on some paths, and a renderer that
    // subscribes late must not wait for a transition that is never coming.
    declareBackendNotStarted(HEALTH_URL, DETAIL);
    const seen: BackendReadiness[] = [];
    const stop = onBackendReadiness((r) => seen.push(r));
    stop();
    expect(seen.map((s) => s.state)).toEqual(['unreachable']);
  });

  it('opens no socket to establish it', async () => {
    declareBackendNotStarted(HEALTH_URL, DETAIL);
    // Give any timer the call might have armed a chance to fire.
    await new Promise((r) => setTimeout(r, 250));
    expect(
      fetchMock.mock.calls.length,
      'a probe was issued against a port this app could not take — which is most ' +
        "likely someone else's server, and reporting it as ours would sign the user in to it.",
    ).toBe(0);
    expect(getBackendReadiness()!.state).toBe('unreachable');
  });
});
