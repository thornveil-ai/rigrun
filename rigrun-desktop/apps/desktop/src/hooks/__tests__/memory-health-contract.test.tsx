// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-22 — the memory indicator had no relationship to memory.
//
// WHAT WAS ACTUALLY WRONG
// -----------------------
// The sidebar probed port 8096 and rendered "Memory layer offline" when the
// probe failed. Port 8096 is a compatibility ALIAS: internal/server/server.go
// binds the SAME http.Handler there that it binds on 8787, and says so —
// "the alias adds NO behavior of its own". Whether chat gets memory is decided
// by whether cmd/serve constructed the EmbeddingService and VectorStore.
//
// So the two were independent, and provably so in both directions:
//   - Jesse's machine: 8096 connection-refused (his binary predates the alias
//     entirely) while POST /api/v1/memory/search on 8787 returned a real
//     result set after 1.2s of genuine embedding work. Badge red, memory up.
//   - RIGRUN_MEMORY_DISABLE: turns memory off on BOTH ports while leaving the
//     8096 listener bound. Badge green, memory down.
//
// A probe that reports the opposite of the truth under two ordinary
// configurations is not a flaky indicator, it is an unrelated one.
//
// THE FIX THIS PINS
// -----------------
// The server now reports `memory_status` on GET /health, derived from the same
// embeddingService+vectorStore predicate handleMemorySearch gates its 503 on.
// The client reads that and nothing else. The three artefacts that keep the
// two ends agreeing are the same three as P3-16:
//
//   1. go-server .../openapi_contract_test.go — TestHealthSchemaMatchesTheHandler
//      pins openapi.yaml's HealthResponse to the Go struct by reflection.
//   2. packages/shared/.../api-types-generated.test.ts — the committed
//      api-types.ts must regenerate byte-identically from openapi.yaml.
//   3. THIS FILE — the client's read, exercised against the shape the server
//      actually serialises, typed through the generated type, so a rename that
//      survived (1) and (2) is a compile error here.
//
// The case that matters most is the LAST one: a backend with no memory_status
// key at all. That is not hypothetical — it is what Jesse is running. An
// absent field must read 'unknown', because the alternative (assume healthy)
// is the same defect as before with the sign flipped.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import type { components } from '@rigrun/shared';

const setRollingMemoryHealthMock = vi.fn();

// P3-307 added two more reads of this module to the hook. A factory mock
// replaces the WHOLE module, so an import the hook makes and this factory does
// not name arrives as undefined and the hook throws on call -- which is why
// these two are here rather than in the file that added them.
const setRollingAliasHealthMock = vi.fn();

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
    setRollingMemoryHealth: (...args: unknown[]) => setRollingMemoryHealthMock(...args),
    setRollingAliasHealth: (...args: unknown[]) => setRollingAliasHealthMock(...args),
    // The fixtures below all report `rolling_alias.port: '8096'`, so the port the
    // hook derives is 8096 either way and serveHealthAnd8096Refused still refuses
    // exactly what it says it refuses.
    getRollingAliasPort: () => 8096,
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetch: vi.fn(async () => {
      throw new Error('P0-218: apiFetch reached the network in a test that never stubbed it');
    }),
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const { useBackendStatus } = await import('../use-backend-status');

type HealthResponse = components['schemas']['HealthResponse'];

/**
 * A verbatim GET /health body from a backend with memory wired, as served by
 * handleHealth. Typed as the GENERATED type, so if memory_status leaves the
 * spec or changes shape this file stops compiling.
 */
const HEALTHY: HealthResponse = {
  // 35A (P3-82) made the rolling-memory alias observable: only the server can
  // tell "I bound this port" from "something else is on it", so /health now
  // reports it and openapi.yaml marks it required. A fixture typed as the
  // generated HealthResponse therefore has to carry it -- which is this file's
  // own stated mechanism working, not a chore.
  // 39C (P0-174) made the chat-backend search asynchronous, so the server now
  // reports which of four states it is in rather than blocking startup until it
  // knows. `ready` is the case here: the configured backend answered its probe
  // and no search ran. openapi.yaml marks it required because the handler always
  // emits it -- so this fixture must carry it, which is the same mechanism the
  // header above describes, firing for the second time and working.
  chat_backend: { state: 'ready', elapsed_ms: 0 },
  // P2-2523: /health names the PROCESS it came from, so a client can tell a
  // restart from an aged-out token. Required on the generated type, which is
  // why this fixture carries it.
  process: { boot_id: 'bootid0000000000', started_at: '2026-09-22T14:02:11Z', uptime_seconds: 1 },
  rolling_alias: { port: '8096', bound: true },
  status: 'ok',
  version: '0.2.0',
  air_gapped: false,
  ollama_status: 'ok',
  cloud_status: 'not_configured',
  cache_enabled: true,
  cache_entries: 2,
  cache_hit_rate: 0.988,
  fips_mode: false,
  fips_available: false,
  memory_status: 'ok',
  // 52B (P0-353) made code-execution isolation observable for the same reason
  // the two above are here: only the server can tell "I can reach a container
  // engine" from "some daemon is running on this box", and a client that
  // probes for Docker itself gets the wrong answer exactly where it matters.
  // openapi.yaml marks it required, so this fixture carries it — the third
  // time this file's stated mechanism has fired, and the third time it worked.
  sandbox: { status: 'ok', isolated: true, measured_age_seconds: 3, host_execution: 'unclassified' },
};

