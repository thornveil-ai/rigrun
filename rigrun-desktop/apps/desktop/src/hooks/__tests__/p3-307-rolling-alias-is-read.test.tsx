// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-307 — the desktop was still inferring backend identity from a
// port probe, five waves after the server started reporting it.
//
// WHAT WAS ACTUALLY WRONG
// -----------------------
// P3-82 added `rolling_alias` to GET /health for one reason, stated at the
// bind site in internal/server/server.go:
//
//     the alias port is NOT served by this process; a client that probes it
//     may reach a different backend
//
// The Go server binds the alias SYNCHRONOUSLY so it can say `bound: false`
// when something else already holds the port. P3-77 carried the field through
// the main-process allow-list. electron/main/ipc/backend.ts narrows it, and
// its own comment calls it "the field P3-82 added so the desktop would STOP
// inferring backend identity from a port probe".
//
// Nothing read it. wiring-gate.mjs RULE 8 counted it as one of eight IPC
// fields with zero renderer readers, and the inference it was built to replace
// was still the only thing running:
//
//   - apps/desktop/src/lib/api.ts    `u.port = String(ROLLING_MEMORY_DEFAULT_PORT)`
//   - apps/desktop/src/hooks/use-backend-status.ts   `u.port = '8096'`
//
// Two independent hardcodings of a number the server can move.
//
// WHY THAT IS A LIVE DEFECT AND NOT A TIDINESS ITEM
// -------------------------------------------------
// 1. THE PORT MOVES. rollingAliasPort() reads RIGRUN_ROLLING_MEMORY_PORT so an
//    operator whose 8096 is spoken for can relocate the alias. Arithmetic
//    cannot follow it, so the feature silently vanished on precisely the
//    machine that had to configure it.
//
// 2. SOMEBODY ELSE HOLDS 8096. The bind fails, the server records
//    `bound: false` and keeps running — and the probe of the derived URL
//    SUCCEEDS, against a stranger's listener. rmStatus went 'ok', the
//    degraded banner stayed hidden, and getChatCompletionsBase() POSTed the
//    conversation to another process. A green probe was the failure mode, not
//    a red one, which is exactly why no amount of probing could have caught it.
//
// WHAT THIS FILE PINS
// -------------------
// Each case below fails if the hook stops reading `rolling_alias` and goes
// back to arithmetic. Case 2 is the one that matters: the alias URL answers
// 200, and the correct behaviour is still to refuse it.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import type { components } from '@rigrun/shared';

const { useBackendStatus } = await import('../use-backend-status');
const {
  setRollingAliasHealth,
  getRollingAliasPort,
  getChatCompletionsBase,
  rollingAliasDisowned,
  deriveRollingMemoryFromBackend,
  refreshBackendUrlCache,
  getBackendUrl,
} = await import('@/lib/api');

type HealthResponse = components['schemas']['HealthResponse'];

/** A /health body typed as the GENERATED type, so a spec rename breaks here. */
const base: HealthResponse = {
  status: 'ok',
  version: '0.2.0',
  air_gapped: false,
  ollama_status: 'ok',
  cloud_status: 'not_configured',
  cache_enabled: true,
  // openapi.yaml marks these required, so a fixture typed as the GENERATED
  // HealthResponse has to carry them. That is the same mechanism
  // memory-health-contract.test.tsx documents, firing again: P3-307 joined all
  // four to features/sidebar/system-status-card.tsx in the same change.
  cache_entries: 2,
  cache_hit_rate: 0.5,
  fips_mode: false,
  fips_available: false,
  memory_status: 'ok',
  chat_backend: { state: 'ready', elapsed_ms: 0 },
  // P2-2523: /health names the PROCESS it came from, so a client can tell a
  // restart from an aged-out token. Required on the generated type, which is
  // why this fixture carries it.
  process: { boot_id: 'bootid0000000000', started_at: '2026-09-22T14:02:11Z', uptime_seconds: 1 },
  rolling_alias: { port: '8096', bound: true },
  // P0-353. Same mechanism as the comment above: the server reports whether
  // code execution is isolated, openapi.yaml marks it required, so a fixture
  // typed as the generated HealthResponse has to carry it.
  sandbox: { status: 'ok', isolated: true, measured_age_seconds: 3, host_execution: 'unclassified' },
};

/** Every URL this collects is one the hook actually asked for. */
let probed: string[] = [];

/**
 * Serve /health from `body` on 8787, and answer 200 on EVERY other URL.
 *
 * That second half is the point. The dangerous configuration is not one where
 * the alias port is dead — it is one where the alias port is ALIVE and owned
 * by somebody else. A probe cannot tell those apart, so this stub refuses
 * nothing and the only thing that can produce the right answer is reading
 * what the server said.
 */
function serveEverything(body: unknown) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    probed.push(url);
    return { ok: true, json: async () => body } as Response;
  });
}

beforeEach(() => {
  probed = [];
  const entries = new Map<string, string>([['rigrun_backend_url', 'http://localhost:8787']]);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => entries.get(k) ?? null,
    setItem: (k: string, v: string) => void entries.set(k, v),
    removeItem: (k: string) => void entries.delete(k),
    clear: () => entries.clear(),
    key: () => null,
    length: 0,
  } satisfies Storage);
  setRollingAliasHealth(null);
});

