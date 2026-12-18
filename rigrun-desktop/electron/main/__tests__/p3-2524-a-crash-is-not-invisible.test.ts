// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-2524 — A CRASH AND ITS RESTART COULD BE COMPLETELY INVISIBLE TO
 * EVERY READINESS CONSUMER.
 *
 * Three facts compose into it, and each one is defensible alone:
 *
 *   1. `startBackendReadinessWatch` slows to 10,000 ms once it reaches `ready`;
 *   2. `publish()` returns early unless state, phase, url, staleness or the
 *      offending port CHANGED;
 *   3. the supervisor respawns the backend after 2,000 ms.
 *
 * So the ordinary crash is over before the next sample, and the renderer is
 * told nothing — not `gone`, not `starting`, not even a repeat of `ready`.
 * `serverAbsent`, the starting screen and the credential-wall probe all read
 * this same value and can all be up to ten seconds behind the process they
 * describe.
 *
 * THE FIRST TEST REPRODUCES THE DEFECT rather than asserting the cure, because
 * the cure is an extra publish and "an extra publish happened" is satisfiable
 * by an implementation that publishes on every tick — which would be a
 * different defect (the flap P0-161's tests exist to prevent). So: drive a
 * ready -> crash -> ready sequence with NO exit signal and show the consumer
 * sees one statement; then drive the same sequence WITH it.
 *
 * SAFETY: `pinnedFetch` is mocked, so no socket is opened.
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
  declareBackendExited,
  __resetBackendReadinessForTests,
  type BackendReadiness,
} from '../backend-readiness';

const URL_UNDER_TEST = 'http://localhost:8907/health';

function answers(status: number, body: unknown) {
  return { status, json: async () => body };
}

async function until(predicate: () => boolean, what: string, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

describe('P3-2524 — an exit reaches the readiness consumers', () => {
  let seen: BackendReadiness[] = [];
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

  it('REPRODUCES the defect: a crash the poll never samples emits nothing', async () => {
    // Every sample answers 200. That is what a 10-second poll sees when a
    // backend dies and is respawned inside one of its windows: it never
    // observes the gap at all.
    fetchMock.mockResolvedValue(answers(200, { version: '0.2.0' }));
    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => true });
    await until(() => seen.length >= 1, 'the first ready');

    const before = seen.length;
    // The process died and came back here, with no exit signal delivered.
    await new Promise((r) => setTimeout(r, 60));

    expect(
      seen.length,
      'the calibration arm is wrong: the poll published something on its own, so the test ' +
        'below would not be measuring the exit signal.',
    ).toBe(before);
  });

  it('publishes gone the moment the child exits, without waiting for a sample', async () => {
    fetchMock.mockResolvedValue(answers(200, { version: '0.2.0' }));
    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => true });
    await until(() => seen.some((s) => s.state === 'ready'), 'ready');

    declareBackendExited('crash');

    expect(
      seen.map((s) => s.state),
      'the exit produced no statement, so a consumer reading this value still believes the ' +
        'backend is ready — for up to ten seconds, which is the whole row.',
    ).toContain('gone');
  });

  it('recovers to ready on the next sample rather than ten seconds later', async () => {
    fetchMock.mockResolvedValue(answers(200, { version: '0.2.0' }));
    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => true });
    await until(() => seen.some((s) => s.state === 'ready'), 'ready');

    declareBackendExited('crash');
    // The other half, and the reason `declareBackendExited` brings the next
    // sample forward: a prompt death with a ten-second resurrection would show
    // a dead backend for longer than it was dead, which is worse than silence.
    await until(
      () => seen.filter((s) => s.state === 'ready').length >= 2,
      'ready again, promptly',
      2000,
    );
  });

  it('does not resurrect the last statement over the exit', async () => {
    // The trap a naive publish falls into. The stale arm re-states the
    // server's last word when a sample gets no reply, so without clearing it
    // the very next tick re-asserts the `ready` the process just stopped being
    // able to honour — and `stale: true` is not a state change a consumer
    // switching on `state` would notice.
    fetchMock.mockResolvedValueOnce(answers(200, { version: '0.2.0' }));
    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => true });
    await until(() => seen.some((s) => s.state === 'ready'), 'ready');

    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    declareBackendExited('crash');

    await until(() => seen.length >= 2, 'something after the exit');
    const after = seen.slice(seen.findIndex((s) => s.state === 'gone'));
    expect(
      after.some((s) => s.state === 'ready'),
      'a stale re-publish put `ready` back after the process had exited',
    ).toBe(false);
  });

  it('says nothing when the backend never answered even once', async () => {
    // `gone` is a claim that something was here and left. An install whose
    // binary is missing never had a server, and saying `gone` there suppresses
    // the bind-deadline message the user is owed — the exact mistake the
    // `everAnswered` gate in probe() exists to prevent.
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    startBackendReadinessWatch(URL_UNDER_TEST, { isProcessAlive: () => false });
    await until(() => seen.length >= 1, 'a first statement');

    const before = seen.filter((s) => s.state === 'gone').length;
    declareBackendExited('spawn-error');
    expect(seen.filter((s) => s.state === 'gone').length).toBe(before);
  });

  it('is inert when no watch is running', () => {
    // Called after `declareBackendNotStarted`, or before any watch, this must
    // not invent a statement about a URL nobody is watching.
    expect(() => declareBackendExited('crash')).not.toThrow();
    expect(seen).toEqual([]);
  });
});
