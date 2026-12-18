// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-1623 — THE HEDGE WAS STALE BY ONE LINE.
 *
 * The 2026-09-15 judgement audit photographed the Image Gen panel saying, in
 * one box, two things that cannot both be the state of the world:
 *
 *     RigRun could not ask this backend whether it can generate images, so
 *     the answer below is UNKNOWN RATHER THAN NO.
 *     > Image generation is not set up on this machine, so RigRun did not
 *     > start it. The request reached the right address; there is nothing
 *     > behind it here.
 *
 * Both sentences are written correctly. The store was in the wrong state, and
 * the line that put it there is:
 *
 *     const absent = apiErrorStatus(err) === 404;
 *
 * That line was true when the server's whole answer for an unconfigured
 * capability was Go's default-mux `404 page not found`. P0-442 replaced that
 * with `httputil.ProblemCapabilityUnavailable` — a typed RFC 7807 document
 * answered as **501**, whose constructor comment argues the status at length
 * ("404 says the URL is wrong. It is not"). The upgrade moved the determinate
 * refusal OUT of the branch that recognised it, so the better answer was
 * classified `unknown` and the worse one was not.
 *
 * WHAT THIS TEST DRIVES. The real `apiFetch` and the real envelope parser, over
 * a stubbed `fetch` — not a hand-built `Error` with a `problemType` property
 * glued on. The defect lives in the seam between the parser and the store, so a
 * fixture that skips the parser cannot see it. Same argument as
 * `p0-462-the-server-explanation-survives-transport.test.ts`.
 *
 * WHY THE URN IS READ FROM THE GO SOURCE. There is no generated client type
 * carrying it, so this is a cross-module text contract with no other gate. If
 * `CapabilityUnavailableType` moves, this fails rather than silently protecting
 * nothing — the P3-361 shape, as `p3-1281` and `IMAGEGEN_FILE_PURPOSE` both do.
 *
 * NOTE ON WHAT IS **NOT** CHANGED: neither sentence is rewritten.
 * `PROVIDERS_UNREACHABLE` still says "unknown rather than no" verbatim, because
 * it is correct for the case it is now the only case of — and the last test
 * below holds that, so a later lane cannot "fix" the contradiction by deleting
 * the distinction P3-16 spent a wave establishing for voice.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// `@/lib/api` IS NOT MOCKED AT ALL, and that is the point: `apiFetch`, the
// envelope parser and `apiErrorProblemType` are what is under test, and the
// defect lives in the seam between them and the store. The network is closed at
// the only place it can actually open — `globalThis.fetch` — which is also what
// P0-228's mock policy asks for (it requires `apiFetch`/`apiFetchRaw` to be
// overridden by anyone who spreads the module, precisely because they are the
// two functions that call `fetch`; a test that wants them real must stub
// `fetch` instead). Same shape as
// `p3-1281-a-designed-refusal-is-not-toasted.test.ts`.
//
// `getBackendUrlAsync` is left real too: under jsdom with no `window.rigrun` it
// returns SAME_ORIGIN without touching anything.

vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return { ...actual, resetAllStores: vi.fn() };
});

vi.mock('@/lib/secure-storage', () => ({
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
}));

import { useImagegenStore } from '../imagegenStore';
import { CAPABILITY_NOT_CONFIGURED } from '@/lib/api';

// src/stores/__tests__ -> src/stores -> src -> desktop -> apps -> rigrun-desktop -> rigrun
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..', '..');

/** The URN, read from the server that writes it. */
function capabilityUrnFromGo(): string {
  const src = readFileSync(
    join(REPO_ROOT, 'go-server', 'internal', 'httputil', 'problems_capability.go'),
    'utf8',
  );
  const m = /CapabilityUnavailableType\s*=\s*"([^"]+)"/.exec(src);
  if (!m) throw new Error('P0-1623: CapabilityUnavailableType not found in problems_capability.go');
  return m[1];
}

/** The exact document `httputil.ProblemCapabilityUnavailable` writes, as 501. */
function capabilityRefusal(): Response {
  return new Response(
    JSON.stringify({
      type: capabilityUrnFromGo(),
      title: 'Image generation Is Not Set Up',
      status: 501,
      detail:
        'Image generation is not set up on this machine, so RigRun did not start it. ' +
        'The request reached the right address; there is nothing behind it here. ' +
        'Chat, documents and code all work normally.',
      instance: '/v1/imagegen/providers',
    }),
    { status: 501, headers: { 'content-type': 'application/problem+json' } },
  );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useImagegenStore.getState().reset();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('P0-1623 — a typed capability refusal is a determinate NO, not an unknown', () => {
  it('the URN the client matches on is the one the Go server writes', () => {
    expect(CAPABILITY_NOT_CONFIGURED).toBe(capabilityUrnFromGo());
  });

  it('501 + urn:...:capability:not_configured classifies as ABSENT', async () => {
    fetchMock.mockResolvedValue(capabilityRefusal());

    await useImagegenStore.getState().fetchProviders();

    const s = useImagegenStore.getState();
    expect(
      s.providersState,
      'the server said determinately that it does no image generation, and the ' +
        'store recorded "we could not find out"',
    ).toBe('absent');
  });

  it('and so the hedge is never printed above a sentence that says no', async () => {
    fetchMock.mockResolvedValue(capabilityRefusal());

    await useImagegenStore.getState().fetchProviders();

    const s = useImagegenStore.getState();
    // This is the on-screen assertion: `providersError` is what the panel
    // renders as the first sentence of the box, and `providersErrorDetail` is
    // the quoted block directly beneath it. The audit photographed the first
    // containing "unknown rather than no" while the second said "is not set up
    // on this machine".
    expect(s.providersError).toBeNull();
    expect(s.providersErrorDetail).toBeNull();
    expect(s.providers).toEqual([]);
  });

  it('a REAL unknown is still an unknown, in the same words as before', async () => {
    // 503 with no URN: the backend exists, something went wrong, nobody knows
    // whether it does image generation. The distinction P3-16 established.
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'upstream exploded' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await useImagegenStore.getState().fetchProviders();

    const s = useImagegenStore.getState();
    expect(s.providersState).toBe('unknown');
    expect(s.providersError).toMatch(/unknown rather than no/i);
  });

  it('a bare 404 is still ABSENT, so the older server is not regressed', async () => {
    fetchMock.mockResolvedValue(
      new Response('404 page not found', {
        status: 404,
        headers: { 'content-type': 'text/plain' },
      }),
    );

    await useImagegenStore.getState().fetchProviders();

    expect(useImagegenStore.getState().providersState).toBe('absent');
    expect(useImagegenStore.getState().providersError).toBeNull();
  });
});
