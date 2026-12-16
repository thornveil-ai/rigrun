// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-106 / P3-144 / P0-74 — the wizard must not configure a backend
// on the user's behalf.
//
// WHAT HAPPENED
// -------------
// ConfigureStep initialised its backend-URL field to `http://localhost:8787`
// and handleSave wrote it to the preference store UNCONDITIONALLY, in every
// mode — including "Run everything on this computer", where the field is
// collapsed behind Advanced Settings and most users never open it. Finishing
// onboarding therefore left `rigrun_backend_url` in localStorage, which
// apps/desktop/src/lib/api.ts reads as "an address a person chose" and turns
// into ABSOLUTE URLs that bypass the dev proxy entirely.
//
// Two audit agents hit it independently on real machines. One, running a dev
// server pointed at a different port, had its own interceptor catch 46 requests
// aimed at :8787 — including `GET /api/v1/conversations?limit=50`. The other
// rendered the developer's real project list before pinning the key. The stored
// value looked like configuration and was not; nobody had typed a backend URL.
//
// THE ASSERTION
// -------------
// Complete the wizard down the DEFAULT local path and `rigrun_backend_url` must
// be ABSENT — not empty-string, absent, because every consumer tests presence.
// Reverting either half of the fix (the '' initial value, or the conditional
// write) fails the first test below.
//
// SAFETY
// ------
// :8787 on this workstation may be a live backend belonging to the developer.
// jsdom issues no requests on its own, and `fetch` is replaced below with a
// recorder that REJECTS any absolute URL before returning, so a regression that
// starts probing a port fails this file rather than reaching the network.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

// FINISH.md P0-73 / P3-40 changed what these controls SAY, not what they do,
// so the selectors are named once here rather than spelled out at each call
// site. Both renamings are the fix under test elsewhere:
//
//   - P0-73: screen one no longer opens with a U.S. Government consent banner
//     and a button reading `I ACKNOWLEDGE`. On the general-release build there
//     is no banner and the control reads "Get started"; a build that declares
//     NEXT_PUBLIC_RIGRUN_CONSENT_BANNER=dod still shows the banner and "I
//     acknowledge", which is why this matches either.
//   - P3-40: the option that stores `remote` was LABELLED "Connect to a shared
//     server" while the one storing `shared` was labelled "Connect to a server
//     on this network", so Settings showed Remote to someone who chose shared.
//     The three modes are Local / Remote / Shared now, matching
//     settings-backend-tab.tsx.
const WELCOME_CONTINUE = /Get started|I acknowledge/i;

/**
 * The deployment-mode radio that STORES `value`.
 *
 * Selected by name+value rather than by label, and that is the point of
 * P3-40: the option labelled "Connect to a shared server" stored `remote`, so
 * a test that found it by its words would have passed both before and after
 * the mis-mapping was corrected. It also keeps these cases independent of the
 * copy, which now comes from the onboarding.json locale files.
 */
async function modeRadio(value: 'local' | 'remote' | 'shared'): Promise<HTMLInputElement> {
  const sel = `input[name="backend-mode"][value="${value}"]`;
  await waitFor(() => expect(document.querySelector(sel)).not.toBeNull());
  return document.querySelector(sel) as HTMLInputElement;
}


const KEY = 'rigrun_backend_url';

/** Every URL any code under test tried to fetch during a case. */
let attempted: string[] = [];

/**
 * A fetch that never reaches the network.
 *
 * It records, then rejects. Rejecting rather than resolving a stub response is
 * deliberate: the components here treat a failed probe as "backend not up yet",
 * which is a state they must survive, and it means no test can accidentally
 * depend on a fabricated backend answer.
 */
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

/** The remote/shared Server URL input, once ConfigureStep has rendered it. */
async function remoteUrlField(): Promise<HTMLInputElement> {
  await waitFor(() => expect(document.getElementById('onboarding-remote-url')).not.toBeNull());
  return document.getElementById('onboarding-remote-url') as HTMLInputElement;
}

