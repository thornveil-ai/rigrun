// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-205 -- the class where a GREEN PROBE is the failure mode.
//
// P3-307 removed two instances of it: the renderer derived the rolling-memory
// alias port by writing `u.port = '8096'` instead of reading the `rolling_alias`
// field the server reports, so when a stranger held 8096 the Go bind failed,
// /health said `bound: false`, and the client's probe of the derived URL
// SUCCEEDED against the stranger's listener. Status went 'ok', no banner fired,
// and getChatCompletionsBase() POSTed the conversation there. internal/server/
// server.go states the hazard at the bind site verbatim: "a client that probes
// it may reach a different backend."
//
// THIS FILE IS ABOUT THE SAME SHAPE ONE LEVEL UP -- the HOST, not the port.
//
// SystemStatusCard is the "what actually works right now" surface: backend
// health, engine, models, FIPS mode, cache stats. Its Electron branch goes
// through IPC. Its browser branch read, as a full literal:
//
//     fetch('http://localhost:8787/health', …)
//
// The port is not fixed. electron/main/backend-port.ts moves the backend to
// 8800-8809 when 8787 is taken and index.ts rewrites the `backend_url`
// preference to match; a dev server can be pointed anywhere with
// RIGRUN_SERVER_URL, and next.config.mjs's rewrites exist so that setting is
// obeyed. That rewrite block states the rule for this whole tree: "Silently
// reaching the default backend is the behaviour that has to stay impossible."
//
// So on exactly the machine that had to move, this card probed 8787 -- and if
// ANYTHING answered there it rendered that stranger's status, version and FIPS
// mode as this install's. Every signal green, every fact about another process.
//
// WHY NO ORDINARY GATE CATCHES IT, AND WHY THIS TEST LOOKS THE WAY IT DOES
// -----------------------------------------------------------------------
// A probe that succeeds against the wrong process reports success. There is no
// failing signal to assert on. What CAN be asserted is the address attempted,
// so that is what this file measures: the recorder captures the URL and then
// THROWS, so no test here can rest on a fabricated answer either.
//
// SAFETY
// ------
// `fetch` is replaced with a recorder that records and throws. Nothing in this
// file can reach the owner's backend on :8787 or anywhere else, which is both
// the point of the test and a precondition of running it.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { SystemStatusCard } from '../system-status-card';

vi.mock('@/stores/modelStore', () => ({
  useModelStore: (selector: (s: { cloudConfigured: boolean }) => unknown) =>
    selector({ cloudConfigured: false }),
}));

let attempted: string[] = [];

beforeEach(() => {
  attempted = [];
  // BROWSER branch: no preload bridge. This is the branch that fetches.
  delete (window as unknown as { rigrun?: unknown }).rigrun;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      attempted.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      throw new Error('P0-205 test: no request may leave this process');
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('P0-205 -- the status card probes the configured backend, not a literal', () => {
  it('never addresses a hardcoded port', async () => {
    render(<SystemStatusCard />);
    await waitFor(() => expect(attempted.length).toBeGreaterThan(0));

    // THE assertion. Before the fix every one of these was
    // 'http://localhost:8787/health'.
    for (const url of attempted) {
      expect(url).not.toMatch(/:8787/);
      expect(url).not.toMatch(/localhost|127\.0\.0\.1/);
    }
  });

  it('asks for /health relatively, so the dev proxy decides the destination', async () => {
    render(<SystemStatusCard />);
    await waitFor(() => expect(attempted.length).toBeGreaterThan(0));

    // `getBackendUrl()` is SAME_ORIGIN ('') in the browser with no override, so
    // the concatenation yields a relative path -- which next.config.mjs's
    // `{ source: '/health', destination: `${backendUrl}/health` }` rewrite
    // routes to whichever backend the dev server was actually pointed at.
    expect(attempted).toContain('/health');
  });

  it('emits nothing absolute at all', async () => {
    render(<SystemStatusCard />);
    await waitFor(() => expect(attempted.length).toBeGreaterThan(0));

    // A relative URL cannot be wrong about someone else's ports. An absolute
    // one is a claim, and this component is in no position to make it.
    for (const url of attempted) {
      expect(url.startsWith('/')).toBe(true);
      expect(() => new URL(url)).toThrow();
    }
  });
});
