// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runGoal, formatDuration, type ProgressEvent, type RunResult } from '../api';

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
    apiFetch: vi.fn(),
    getApiBaseLive: () => 'http://localhost:8080/v1',
    // FINISH.md P0-114: the SSE paths now read getToken() for their Authorization
    // header. Null keeps these frame-parsing tests focused on parsing; the header
    // itself is asserted in sse-auth-header.test.ts.
    getToken: () => null,
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

/**
 * Builds a fetch Response whose body streams the given chunks verbatim, so a
 * test can split SSE frames at deliberately awkward byte boundaries.
 */
function streamingResponse(chunks: string[], ok = true, status = 200): Response {
  const encoder = new TextEncoder();
  let i = 0;
  const body = {
    getReader: () => ({
      read: async () =>
        i < chunks.length
          ? { done: false, value: encoder.encode(chunks[i++]) }
          : { done: true, value: undefined },
      releaseLock: () => {},
    }),
  };
  return { ok, status, body, json: async () => ({}) } as unknown as Response;
}

describe('runGoal SSE parsing', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('dispatches progress, result and ignores done', async () => {
    const result: RunResult = {
      plan: { goal: 'g', tasks: [] },
      results: [],
      duration_ns: 1_000_000_000,
    };
    vi.mocked(fetch).mockResolvedValue(
      streamingResponse([
        'event: progress\ndata: {"kind":"plan","message":"2 tasks"}\n\n',
        `event: result\ndata: ${JSON.stringify(result)}\n\n`,
        'event: done\ndata: {"verified":true}\n\n',
      ]),
    );

    const progress: ProgressEvent[] = [];
    const onResult = vi.fn();
    const onError = vi.fn();
    await runGoal('g', { onProgress: (e) => progress.push(e), onResult, onError });

    expect(progress).toHaveLength(1);
    expect(progress[0].kind).toBe('plan');
    expect(onResult).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  // The stream arrives in arbitrary TCP chunks. A frame split mid-JSON must be
  // buffered, not dropped — otherwise progress silently disappears under load,
  // which is exactly when the user is watching.
  it('reassembles a frame split across chunk boundaries', async () => {
    vi.mocked(fetch).mockResolvedValue(
      streamingResponse([
        'event: prog',
        'ress\ndata: {"kind":"cod',
        'er","task_id":"T1"}',
        '\n\nevent: progress\ndata: {"kind":"verifier","task_id":"T1"}\n\n',
      ]),
    );

    const progress: ProgressEvent[] = [];
    await runGoal('g', { onProgress: (e) => progress.push(e) });

    expect(progress.map((p) => p.kind)).toEqual(['coder', 'verifier']);
    expect(progress[0].task_id).toBe('T1');
  });

  it('ignores keepalive comment lines', async () => {
    vi.mocked(fetch).mockResolvedValue(
      streamingResponse([
        ': keepalive\n\n',
        'event: progress\ndata: {"kind":"coder"}\n\n',
        ': keepalive\n\n',
      ]),
    );

    const progress: ProgressEvent[] = [];
    const onError = vi.fn();
    await runGoal('g', { onProgress: (e) => progress.push(e), onError });

    expect(progress).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('surfaces an error event rather than treating it as progress', async () => {
    vi.mocked(fetch).mockResolvedValue(
      streamingResponse(['event: error\ndata: {"error":"architect: HTTP 401"}\n\n']),
    );

    const onError = vi.fn();
    const onResult = vi.fn();
    await runGoal('g', { onError, onResult });

    expect(onError).toHaveBeenCalledWith('architect: HTTP 401');
    expect(onResult).not.toHaveBeenCalled();
  });

  // A precondition failure explains what to configure; flattening it to a
  // status code would leave the user with nothing to act on.
  it('passes through a non-2xx body message', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 412,
      body: null,
      json: async () => ({ error: 'local stack is missing role(s): verifier' }),
    } as unknown as Response);

    const onError = vi.fn();
    await runGoal('g', { onError });

    expect(onError).toHaveBeenCalledWith('local stack is missing role(s): verifier');
  });

  // Malformed JSON is dropped, never guessed at — inventing a shape here would
  // put fabricated progress in front of the user.
  it('drops an unparseable frame without calling back', async () => {
    vi.mocked(fetch).mockResolvedValue(
      streamingResponse([
        'event: progress\ndata: {not json}\n\n',
        'event: progress\ndata: {"kind":"coder"}\n\n',
      ]),
    );

    const progress: ProgressEvent[] = [];
    const onError = vi.fn();
    await runGoal('g', { onProgress: (e) => progress.push(e), onError });

    expect(progress).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('sends the goal in the POST body, not the URL', async () => {
    vi.mocked(fetch).mockResolvedValue(streamingResponse([]));
    await runGoal('a multi-line\ngoal', {}, { skipBreaker: true, maxAttempts: 2 });

    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).not.toContain('goal');
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body.goal).toBe('a multi-line\ngoal');
    expect(body.skip_breaker).toBe(true);
    expect(body.max_attempts).toBe(2);
  });
});

describe('formatDuration', () => {
  it('renders Go nanosecond durations', () => {
    expect(formatDuration(0)).toBe('');
    expect(formatDuration(undefined)).toBe('');
    expect(formatDuration(250_000_000)).toBe('250ms');
    expect(formatDuration(8_300_000_000)).toBe('8.3s');
    expect(formatDuration(109_000_000_000)).toBe('1m 49s');
  });
});

// ---------------------------------------------------------------------------
// fetchStackStatus — a nil Go slice must not reach the renderer as null
//
// This is a regression test for a crash that shipped: GET /orchestrator/stack
// answers {"roles":null,...} on an unconfigured stack, StackStatus declares
// roles as a plain array, and OrchestratorPanel's `status.roles.length === 0`
// threw into the app-level error boundary. Every fresh install was in that
// state, so Settings -> Agentic crashed the first time it was opened.
//
// It was invisible for as long as it existed because nothing ever opened that
// tab: the reachability crawl's Settings phase stopped early, so eight of the
// eleven tabs were never clicked.
// ---------------------------------------------------------------------------

describe('fetchStackStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('turns a null roles slice into an empty array', async () => {
    const { apiFetch } = await import('@/lib/api');
    const { fetchStackStatus } = await import('../api');
    vi.mocked(apiFetch).mockResolvedValueOnce({
      roles: null,
      complete: false,
      ready: false,
      architect_configured: false,
    } as never);

    const status = await fetchStackStatus();

    expect(status.roles).toEqual([]);
    // The exact expression that crashed.
    expect(status.roles.length === 0).toBe(true);
    expect(status.complete).toBe(false);
  });

  it('passes a populated roles array through untouched', async () => {
    const { apiFetch } = await import('@/lib/api');
    const { fetchStackStatus } = await import('../api');
    const roles = [
      { role: 'coder', model: 'gemma4:12b', base_url: 'http://x', reachable: true },
    ];
    vi.mocked(apiFetch).mockResolvedValueOnce({
      roles,
      complete: false,
      ready: false,
      architect_configured: true,
    } as never);

    const status = await fetchStackStatus();

    expect(status.roles).toEqual(roles);
    expect(status.architect_configured).toBe(true);
  });
});

describe('fetchAgenticGate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('turns a null have list into an empty array', async () => {
    const { apiFetch } = await import('@/lib/api');
    const { fetchAgenticGate } = await import('../api');
    vi.mocked(apiFetch).mockResolvedValueOnce({
      have: null,
      required: 3,
      dependencies: [],
    } as never);

    const gate = await fetchAgenticGate();

    expect(gate.have).toEqual([]);
  });
});