afterEach(() => {
  cleanup();
  setRollingAliasHealth(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('P3-307 — the desktop reads rolling_alias instead of inferring it', () => {
  it('probes the port the SERVER reported, not the 8096 it used to assume', async () => {
    vi.stubGlobal('fetch', serveEverything({ ...base, rolling_alias: { port: '9123', bound: true } }));

    const { result } = renderHook(() => useBackendStatus());
    await waitFor(() => expect(result.current.loading).toBe(false));

    // Before the join this read `http://localhost:8096/health` on every
    // machine, including the ones where RIGRUN_ROLLING_MEMORY_PORT had moved
    // the listener — so the operator who followed the documented remedy was
    // the operator whose alias stopped being found.
    expect(probed.some((u) => u.includes('9123'))).toBe(true);
    expect(probed.some((u) => u.includes('8096'))).toBe(false);
    expect(getRollingAliasPort()).toBe(9123);
  });

  it('refuses an alias the server disowned, even though probing it SUCCEEDS', async () => {
    // A backend URL that is NOT the Electron default: readBrowserBackendOverride
    // declines `http://localhost:8787` in local mode (P0-106), so with the
    // beforeEach value getChatCompletionsBase() returns SAME_ORIGIN from its
    // first branch and never reaches the derivation this case is about — the
    // assertion would pass while proving nothing.
    const entries = new Map<string, string>([
      ['rigrun_backend_url', 'http://192.0.2.10:8787'],
      ['rigrun_backend_mode', 'shared'],
    ]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => entries.get(k) ?? null,
      setItem: (k: string, v: string) => void entries.set(k, v),
      removeItem: (k: string) => void entries.delete(k),
      clear: () => entries.clear(),
      key: () => null,
      length: 0,
    } satisfies Storage);

    vi.stubGlobal(
      'fetch',
      serveEverything({
        ...base,
        rolling_alias: { port: '8096', bound: false, reason: 'listen tcp 127.0.0.1:8096: bind: address already in use' },
      }),
    );

    const { result } = renderHook(() => useBackendStatus());
    await waitFor(() => expect(result.current.loading).toBe(false));

    // The stub answers 200 on every URL, so the old code would have recorded
    // 'ok' here and left chat pointed at a stranger's listener.
    expect(result.current.chatEndpointStatus).toBe('unreachable');
    // And it does not even ask: asking is what produced the wrong answer.
    expect(probed.some((u) => u.includes('8096'))).toBe(false);
    expect(rollingAliasDisowned()).toBe(true);

    // The chat router — the thing that decides where the conversation goes.
    // refreshBackendUrlCache() first because getChatCompletionsBase() reads a
    // module-level cache, and an unseeded cache is SAME_ORIGIN, which returns
    // before the derivation is ever reached: the assertion would pass without
    // proving anything.
    await refreshBackendUrlCache();
    expect(getBackendUrl()).toBe('http://192.0.2.10:8787');
    expect(getChatCompletionsBase()).toBe('http://192.0.2.10:8787');
  });

  it('leaves the derivation alone for a backend that never reported the field', async () => {
    // A backend predating P3-82 asserted nothing. Manufacturing `bound: false`
    // for it would route chat away from a proxy that is working, which is the
    // P3-22 defect with the sign flipped.
    const { rolling_alias: _omitted, ...preP382 } = base;
    vi.stubGlobal('fetch', serveEverything(preP382));

    const { result } = renderHook(() => useBackendStatus());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(rollingAliasDisowned()).toBe(false);
    expect(getRollingAliasPort()).toBe(8096);
    expect(probed.some((u) => u.includes('8096'))).toBe(true);
    expect(result.current.chatEndpointStatus).toBe('ok');
  });

  it('accepts the camelCase spelling the IPC sanitiser produces', async () => {
    // The packaged app takes the IPC branch and receives the main-process
    // projection, not the server's snake_case. P3-285's whole finding was a
    // field that crossed one of those two transports and not the other.
    setRollingAliasHealth({ port: '9123', bound: true });
    expect(deriveRollingMemoryFromBackend('http://localhost:8787')).toBe('http://localhost:9123');

    vi.stubGlobal('fetch', serveEverything({ ...base, rollingAlias: { port: '7777', bound: true } }));
    const { result } = renderHook(() => useBackendStatus());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(getRollingAliasPort()).toBe(7777);
  });

  it('refuses a port value that would serialise to no port at all', async () => {
    // rollingAliasPort() on the Go side refuses an unusable value back to the
    // default rather than binding port 0. `u.port = '0'` here serialises to a
    // URL with NO port — i.e. the backend's own origin wearing the alias's
    // name, which is the one derivation that cannot be told apart from a
    // working one by looking at the result.
    setRollingAliasHealth({ port: '0', bound: true });
    expect(getRollingAliasPort()).toBe(8096);
    setRollingAliasHealth({ port: 'eight thousand', bound: true });
    expect(getRollingAliasPort()).toBe(8096);
  });
});
