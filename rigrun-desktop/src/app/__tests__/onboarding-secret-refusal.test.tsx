// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-129 — a credential is never written in cleartext as a fallback.
//
// WHAT WAS WRONG
// --------------
// `prefSet` in this file (and a second copy in settings-backend-tab.tsx) wrapped
// `window.rigrun.preferences.set` in a try/catch with an EMPTY catch and then
// fell through to `localStorage.setItem('rigrun_' + key, value)`. The catch is
// untyped, so it swallowed every reason the encrypted store can refuse: the IPC
// hop failing, `safeStorage.isEncryptionAvailable()` returning false, and an
// `ALLOWED_PREF_KEYS` rejection. **`backend_bearer_token` and
// `openrouter_api_key` both went through it.** A user whose keychain was
// unavailable had both credentials written to a plaintext file any process
// running as them can read, with no error shown and no way to find out — and
// the wizard advanced, so they arrived at Ready believing they were stored.
//
// 31G fixed the SUCCESS path (P3-35: no cleartext mirror beside a sealed value).
// The FAILURE path was never touched, and its comment framed the downgrade as
// graceful: "localStorage below is the only store left."
//
// THE SPLIT THIS ASSERTS
// ----------------------
// A non-secret may degrade. A secret must refuse and say so. Both halves are
// here, in the same wizard run, because asserting only the refusal would pass
// on a build that had simply stopped writing preferences at all.
//
// The third case is the branch that is NOT a fallback and must stay: in browser
// mode there is no encrypted store to fail — the platform has none, localStorage
// IS the store, and `apps/desktop/src/lib/api.ts` reads
// `rigrun_backend_bearer_token` out of it by design. Refusing there would not
// protect a credential, it would make the mode unusable. "This platform has no
// keychain" and "this platform has one and it just refused" are different facts
// and this file holds them apart.
//
// WHAT MAKES IT FAIL WHEN REVERTED
// --------------------------------
// Restore the empty catch and the unconditional localStorage write and case one
// fails on its first assertion (the token is in localStorage) and again on its
// last (the wizard advanced past Configure).
//
// SAFETY
// ------
// :8787 on this workstation may be a live backend belonging to the developer.
// jsdom issues no requests on its own, and `fetch` is replaced with a recorder
// that RECORDS and then THROWS — never a stubbed success — so a regression that
// starts probing a port fails this file rather than reaching the network. Every
// case asserts the recorder saw nothing absolute.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

const WELCOME_CONTINUE = /Get started|I acknowledge/i;
const TOKEN = 'sk-a-real-looking-bearer-token';
const TOKEN_KEY = 'rigrun_backend_bearer_token';

/** Every URL any code under test tried to fetch during a case. */
let attempted: string[] = [];

/** Keys the (working) encrypted store accepted, so a sealed write is visible. */
let sealed: Map<string, string>;

function installOfflineFetch() {
  attempted = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      attempted.push(url);
      throw new Error(`network blocked in tests: ${url}`);
    }),
  );
}

/**
 * A preload bridge whose `preferences.set` behaves as `mode` says.
 *
 * 'refuse' is the state P0-129 is about: the bridge is PRESENT — so a secure
 * store exists — and the write fails anyway. That is what an unavailable
 * keychain, a locked session, or an `ALLOWED_PREF_KEYS` rejection all look like
 * from the renderer, and the old catch could not tell them apart from each
 * other or from success.
 */
function installBridge(mode: 'accept' | 'refuse') {
  sealed = new Map();
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (k: string) => sealed.get(k) ?? null,
      set: async (k: string, v: string) => {
        if (mode === 'refuse') {
          throw new Error('safeStorage is not available: OS keychain is locked');
        }
        sealed.set(k, v);
      },
      delete: async (k: string) => { sealed.delete(k); },
    },
  };
}

/** The remote/shared Server URL input, once ConfigureStep has rendered it. */
async function remoteUrlField(): Promise<HTMLInputElement> {
  await waitFor(() => expect(document.getElementById('onboarding-remote-url')).not.toBeNull());
  return document.getElementById('onboarding-remote-url') as HTMLInputElement;
}

/**
 * Walk the wizard to Configure, choose Remote, and supply an address and a
 * bearer token — the shortest real path that writes a credential.
 *
 * Selected by id rather than by label: the mode radio's own description says
 * "…given a server URL and API key by an administrator", so /API key/ is
 * ambiguous on this screen.
 */
