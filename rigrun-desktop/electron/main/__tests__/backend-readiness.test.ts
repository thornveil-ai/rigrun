// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-161 — the backend readiness watch.
 *
 * THE CASE THAT MATTERS IS THE FLAP, and it was found only by driving the
 * PACKAGED app. The first version of this module published 'gone' on any failed
 * probe once one had succeeded. Against a real server doing its model-server
 * sweep, the 2-second probe timed out repeatedly, and the main log recorded six
 * transitions in eighty seconds:
 *
 *	10:45:40.965  gone      watched=14995ms
 *	10:45:41.796  starting  watched=17525ms
 *	10:45:47.412  gone      watched=21447ms
 *	10:45:47.929  starting  watched=23970ms
 *	...
 *
 * Every 'gone' dropped the renderer's startup screen and put the email/password
 * form back on screen — at 21.7 seconds into a launch, which is exactly the wall
 * this whole item exists to remove, rebuilt out of the parts meant to remove it.
 *
 * The repair is not a longer timeout. It is that one sample cannot distinguish a
 * busy process from a dead one, and that the app already HAS an authoritative
 * death signal: the child process exiting. These tests pin that distinction.
 *
 * SAFETY. No socket is opened: pinnedFetch is mocked, so nothing here can reach
 * 8787 or anything else.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fetchMock = vi.fn();
vi.mock('../net-fetch', () => ({ pinnedFetch: (...args: unknown[]) => fetchMock(...args) }));
vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  startBackendReadinessWatch,
  stopBackendReadinessWatch,
  onBackendReadiness,
  __resetBackendReadinessForTests,
  classifyHealth,
  type BackendReadiness,
} from '../backend-readiness';

const URL_UNDER_TEST = 'http://localhost:8901/health';

function answers(status: number, body: unknown) {
  return { status, json: async () => body };
}

/** Wait until `predicate` holds, or fail. Polls, because the watch is a timer. */
async function until(predicate: () => boolean, what: string, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

describe('classifyHealth', () => {
  it('reads a 200 as ready', () => {
    const r = classifyHealth(200, { version: '0.2.0' }, URL_UNDER_TEST, 10);
    expect(r.state).toBe('ready');
    expect(r.version).toBe('0.2.0');
  });

  it('reads a 503 as the phase the server named', () => {
    const r = classifyHealth(
      503,
      { status: 'starting', phase: 'resolving-chat-backend', detail: 'looking', elapsed_ms: 1200 },
      URL_UNDER_TEST,
      10,
    );
    expect(r.state).toBe('starting');
    expect(r.phase).toBe('resolving-chat-backend');
    expect(r.detail).toBe('looking');
    expect(r.serverElapsedMs).toBe(1200);
  });

  it('reads any other answer as starting, without inventing a phase', () => {
    // A server that answered at all is up but not serving the API, which for a
    // user is the same situation. Putting a phase name on it would be putting
    // words in the server's mouth.
    const r = classifyHealth(502, {}, URL_UNDER_TEST, 10);
    expect(r.state).toBe('starting');
    expect(r.phase).toBeUndefined();
  });
});

describe('P0-161: a failed probe is not a state', () => {
  let seen: BackendReadiness[];
  let stop: (() => void) | null = null;

  beforeEach(() => {
    __resetBackendReadinessForTests();
    fetchMock.mockReset();
    seen = [];
    stop = onBackendReadiness((r) => seen.push(r));
  });

  afterEach(() => {
    if (stop) stop();
    stopBackendReadinessWatch();
    __resetBackendReadinessForTests();
  });

  it('keeps reporting the last phase the server named when a probe times out', async () => {
    const STARTING = {
      status: 'starting',
      phase: 'resolving-chat-backend',
      detail: 'looking for a model server',
      elapsed_ms: 5000,
    };
    fetchMock
      .mockResolvedValueOnce(answers(503, STARTING))
      .mockRejectedValue(new Error('TimeoutError: The operation was aborted'));

    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => true });

    await until(() => fetchMock.mock.calls.length >= 4, 'four probes');

    const states = seen.map((s) => s.state);
    expect(
      states,
      'a timed-out probe was published as a state change. The packaged app flapped ' +
        'starting -> gone -> starting six times in eighty seconds this way, and each ' +
        'flap put the sign-in form back on screen.',
    ).not.toContain('gone');
    expect(states).not.toContain('unreachable');
    expect(states.every((s) => s === 'starting')).toBe(true);

    const last = seen[seen.length - 1];
    expect(last.phase, 'the last statement was lost rather than kept').toBe(
      'resolving-chat-backend',
    );
    expect(last.stale, 'a re-published statement must be marked as one').toBe(true);
    expect(last.staleForMs).toBeGreaterThanOrEqual(0);
  });

  it('reports gone only when the process this app started has exited', async () => {
    let alive = true;
    fetchMock
      .mockResolvedValueOnce(answers(503, { status: 'starting', phase: 'opening-stores' }))
      .mockRejectedValue(new Error('ECONNREFUSED'));

    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => alive });

    await until(() => seen.some((s) => s.stale === true), 'a stale re-publish');
    expect(seen.map((s) => s.state)).not.toContain('gone');

    alive = false;
    await until(() => seen.some((s) => s.state === 'gone'), 'the gone transition');
  });

  it('says unreachable while the port has never answered at all', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => true });

    await until(() => seen.length >= 1, 'a first state');
    expect(seen[0].state).toBe('unreachable');
    // Not 'gone': nothing has ever been there, so nothing has left.
    expect(seen.map((s) => s.state)).not.toContain('gone');
  });

  it('says unreachable, not gone, when there is no server process at all', async () => {
    // FOUND IN THE PACKAGED APP. With the backend binary removed, nothing is
    // spawned, isBackendRunning() is false from the first millisecond, and the
    // first version of this module logged
    //
    //	BACKEND_READINESS | gone | watched=0ms
    //
    // before anything had been asked. 'gone' is a claim that something was here
    // and left. An install that never had a server has not lost one — and the
    // difference is load-bearing, because the bind deadline that tells the user
    // "nothing is listening" is armed against 'unreachable'.
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => false });

    // Waiting on PROBES, not on published states: publish() suppresses an
    // unchanged state, so two identical 'unreachable' results are one event.
    await until(() => fetchMock.mock.calls.length >= 3, 'three probes');
    expect(
      seen.map((s) => s.state),
      'a server that never existed was reported as one that died',
    ).not.toContain('gone');
    expect(seen.every((s) => s.state === 'unreachable')).toBe(true);
  });

  it('delivers the current state to a subscriber that arrives late', async () => {
    fetchMock.mockResolvedValue(answers(200, { version: '0.2.0' }));
    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => true });
    await until(() => seen.some((s) => s.state === 'ready'), 'ready');

    // At 'ready' there is no next transition, so a subscriber that only waited
    // for one would wait forever.
    const late: BackendReadiness[] = [];
    const stopLate = onBackendReadiness((r) => late.push(r));
    expect(late).toHaveLength(1);
    expect(late[0].state).toBe('ready');
    stopLate();
  });
});
