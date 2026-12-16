// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-114 — the two SSE paths in features/orchestrator/api.ts send an
 * Authorization header.
 *
 * These two cannot use `apiFetch` (they need the raw ReadableStream), so they
 * were left on bare `fetch` and silently had no Authorization while every
 * sibling call carried one. That was invisible while the desktop ran with
 * `-no-auth`: everyone was the same anonymous caller, so nothing disagreed.
 *
 * Wave 32 made it visible by landing both halves at once. P0-112 removed the
 * flag, so `startBuild` (via apiFetch) began creating builds as `local-owner`;
 * P0-79 added build ownership, so `streamBuild` — arriving as `anonymous` —
 * was refused by the ownership gate on a build the same user had just created.
 * `buildRunStore.ts:501` is a live production caller, so the agentic build
 * attach path was broken at HEAD between those two landings.
 *
 * The absent-token case is asserted deliberately: the rule here is the same one
 * 31B set for X-Classification. When there is no token, send no header — a
 * fabricated identity is worse than an absent one.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const setTokenAccessor = vi.fn();
let currentToken: string | null = null;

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
    apiFetch: vi.fn(async () => ({})),
    getApiBaseLive: () => 'http://localhost:19999/v1',
    getToken: () => currentToken,
    setTokenAccessor,
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: { getState: () => ({ activeConversation: null }) },
}));

/** Records every fetch and returns an immediately-closed SSE stream. */
function recordFetch() {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = vi.fn(async (url: unknown, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return {
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', impl);
  return calls;
}

describe('P0-114 — orchestrator SSE paths authenticate', () => {
  beforeEach(() => {
    currentToken = null;
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('streamBuild sends Authorization — the live caller that broke at HEAD', async () => {
    currentToken = 'local-owner-token';
    const calls = recordFetch();
    const { streamBuild } = await import('../api');

    await streamBuild('build-42', {});

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/orchestrator/builds/build-42/stream');
    expect(calls[0].headers.Authorization).toBe('Bearer local-owner-token');
  });

  it('runGoal sends Authorization alongside Content-Type', async () => {
    currentToken = 'local-owner-token';
    const calls = recordFetch();
    const { runGoal } = await import('../api');

    await runGoal('anything', {});

    expect(calls).toHaveLength(1);
    expect(calls[0].headers.Authorization).toBe('Bearer local-owner-token');
    // The pre-existing header must survive the spread, not be clobbered by it.
    expect(calls[0].headers['Content-Type']).toBe('application/json');
  });

  it('sends NO Authorization header when there is no token — not a fabricated one', async () => {
    currentToken = null;
    const calls = recordFetch();
    const { streamBuild } = await import('../api');

    await streamBuild('build-42', {});

    expect(Object.keys(calls[0].headers)).not.toContain('Authorization');
  });
});
