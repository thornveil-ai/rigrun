// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-365 -- "Test connection" could never succeed, and it blamed the
// user's network for the app's own policy.
//
// WHAT HAPPENED
// -------------
// The renderer's `connect-src` carries the SAVED backend origin. Onboarding's
// Test connection called `apiFetch('/health', { baseUrl: <what you just typed> })`
// from the RENDERER, so Chromium refused the request before it left the
// process -- and a CSP refusal surfaces as the same `TypeError` a dead host
// does. The screen then said *"Nothing answered at ..."* about a server that
// answered `curl` with 200 in the same second.
//
// Testing an address nobody has saved yet is the ENTIRE POINT of the button,
// and the policy forbids exactly that. So the fix cannot be "be smarter about
// the error": there is no error to be smart about, because no request was
// made.
//
// THE FIX, AND WHY NOT THE OTHER ONE
// ----------------------------------
// Widening `connect-src` to arbitrary typed origins would dissolve the control
// that stops a compromised renderer talking to any host it likes. The main
// process has no renderer CSP, and `backend:testConnection` already existed
// there -- settings-backend-tab.tsx has routed through it the whole time while
// this screen, the one a stranger meets FIRST, did not.
//
// THE ASSERTION
// -------------
// With the Electron bridge present, clicking Test connection must reach the
// IPC handler and must NOT call `fetch` at all. Reverting the fix -- restoring
// the bare `apiFetch` -- fails the second case, which is the one that pins the
// defect rather than the feature.
//
// SAFETY: `fetch` is replaced with a recorder that rejects, so a regression
// that starts probing an address fails this file rather than reaching a
// network.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

const WELCOME_CONTINUE = /Get started|I acknowledge/i;
const TYPED = 'https://rigrun.example.org:4443';

let attempted: string[] = [];
let testConnectionCalls: Array<{ url: string; token?: string }> = [];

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
 * The Electron bridge, with only what this screen touches.
 *
 * `isElectronAvailable()` is what the component branches on, and it tests for
 * `window.rigrun`. Installing a partial bridge is deliberate: the component
 * must check for the METHOD as well as the bridge, because a packaged build
 * older than `backend:testConnection` is a real shape and must fall through
 * rather than throw.
 */
function installBridge(opts: { withTestConnection: boolean; result?: { ok: boolean; message: string } }) {
  testConnectionCalls = [];
  const backend: Record<string, unknown> = {};
  if (opts.withTestConnection) {
    backend.testConnection = vi.fn(async (url: string, token?: string) => {
      testConnectionCalls.push({ url, token });
      return opts.result ?? { ok: true, message: 'Connected (backend v0.1.0)' };
    });
  }
  (window as unknown as Record<string, unknown>).rigrun = { backend };
}

async function modeRadio(value: 'local' | 'remote' | 'shared'): Promise<HTMLInputElement> {
  const sel = `input[name="backend-mode"][value="${value}"]`;
  await waitFor(() => expect(document.querySelector(sel)).not.toBeNull());
  return document.querySelector(sel) as HTMLInputElement;
}

/** Get to the remote-server form with an address typed in. */
async function typeARemoteAddress() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
  fireEvent.click(await modeRadio('remote'));
  await waitFor(() => expect(document.getElementById('onboarding-remote-url')).not.toBeNull());
  const url = document.getElementById('onboarding-remote-url') as HTMLInputElement;
  fireEvent.change(url, { target: { value: TYPED } });
}

describe('P0-365: the reachability probe runs where no renderer CSP applies', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
    installOfflineFetch();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).rigrun;
    localStorage.clear();
  });

  it('asks the main process about the address that was TYPED, not the one that was saved', async () => {
    installBridge({ withTestConnection: true });
    await typeARemoteAddress();

    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }));

    await waitFor(() => expect(testConnectionCalls).toHaveLength(1));
    // The typed address, trailing slashes stripped. Nothing here consults the
    // saved preference, which is the value `connect-src` was built from.
    expect(testConnectionCalls[0].url).toBe(TYPED);
  });

  it('makes NO renderer fetch, which is the thing the policy refused', async () => {
    installBridge({ withTestConnection: true });
    await typeARemoteAddress();

    const before = attempted.length;
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }));

    // Waits on the SCREEN reaching a settled state, deliberately -- not on the
    // IPC spy. Waiting on the spy would make this case fail for the same reason
    // as the one above when the fix is reverted, and then it would not be
    // pinning anything of its own.
    // Generous, because the REVERTED path is the slow one: apiFetch carries an
    // 8 s budget, and a timeout here would fail this case for the wrong reason
    // and hide the evidence the next line exists to print.
    await waitFor(() => expect(screen.queryByText(/Testing\.\.\./i)).toBeNull(), {
      timeout: 15_000,
    });

    // THE ASSERTION THAT PINS THE DEFECT. Before the fix this screen issued a
    // renderer fetch to `${typed}/health`, which Chromium refused under
    // connect-src and the app then reported as "Nothing answered at ...".
    expect(attempted.slice(before).filter((u) => u.includes('rigrun.example.org'))).toEqual([]);
  });

  it('reports the handler’s own words when the server refuses', async () => {
    installBridge({
      withTestConnection: true,
      result: { ok: false, message: 'Authentication failed — check bearer token' },
    });
    await typeARemoteAddress();

    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }));

    // A 401 is a statement about the TOKEN, and the user must see that rather
    // than a sentence about the network. The main process already tells them
    // apart; the renderer must not re-flatten it.
    await waitFor(() =>
      expect(screen.getByText(/Authentication failed/i)).toBeTruthy(),
    );
  });

  it('falls through to the browser path when the bridge has no testConnection', async () => {
    // A packaged build older than the handler, and `next dev` in a browser.
    // Both must still probe rather than throw on an absent method.
    installBridge({ withTestConnection: false });
    await typeARemoteAddress();

    const before = attempted.length;
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }));

    await waitFor(() =>
      expect(attempted.slice(before).some((u) => u.includes('rigrun.example.org'))).toBe(true),
    );
  });
});