/** Walk the wizard's first two steps with the defaults untouched. */
async function completeDefaultLocalPath() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));

  const cont = await screen.findByRole('button', { name: /Continue/i });
  expect(cont).toBeEnabled();
  fireEvent.click(cont);

  // handleSave is async; the mode write is the last thing that always happens.
  await waitFor(() => expect(localStorage.getItem('rigrun_backend_mode')).toBe('local'));
}

describe('onboarding does not configure a backend nobody asked for (P0-106 / P3-144)', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
    installOfflineFetch();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('stores NO backend URL when the user takes the default "run everything on this computer" path', async () => {
    await completeDefaultLocalPath();

    // The whole finding, in one line. Before the fix this held
    // 'http://localhost:8787'.
    expect(localStorage.getItem(KEY)).toBeNull();

    // And absent, not blank: api.ts's readBrowserBackendOverride and the
    // Electron preference read both branch on presence.
    expect(Object.keys(localStorage)).not.toContain(KEY);
  });

  it('reaches no address at all on that path', async () => {
    await completeDefaultLocalPath();

    // Nothing absolute, and emphatically nothing on the default backend port.
    expect(attempted.filter((u) => u.includes('8787'))).toEqual([]);
    expect(attempted.filter((u) => /^[a-z]+:\/\//i.test(u))).toEqual([]);
  });

  it('still stores a URL a person actually typed', async () => {
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));

    // "Connect to a shared server" is the mode where the field is on screen and
    // filling it in is the point.
    fireEvent.click(await modeRadio('remote'));

    // By id, not by label text: the radio's own description reads "…given a
    // server URL and API key by an administrator", so /Server URL/ is ambiguous.
    const url = await remoteUrlField();
    fireEvent.change(url, { target: { value: 'https://rigrun.example.org:4443' } });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));

    await waitFor(() => expect(localStorage.getItem(KEY)).toBe('https://rigrun.example.org:4443'));
  });

  it('refuses to continue in remote mode until an address is supplied', async () => {
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await modeRadio('remote'));

    // The field starts EMPTY — it used to be pre-filled with localhost:8787, so
    // a user configuring a REMOTE server was handed a field pointing at their
    // own machine, and 'Test connection' would say Connected (P0-74).
    expect(await remoteUrlField()).toHaveValue('');
    expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled();
  });

  it('CLEARS a previously stored URL when the user switches to the local path', async () => {
    // A profile that legitimately configured a remote server, then changed its
    // mind. Leaving the old address behind keeps steering the app at it.
    localStorage.setItem(KEY, 'https://rigrun.example.org:4443');
    localStorage.setItem('rigrun_backend_mode', 'remote');

    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));

    const url = await remoteUrlField();
    await waitFor(() => expect(url).toHaveValue('https://rigrun.example.org:4443'));

    // Choosing the local path is the whole gesture. The user does not have to
    // find the Advanced panel and blank the field by hand — and could not, since
    // the Server URL input unmounts with the remote section.
    fireEvent.click(await modeRadio('local'));
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));

    await waitFor(() => expect(localStorage.getItem('rigrun_backend_mode')).toBe('local'));
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});

describe('onboarding ships no reachable address as example copy (P0-74)', () => {
  beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as Record<string, unknown>).rigrun;
    installOfflineFetch();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('offers only RFC-reserved documentation addresses in placeholders', async () => {
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await modeRadio('remote'));

    const placeholders = Array.from(document.querySelectorAll('input'))
      .map((el) => el.getAttribute('placeholder') ?? '')
      .filter(Boolean);

    // The remote placeholder was a live host on the developer's own Tailnet —
    // 100.64.0.0/10, the CGNAT range Tailscale assigns from. Nothing in that
    // range, and no RFC 1918 private address either, belongs in shipped copy.
    for (const p of placeholders) {
      expect(p, `placeholder names a Tailscale CGNAT address: ${p}`).not.toMatch(
        /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
      );
      expect(p, `placeholder names an RFC 1918 private address: ${p}`).not.toMatch(
        /\b(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}(\.\d{1,3})?\b/,
      );
    }

    // And the one that remains is the documentation range, so it is obviously
    // an example.
    expect(placeholders.join(' ')).toMatch(/192\.0\.2\.|example\.(com|org|net)/);
  });
});