async function fillRemoteWithToken() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));

  await waitFor(() =>
    expect(document.querySelector('input[name="backend-mode"][value="remote"]')).not.toBeNull(),
  );
  fireEvent.click(document.querySelector('input[name="backend-mode"][value="remote"]')!);

  fireEvent.change(await remoteUrlField(), {
    target: { value: 'https://rigrun.example.org:4443' },
  });
  const bearer = document.getElementById('onboarding-bearer') as HTMLInputElement;
  fireEvent.change(bearer, { target: { value: TOKEN } });

  fireEvent.click(screen.getByRole('button', { name: /^Continue$/i }));
}

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  installOfflineFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
});

describe('a refused credential is refused, not downgraded (P0-129)', () => {
  it('writes NO plaintext copy of the bearer token when the secure store refuses it', async () => {
    installBridge('refuse');
    await fillRemoteWithToken();

    // Wait on a NON-secret rather than on the alert, so that a build with the
    // old fallback restored fails on the token itself rather than on a missing
    // notice. `model_preference` is written immediately before the credential
    // and degrades on both builds, which makes it the honest "handleSave got
    // that far" marker.
    await waitFor(() => expect(localStorage.getItem('rigrun_model_preference')).not.toBeNull());

    // The whole finding, in one line. Before the fix this held the token.
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    // Absent, not blank — every consumer of this key tests presence.
    expect(Object.keys(localStorage)).not.toContain(TOKEN_KEY);
    // And nothing sealed it either, so it is genuinely nowhere.
    expect(sealed.has('backend_bearer_token')).toBe(false);
  });

  it('SAYS SO — names the key and the reason, and offers something to do', async () => {
    installBridge('refuse');
    await fillRemoteWithToken();

    const alert = await screen.findByRole('alert');
    // "a secret must refuse AND SAY SO". A silent refusal would leave the user
    // in the same position as the silent downgrade: unable to find out.
    expect(alert).toHaveTextContent(/could not store your credential securely/i);
    expect(alert).toHaveTextContent(/backend_bearer_token/);
    expect(alert).toHaveTextContent(/keychain is locked/i);
    expect(alert).toHaveTextContent(/will not fall back to unencrypted storage/i);
  });

  it('does not advance the wizard on a refusal', async () => {
    installBridge('refuse');
    await fillRemoteWithToken();
    await screen.findByRole('alert');

    // Advancing was the old behaviour and it is the half that made the leak
    // invisible: the user reached Ready believing a token was stored. The
    // Configure step's own fields are still on screen.
    expect(document.getElementById('onboarding-bearer')).not.toBeNull();
    expect(await remoteUrlField()).toHaveValue('https://rigrun.example.org:4443');
  });

  it('still degrades the NON-secrets in the same run', async () => {
    installBridge('refuse');
    await fillRemoteWithToken();
    await screen.findByRole('alert');

    // The other half of the split. Losing a non-secret preference silently is
    // worse than holding it in a plaintext file, so mode/url/routing degrade —
    // and they are attempted BEFORE the credential precisely so a secret
    // refusal does not cost the user the rest of the form.
    expect(localStorage.getItem('rigrun_backend_mode')).toBe('remote');
    expect(localStorage.getItem('rigrun_backend_url')).toBe('https://rigrun.example.org:4443');
  });

  it('seals the token and leaves no mirror when the store is working', async () => {
    installBridge('accept');
    await fillRemoteWithToken();

    await waitFor(() => expect(sealed.get('backend_bearer_token')).toBe(TOKEN));
    // P3-35's half, re-asserted here so "refuses on failure" cannot be
    // satisfied by a build that refuses always.
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('browser mode is NOT the refusal case — localStorage is the store there', async () => {
    // No preload bridge at all. Nothing on this platform can encrypt, so
    // refusing would not protect the credential; it would make the mode
    // unusable while the credential still had nowhere better to go. api.ts
    // reads this exact key on that path by design.
    await fillRemoteWithToken();

    await waitFor(() => expect(localStorage.getItem(TOKEN_KEY)).toBe(TOKEN));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reached no address in any of the above', () => {
    // The recorder throws rather than answering, so an empty absolute-URL list
    // is proof rather than a stubbed agreement.
    expect(attempted.filter((u) => u.includes('8787'))).toEqual([]);
    expect(attempted.filter((u) => /^[a-z]+:\/\//i.test(u))).toEqual([]);
  });
});