/**
 * The body Jesse's running backend actually returns — captured from
 * `curl localhost:8787/health` against it. Note what is NOT here.
 */
const PRE_MEMORY_STATUS_BACKEND = {
  status: 'ok',
  version: '0.2.0',
  ollama_status: 'ok',
  cloud_status: 'not_configured',
  cache_enabled: true,
  cache_entries: 2,
  cache_hit_rate: 0.9881516587677726,
  fips_mode: false,
  fips_available: false,
};

/**
 * Serve /health from `body`, and refuse everything else — which is exactly
 * what port 8096 does on Jesse's machine. Every case below therefore runs with
 * the old probe target DOWN, so any test that passes is passing despite it.
 */
function serveHealthAnd8096Refused(body: unknown) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('8096')) throw new TypeError('Failed to fetch');
    return { ok: true, json: async () => body } as Response;
  });
}

beforeEach(() => {
  // Only backend_url is set, so resolveRollingMemoryHealthUrl() takes the
  // 'auto' branch and derives the :8096 URL — i.e. the default configuration
  // the false alarm was reported under.
  const entries = new Map<string, string>([['rigrun_backend_url', 'http://localhost:8787']]);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => entries.get(k) ?? null,
    setItem: (k: string, v: string) => void entries.set(k, v),
    removeItem: (k: string) => void entries.delete(k),
    clear: () => entries.clear(),
    key: () => null,
    length: 0,
  } satisfies Storage);
  setRollingMemoryHealthMock.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('memory health contract', () => {
  it('reports memory ok while the 8096 probe is refused — the exact false alarm', async () => {
    vi.stubGlobal('fetch', serveHealthAnd8096Refused(HEALTHY));

    const { result } = renderHook(() => useBackendStatus());

    await waitFor(() => expect(result.current.loading).toBe(false));

    // The state that used to render "Memory layer offline".
    expect(result.current.chatEndpointStatus).toBe('unreachable');
    // What the server says, which is the only thing that knows.
    expect(result.current.memoryStatus).toBe('ok');
  });

  it('reads a backend that does not report memory_status as unknown, never ok', async () => {
    vi.stubGlobal('fetch', serveHealthAnd8096Refused(PRE_MEMORY_STATUS_BACKEND));

    const { result } = renderHook(() => useBackendStatus());

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.connected).toBe(true);
    expect(result.current.memoryStatus).toBe('unknown');
  });

  it('passes through the degraded states the server documents', async () => {
    for (const state of ['unavailable', 'not_configured'] as const) {
      vi.stubGlobal('fetch', serveHealthAnd8096Refused({ ...HEALTHY, memory_status: state }));

      const { result, unmount } = renderHook(() => useBackendStatus());
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.memoryStatus).toBe(state);
      unmount();
    }
  });

  it('treats a value it does not recognise as unknown rather than passing it through', async () => {
    vi.stubGlobal('fetch', serveHealthAnd8096Refused({ ...HEALTHY, memory_status: 'partially' }));

    const { result } = renderHook(() => useBackendStatus());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.memoryStatus).toBe('unknown');
  });

  it('still feeds the 8096 probe to the chat router, which is its real job', async () => {
    // The probe is not deleted, because getChatCompletionsBase() fails open on
    // it. Removing it while removing the badge would have quietly changed
    // where chat completions get POSTed.
    vi.stubGlobal('fetch', serveHealthAnd8096Refused(HEALTHY));

    const { result } = renderHook(() => useBackendStatus());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(setRollingMemoryHealthMock).toHaveBeenCalledWith('unreachable');
  });
});
