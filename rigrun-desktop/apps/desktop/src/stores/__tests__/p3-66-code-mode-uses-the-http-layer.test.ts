// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-66 — codeModeStore bypassed the app's HTTP layer
//
// This file deliberately does NOT mock `@/lib/api`. codeModeStore.test.ts
// does, and that is exactly why the defect survived: with apiFetch stubbed
// out, a store calling raw `fetch` and a store calling apiFetch look
// identical from the test's side. The only way to prove which one is running
// is to let the real HTTP layer run and read the request it produced.
//
// Two properties are asserted, both of which the pre-fix store fails:
//
//   1. The outgoing request carries an Authorization header. Raw `fetch` sent
//      `{'Content-Type': 'application/json'}` and nothing else, so every code
//      mode call reached the backend unauthenticated.
//
//   2. The base URL is read at call time, not at module load. The old store
//      captured `API_BASE`, a module-load constant, so a backend changed in
//      the Settings panel was never honoured -- the exact frozen-at-import
//      bug `lib/api.ts` documents as fixed for everything else.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setTokenAccessor, invalidateBearerTokenCache, refreshBackendUrlCache } from '@/lib/api';
import { useCodeModeStore } from '@/stores/codeModeStore';

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
}

const captured: CapturedRequest[] = [];

function statusBody(state: string) {
  return {
    state,
    active: state !== 'Off',
    summary: `State is ${state}`,
  };
}

function respondWith(state: string) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    captured.push({
      url: String(url),
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
    });
    return new Response(JSON.stringify(statusBody(state)), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

describe('P3-66: code mode talks to the backend through the app HTTP layer', () => {
  beforeEach(() => {
    captured.length = 0;
    useCodeModeStore.getState().reset();
    invalidateBearerTokenCache();
    setTokenAccessor(() => 'test-jwt-token');
    localStorage.setItem('rigrun_backend_url', 'http://127.0.0.1:8787');
  });

  afterEach(() => {
    setTokenAccessor(() => null);
    invalidateBearerTokenCache();
    localStorage.removeItem('rigrun_backend_url');
    vi.unstubAllGlobals();
  });

  it('sends an Authorization header on the status request', async () => {
    vi.stubGlobal('fetch', respondWith('Idle'));

    await useCodeModeStore.getState().fetchStatus();

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toContain('/code/mode');
    // Pre-fix this header was absent: raw fetch sent Content-Type only.
    expect(captured[0].headers['Authorization']).toBe('Bearer test-jwt-token');
  });

  it('sends an Authorization header on a command', async () => {
    vi.stubGlobal('fetch', respondWith('Planning'));

    await useCodeModeStore.getState().submitTask('add a test');

    expect(captured).toHaveLength(1);
    expect(captured[0].headers['Authorization']).toBe('Bearer test-jwt-token');
  });

  it('reads the backend address at call time, so a changed backend is honoured', async () => {
    // Exactly what Settings -> Backend does when the user changes the address.
    localStorage.setItem('rigrun_backend_url', 'http://192.0.2.10:9999');
    await refreshBackendUrlCache();
    vi.stubGlobal('fetch', respondWith('Idle'));

    await useCodeModeStore.getState().fetchStatus();

    // Pre-fix this was the module-load API_BASE, frozen at import: the store
    // kept talking to the old address for the life of the process.
    expect(captured[0].url).toContain('192.0.2.10:9999');

    // And it goes back when the setting does — the read is live in both
    // directions, not a one-time re-capture.
    localStorage.setItem('rigrun_backend_url', 'http://127.0.0.1:8787');
    await refreshBackendUrlCache();
    await useCodeModeStore.getState().fetchStatus();
    expect(captured[1].url).toContain('127.0.0.1:8787');
  });
});

// ---------------------------------------------------------------------------
// FINISH.md P3-66 — the backend's own "Unknown" was drawn as "Off"
//
// plan.CodeModeState.String() returns the literal "Unknown" from its default
// arm. The store passed that through untouched and the panel's STATE_COLORS
// lookup missed, falling through `?? STATE_COLORS.Off` to the tile labelled
// "Off". The server said "I cannot tell you what state this is" and the UI
// answered "code mode is not running".
// ---------------------------------------------------------------------------

describe('P3-66: an unrecognised code mode state is unknown, not Off', () => {
  beforeEach(() => {
    captured.length = 0;
    useCodeModeStore.getState().reset();
    invalidateBearerTokenCache();
    setTokenAccessor(() => 'test-jwt-token');
    localStorage.setItem('rigrun_backend_url', 'http://127.0.0.1:8787');
  });

  afterEach(() => {
    setTokenAccessor(() => null);
    invalidateBearerTokenCache();
    localStorage.removeItem('rigrun_backend_url');
    vi.unstubAllGlobals();
  });

  it("keeps the backend's literal Unknown as Unknown", async () => {
    vi.stubGlobal('fetch', respondWith('Unknown'));

    await useCodeModeStore.getState().fetchStatus();

    expect(useCodeModeStore.getState().state).toBe('Unknown');
    expect(useCodeModeStore.getState().state).not.toBe('Off');
  });

  it('narrows a state it has never been taught to Unknown rather than Off', async () => {
    vi.stubGlobal('fetch', respondWith('Rebasing'));

    await useCodeModeStore.getState().fetchStatus();

    expect(useCodeModeStore.getState().state).toBe('Unknown');
  });

  it('still reports the six real states verbatim', async () => {
    for (const state of ['Off', 'Idle', 'Planning', 'Review', 'Executing', 'Paused']) {
      useCodeModeStore.getState().reset();
      vi.stubGlobal('fetch', respondWith(state));
      await useCodeModeStore.getState().fetchStatus();
      expect(useCodeModeStore.getState().state).toBe(state);
    }
  });
});
