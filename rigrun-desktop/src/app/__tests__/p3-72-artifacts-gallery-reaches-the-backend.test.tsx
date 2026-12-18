// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-72 (1) — the /artifacts gallery could not reach the backend
//
// This page was the only call in the tree passing a hardcoded literal as
// `baseUrl`:
//
//     apiFetch<ArtifactsResponse>('/v1/artifacts', { method: 'GET', baseUrl: '/api' })
//
// Every other override in the app resolves through getBackendUrl() or
// getFileApiBase(); every plain call resolves through getApiBaseLive().
// `'/api'` made the request the RELATIVE string "/api/v1/artifacts", which
// under Electron's `app://` protocol resolves against the packaged shell in
// out/ -- where no such route exists. The gallery rendered "Couldn't load
// artifacts" in every packaged build, and worked in dev only because the Next
// dev server's rewrites happened to catch it.
//
// The assertion is on the RESOLVED destination, not on the absence of a
// string: what matters is that the request goes somewhere a backend answers.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';

const calls: { path: string; baseUrl?: string }[] = [];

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
    apiFetch: vi.fn(async (path: string, opts?: { baseUrl?: string }) => {
      calls.push({ path, baseUrl: opts?.baseUrl });
      return { artifacts: [] };
    }),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    API_BASE: 'http://localhost:8787/api/v1',
    getApiBaseLive: () => 'http://localhost:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

import ArtifactsPage from '../artifacts/page';

beforeEach(() => {
  calls.length = 0;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('P3-72: the artifacts gallery asks the configured backend', () => {
  it('issues exactly one artifacts request', async () => {
    render(<ArtifactsPage />);
    await waitFor(() => expect(calls).toHaveLength(1));
  });

  it('does not pin the request to a hardcoded relative base', async () => {
    render(<ArtifactsPage />);
    await waitFor(() => expect(calls).toHaveLength(1));

    // The exact pre-fix value. A relative base is not a backend address: under
    // app:// it resolves inside the packaged bundle.
    expect(calls[0].baseUrl).not.toBe('/api');
  });

  it('resolves to a URL a backend actually serves', async () => {
    render(<ArtifactsPage />);
    await waitFor(() => expect(calls).toHaveLength(1));

    const { path, baseUrl } = calls[0];
    // Either no override (so apiFetch resolves the live base) or an absolute
    // one. Both are real destinations; '/api' was neither.
    if (baseUrl !== undefined) {
      expect(baseUrl).toMatch(/^https?:\/\//);
    }

    const resolved = `${baseUrl ?? 'http://localhost:8787/api/v1'}${path}`;
    expect(resolved).toMatch(/^https?:\/\//);
    // The Go server registers this handler under BOTH /v1/ and /api/v1/
    // (server.go routeHandler), so either spelling is a live route.
    expect(resolved).toMatch(/\/(api\/)?v1\/artifacts$/);
  });
});
