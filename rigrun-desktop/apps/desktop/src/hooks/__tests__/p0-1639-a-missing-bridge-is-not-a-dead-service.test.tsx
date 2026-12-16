// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1639 — the sign-in form blamed the server for a missing runtime.
 *
 * MEASURED: the correct `local-owner` credential, taken from the server's own
 * `local-credential.json`, typed into the sign-in form in a browser. Result:
 * "Authentication service unavailable", and ZERO network requests to any auth
 * endpoint. The service it accused had never been asked.
 *
 * `login` returns that whenever `getAuthIPC()` is null, which it always is
 * outside the Electron shell. So the sentence was a claim about a DEPENDENCY
 * where the fact is a claim about the RUNTIME, and the difference is where the
 * reader goes next: one sends them to check a server that is fine.
 *
 * The product already says this correctly one screen away — the onboarding
 * Engine step prints "Installing and starting Ollama is something only the
 * desktop app can do, so this step does not apply here."
 *
 * Distinct from P0-1629, the field type INSIDE Electron, which is fixed.
 *
 * WHAT IS ASSERTED, and why both halves are needed:
 *   1. the message names the RUNTIME, not the service — the row itself;
 *   2. nothing is put on the wire — because a message that merely SOUNDED
 *      better while still silently skipping the request would satisfy a text
 *      assertion and leave the defect. The silence is the evidence that the
 *      diagnosis is right.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const fetchSpy = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  // P0-228 must-spread. Hand-listing the exports of `@/lib/api` makes this file
  // a second, stale declaration of that module's surface -- P3-318 added
  // `setRollingAliasHealth`, no double carried it, and the call threw inside an
  // unawaited promise under a GREEN summary.
  const actual = await importOriginal<typeof import('@/lib/api')>();
  // `apiFetch` and `apiFetchRaw` are the cost of that rule: they are the only
  // two functions in lib/api.ts that call fetch(), so inheriting them points a
  // jsdom test at whatever backend happens to be running on this machine.
  const refuse = (...args: unknown[]) => {
    fetchSpy(...args);
    return Promise.reject(new Error('no backend in this test'));
  };
  return {
    ...actual,
    apiFetch: refuse,
    apiFetchRaw: refuse,
    getBackendUrl: () => 'http://127.0.0.1:8787',
  };
});

describe('P0-1639 — sign-in outside Electron names the runtime, not the service', () => {
  beforeEach(() => {
    fetchSpy.mockClear();
    // A browser: no preload bridge. This is the ONLY condition the branch
    // under test reads, and it is the condition every non-Electron page is in.
    delete (window as unknown as { rigrun?: unknown }).rigrun;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not say the authentication service is unavailable', async () => {
    const { useAuth } = await import('../useAuth');
    const { result } = renderHook(() => useAuth());

    await act(async () => {
      await result.current.login('local-owner', 'a-correct-password');
    });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    const message = String(result.current.error);

    // The exact sentence that shipped. Named, so a revert is recognisable.
    expect(message).not.toMatch(/Authentication service unavailable/i);
    // "unavailable" is the word that makes it a claim about a dependency.
    expect(message).not.toMatch(/\bunavailable\b/i);
    // It must instead name the runtime the user is actually in.
    expect(message).toMatch(/desktop app|browser/i);
  });

  it('puts nothing on the wire, which is why the diagnosis is right', async () => {
    const { useAuth } = await import('../useAuth');
    const { result } = renderHook(() => useAuth());

    await act(async () => {
      await result.current.login('local-owner', 'a-correct-password');
    });

    expect(
      fetchSpy,
      'a browser sign-in reached an auth endpoint — the premise of this row has changed',
    ).not.toHaveBeenCalled();
  });
});
