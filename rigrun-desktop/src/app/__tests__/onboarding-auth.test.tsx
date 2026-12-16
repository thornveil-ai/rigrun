// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-71 + P3-35 — the wizard against an AUTHENTICATED backend.
//
// WHAT HAPPENED (P0-71)
// ---------------------
// Every backend call the wizard makes was a bare `fetch` with no Authorization
// header, and none of the paths it uses is in the server's `publicPaths`. The
// desktop shipped its backend with `-no-auth`, so this never showed. The moment
// that flag is removed -- which is the point of P0-16 -- all four calls 401 at
// once, and the wizard's error handling turns each 401 into the wrong sentence:
//
//   * `/v1/models` was wrapped in `catch {}`. A 401 produced an empty model
//     list, which produced `hasChat === false`, which produced "Models are
//     installed, but the backend cannot serve any of them" or "No chat model
//     installed" -- telling a user with a perfectly good engine to go install a
//     model, the one action that cannot help a missing header.
//   * `/v1/config/cloud-key` DESTROYED the user's OpenRouter key on any non-2xx
//     (`res.ok === false` fell out of the block having written nothing) while
//     PRESERVING it on a total connection failure. The failure modes were
//     inverted: the more the backend told us, the more data was lost.
//
// WHAT HAPPENED (P3-35)
// ---------------------
// `prefSet` wrote the DPAPI/Keychain-encrypted store and then wrote the same
// value in cleartext to `localStorage['rigrun_<key>']` unconditionally -- on the
// success path, not as a fallback. Two of its keys are secrets.
//
// SAFETY
// ------
// A live backend of the developer's listens on :8787 on the machine this runs
// on. `fetch` is replaced with a recorder that never reaches the network. It
// answers exactly one URL -- `/health`, which is public, unauthenticated, and
// not what any assertion here is about -- because ReadyStep will not probe
// anything until health returns; every other URL is recorded and then either
// thrown or answered with a REFUSAL (401/500). No endpoint under test is ever
// given a fabricated success, so no assertion can rest on one. The last test in
// each block re-asserts that nothing absolute was attempted.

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

import { invalidateBearerTokenCache } from '@/lib/api';

interface Attempt {
  url: string;
  headers: Record<string, string>;
  method: string;
}

let attempts: Attempt[] = [];

/** How the recorder answers everything that is not `/health`. */
type Answer = { kind: 'throw' } | { kind: 'status'; status: number };

/**
 * Open the OpenRouter key panel.
 *
 * FINISH.md P0-1637. Every helper below used to get this field for free:
 * choosing Remote set `model-preference` to `auto`, and `auto` reveals the
 * panel. That default was the row's defect -- a stranger who picked "a RigRun
 * server on your LAN, no token needed" had cloud routing selected, in a row
 * the sticky footer covered -- so the panel is now opened only by a person who
 * asks for it, and these cases have to ask.
 *
 * Asserted rather than assumed: if the radio is missing, the helper fails here
 * instead of leaving a later `getElementById` to return null.
 */
async function chooseCloudRouting() {
  const auto = await waitFor(() => {
    const el = document.querySelector<HTMLInputElement>(
      'input[name="model-preference"][value="auto"]',
    );
    expect(el, 'the routing fieldset is gone').not.toBeNull();
    return el!;
  });
  fireEvent.click(auto);
  await waitFor(() => expect(document.getElementById('onboarding-cloud-key')).not.toBeNull());
}

function normaliseHeaders(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const h = init?.headers;
  if (!h) return out;
  if (h instanceof Headers) {
    h.forEach((v, k) => { out[k.toLowerCase()] = v; });
  } else if (Array.isArray(h)) {
    for (const [k, v] of h) out[String(k).toLowerCase()] = String(v);
  } else {
    for (const [k, v] of Object.entries(h)) out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

function installRecordingFetch(answer: Answer) {
  attempts = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      attempts.push({
        url,
        headers: normaliseHeaders(init),
        method: (init?.method ?? 'GET').toUpperCase(),
      });

      // The ONE fabricated answer, and it is deliberate: `/health` is in the
      // server's publicPaths, carries no auth, and is not what anything here
      // asserts. ReadyStep short-circuits before probing models unless it
      // returns ok, so without this the interesting code is unreachable.
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', version: 'test' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (answer.kind === 'status') {
        return new Response(JSON.stringify({ detail: 'refused by test' }), {
          status: answer.status,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`network blocked in tests: ${url}`);
    }),
  );
}

/** Requests to a given path, in order. */
function requestsTo(pathSuffix: string): Attempt[] {
  return attempts.filter((a) => a.url.endsWith(pathSuffix));
}

function resetWorld() {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  invalidateBearerTokenCache();
}

// ---------------------------------------------------------------------------
// P0-71 (1) — the wizard's calls carry a token
// ---------------------------------------------------------------------------

describe('the wizard authenticates its backend calls (P0-71)', () => {
  beforeEach(() => { resetWorld(); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetWorld(); });

  /** Configure a shared server with a bearer token and a cloud key, then save. */
  async function configureSharedServerWithKey() {
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await modeRadio('remote'));

    await waitFor(() =>
      expect(document.getElementById('onboarding-remote-url')).not.toBeNull(),
    );
    fireEvent.change(document.getElementById('onboarding-remote-url') as HTMLInputElement, {
      target: { value: 'https://rigrun.example.org:4443' },
    });

    const token = document.getElementById('onboarding-bearer') as HTMLInputElement | null;
    expect(token, 'the wizard offers a bearer-token field on the shared path').not.toBeNull();
    fireEvent.change(token!, { target: { value: 'shared-server-token' } });

    await chooseCloudRouting();
    const key = document.getElementById('onboarding-cloud-key') as HTMLInputElement | null;
    expect(key, 'the wizard offers an OpenRouter key field').not.toBeNull();
    fireEvent.change(key!, { target: { value: 'sk-or-v1-testkey' } });

    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
  }

  it('sends Authorization on POST /v1/config/cloud-key', async () => {
    installRecordingFetch({ kind: 'throw' });
    await configureSharedServerWithKey();

    await waitFor(() => expect(requestsTo('/v1/config/cloud-key')).toHaveLength(1));
    const call = requestsTo('/v1/config/cloud-key')[0];

    // THE finding. Before the fix this header was absent and the request 401'd.
    expect(call.method).toBe('POST');
    expect(call.headers['authorization']).toBe('Bearer shared-server-token');
  });

  it('sends Authorization on GET /v1/models and POST /v1/chat/completions', async () => {
    installRecordingFetch({ kind: 'throw' });
    localStorage.setItem('rigrun_backend_bearer_token', 'preshared-token');
    invalidateBearerTokenCache();

    // The local path is the one that probes models. Non-Electron, so the Ollama
    // step renders its "requires the desktop app" branch and hands us Continue.
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));

    await waitFor(() => expect(requestsTo('/v1/models')).toHaveLength(1));
    expect(requestsTo('/v1/models')[0].headers['authorization']).toBe('Bearer preshared-token');
  });

  it('reaches no absolute address it was not configured with', async () => {
    installRecordingFetch({ kind: 'throw' });
    await configureSharedServerWithKey();
    await waitFor(() => expect(attempts.length).toBeGreaterThan(0));

    // Nothing on the developer's live port, ever.
    expect(attempts.filter((a) => a.url.includes('8787'))).toEqual([]);
    for (const a of attempts) {
      if (/^[a-z]+:\/\//i.test(a.url)) {
        expect(a.url.startsWith('https://rigrun.example.org:4443'), a.url).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// P0-71 (2) — a refusal is reported as a refusal
// ---------------------------------------------------------------------------

describe('the wizard tells 401 apart from "no model installed" (P0-71)', () => {
  beforeEach(() => { resetWorld(); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetWorld(); });

  it('says the backend refused rather than that no model is installed', async () => {
    // Health answers; everything else 401s. That is exactly the shape of an
    // install whose backend lost `-no-auth`: /health is public, the rest is not.
    installRecordingFetch({ kind: 'status', status: 401 });

    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));

    // The old code printed one of these two. Both are instructions to do
    // something that cannot possibly help someone whose header is missing.
    await waitFor(() => expect(requestsTo('/v1/models')).toHaveLength(1));
    await waitFor(() =>
      expect(screen.queryByText(/not signed in/i), 'the refusal is named').not.toBeNull(),
    );
    expect(screen.queryByText(/No chat model installed/i)).toBeNull();
    expect(screen.queryByText(/backend cannot serve any of them/i)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P0-71 (3) — the OpenRouter key survives a refusal
// ---------------------------------------------------------------------------

describe('the wizard does not destroy the OpenRouter key on a non-2xx (P0-71)', () => {
  beforeEach(() => { resetWorld(); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetWorld(); });

  async function saveKeyAgainst(answer: Answer) {
    installRecordingFetch(answer);
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await modeRadio('remote'));
    await waitFor(() =>
      expect(document.getElementById('onboarding-remote-url')).not.toBeNull(),
    );
    fireEvent.change(document.getElementById('onboarding-remote-url') as HTMLInputElement, {
      target: { value: 'https://rigrun.example.org:4443' },
    });
    await chooseCloudRouting();
    fireEvent.change(document.getElementById('onboarding-cloud-key') as HTMLInputElement, {
      target: { value: 'sk-or-v1-testkey' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
  }

  // The exact inversion: a REFUSAL threw the key away, a total failure kept it.
  it('keeps the key when the backend refuses with 401', async () => {
    await saveKeyAgainst({ kind: 'status', status: 401 });
    await waitFor(() =>
      expect(localStorage.getItem('rigrun_openrouter_api_key')).toBe('sk-or-v1-testkey'),
    );
  });

  it('keeps the key when the backend answers 500', async () => {
    await saveKeyAgainst({ kind: 'status', status: 500 });
    await waitFor(() =>
      expect(localStorage.getItem('rigrun_openrouter_api_key')).toBe('sk-or-v1-testkey'),
    );
  });

  it('keeps the key when the backend cannot be reached at all', async () => {
    await saveKeyAgainst({ kind: 'throw' });
    await waitFor(() =>
      expect(localStorage.getItem('rigrun_openrouter_api_key')).toBe('sk-or-v1-testkey'),
    );
  });
});

// ---------------------------------------------------------------------------
// P3-35 — a secret that reached encrypted storage is not also written in clear
// ---------------------------------------------------------------------------

describe('secrets live in exactly one store (P3-35)', () => {
  /** Records what the encrypted store was asked to hold. */
  let encrypted: Record<string, string>;

  function installElectron(opts: { encryptionWorks: boolean }) {
    encrypted = {};
    (window as unknown as Record<string, unknown>).rigrun = {
      preferences: {
        get: async (k: string) => encrypted[k] ?? null,
        set: async (k: string, v: string) => {
          // Mirrors the real handler: it THROWS when safeStorage is
          // unavailable, and resolves only after the store took the value.
          if (!opts.encryptionWorks) throw new Error('Secure storage not available');
          encrypted[k] = v;
        },
        delete: async (k: string) => { delete encrypted[k]; },
      },
    };
  }

  beforeEach(() => { resetWorld(); installRecordingFetch({ kind: 'throw' }); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetWorld(); });

  async function runSharedPathWithSecrets() {
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await modeRadio('remote'));
    await waitFor(() =>
      expect(document.getElementById('onboarding-remote-url')).not.toBeNull(),
    );
    fireEvent.change(document.getElementById('onboarding-remote-url') as HTMLInputElement, {
      target: { value: 'https://rigrun.example.org:4443' },
    });
    fireEvent.change(document.getElementById('onboarding-bearer') as HTMLInputElement, {
      target: { value: 'shared-server-token' },
    });
    await chooseCloudRouting();
    fireEvent.change(document.getElementById('onboarding-cloud-key') as HTMLInputElement, {
      target: { value: 'sk-or-v1-testkey' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
  }

  it('writes no cleartext copy when the encrypted store took the secret', async () => {
    installElectron({ encryptionWorks: true });
    await runSharedPathWithSecrets();

    await waitFor(() => expect(encrypted['backend_bearer_token']).toBe('shared-server-token'));
    await waitFor(() => expect(encrypted['openrouter_api_key']).toBe('sk-or-v1-testkey'));

    // THE finding. Both of these held the secret in cleartext before the fix.
    expect(localStorage.getItem('rigrun_backend_bearer_token')).toBeNull();
    expect(localStorage.getItem('rigrun_openrouter_api_key')).toBeNull();
    // And nothing else the wizard wrote through prefSet is mirrored either.
    // The one `rigrun_*` key legitimately present mid-wizard is
    // `rigrun_onboarding_step` (commit bb8a4fc1, PARITY 1.12: remembers the
    // non-secret step name so quitting mid-setup resumes, and clears on
    // completion). Enumerate via Storage.length/key(i) so this assertion works
    // identically under jsdom's Storage (Node 20) and vitest.setup.ts's polyfill.
    const storedRigrunKeys = Array.from({ length: localStorage.length }, (_, i) =>
      localStorage.key(i),
    ).filter((k): k is string => k !== null && k.startsWith('rigrun_'));
    expect(storedRigrunKeys.filter((k) => k !== 'rigrun_onboarding_step')).toEqual([]);
    expect(['configure', 'ready']).toContain(localStorage.getItem('rigrun_onboarding_step'));
  });

  it('removes a cleartext copy an earlier build left behind', async () => {
    installElectron({ encryptionWorks: true });
    // A profile written by the version this fixes.
    localStorage.setItem('rigrun_backend_bearer_token', 'leaked-from-an-older-build');
    localStorage.setItem('rigrun_openrouter_api_key', 'sk-or-v1-leaked');

    await runSharedPathWithSecrets();

    await waitFor(() => expect(encrypted['backend_bearer_token']).toBe('shared-server-token'));
    expect(localStorage.getItem('rigrun_backend_bearer_token')).toBeNull();
    expect(localStorage.getItem('rigrun_openrouter_api_key')).toBeNull();
  });

  it('still persists the secret when the PLATFORM has no encrypted store', async () => {
    // NOT the P0-129 case, and the difference is the whole point. `resetWorld`
    // has deleted `window.rigrun`, so nothing here can encrypt anything:
    // localStorage is the store, not a fallback, and dev-browser mode genuinely
    // reads the token out of it (getToken() / loadBearerTokenOnce() in
    // apps/desktop/src/lib/api.ts). Refusing on this path would not protect a
    // credential, it would break the mode while the credential still had
    // nowhere better to go.
    //
    // It used to install a bridge whose `set` threw -- i.e. a secure store that
    // EXISTED and refused -- and assert the token landed in cleartext. That is
    // exactly the downgrade P0-129 is about, pinned by a test, which is why it
    // survived. The refusal case is asserted in the next describe.
    await runSharedPathWithSecrets();

    await waitFor(() =>
      expect(localStorage.getItem('rigrun_backend_bearer_token')).toBe('shared-server-token'),
    );
    // No assertion on `encrypted` here: `installElectron` is deliberately NOT
    // called, so the bridge is absent and that map is whatever the previous
    // case left in it. The fact under test is that the value went to the only
    // store the platform has.
  });
});

// ---------------------------------------------------------------------------
// P0-129 — a credential is never written in cleartext as a FALLBACK
//
// The failure half of P3-35, and the half 31G did not touch. `prefSet` caught
// every reason `window.rigrun.preferences.set` can reject -- IPC failure,
// `safeStorage.isEncryptionAvailable()` false, an ALLOWED_PREF_KEYS rejection
// -- with an EMPTY catch and fell through to
// `localStorage.setItem('rigrun_' + key, value)`. Both wizard secrets go
// through it, so a user whose keychain was unavailable had their bearer token
// and their OpenRouter key written in cleartext, with no error shown and no
// way to know.
//
// The distinguishing fact from the block above: here `window.rigrun` EXISTS.
// A secure store is present and refused the value. That is a downgrade the
// user did not consent to, not a platform limit.
// ---------------------------------------------------------------------------

describe('a refused credential is not downgraded to cleartext (P0-129)', () => {
  let sealed: Record<string, string>;
  let refused: string[];

  /**
   * Electron IS present. `set` rejects for `rejectKeys` and resolves otherwise,
   * which is the real handler's shape: it throws on an out-of-allowlist key, on
   * a value over STOR-F86's 4 KB ceiling, and when
   * `safeStorage.isEncryptionAvailable()` is false -- three unrelated causes
   * arriving at one `catch {}`.
   */
  function installBridge(
    rejectKeys: string[] | 'all',
    reason = 'Secure storage not available',
  ) {
    sealed = {};
    refused = [];
    (window as unknown as Record<string, unknown>).rigrun = {
      preferences: {
        get: async (k: string) => sealed[k] ?? null,
        set: async (k: string, v: string) => {
          if (rejectKeys === 'all' || rejectKeys.includes(k)) {
            refused.push(k);
            throw new Error(reason);
          }
          sealed[k] = v;
        },
        delete: async (k: string) => { delete sealed[k]; },
      },
    };
  }

  beforeEach(() => { resetWorld(); installRecordingFetch({ kind: 'throw' }); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetWorld(); });

  async function runSharedPathWithSecrets() {
    render(<Onboarding onComplete={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
    fireEvent.click(await modeRadio('remote'));
    await waitFor(() =>
      expect(document.getElementById('onboarding-remote-url')).not.toBeNull(),
    );
    fireEvent.change(document.getElementById('onboarding-remote-url') as HTMLInputElement, {
      target: { value: 'https://rigrun.example.org:4443' },
    });
    fireEvent.change(document.getElementById('onboarding-bearer') as HTMLInputElement, {
      target: { value: 'shared-server-token' },
    });
    await chooseCloudRouting();
    fireEvent.change(document.getElementById('onboarding-cloud-key') as HTMLInputElement, {
      target: { value: 'sk-or-v1-testkey' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
  }

  function alertText(): string {
    return screen
      .queryAllByRole('alert')
      .map((a) => (a.textContent ?? '').replace(/\s+/g, ' '))
      .join(' ');
  }

  it('writes the bearer token NOWHERE when the secure store refuses it', async () => {
    installBridge('all');
    await runSharedPathWithSecrets();

    // The notice is how we know the save actually ran.
    await waitFor(() => expect(alertText()).toMatch(/backend_bearer_token/));

    // THE finding. This held the secret in cleartext before the fix.
    expect(localStorage.getItem('rigrun_backend_bearer_token')).toBeNull();
    // And it did not reach the encrypted store either -- it was refused there.
    expect(sealed['backend_bearer_token']).toBeUndefined();
    expect(refused).toContain('backend_bearer_token');
  });

  it('names the credential and the cause, and does not advance past the step', async () => {
    installBridge('all');
    await runSharedPathWithSecrets();

    await waitFor(() => expect(alertText()).toMatch(/backend_bearer_token/));
    expect(alertText()).toMatch(/Secure storage not available/);
    expect(alertText()).toMatch(/did not write it to disk in plain text/i);

    // Advancing would be the lie: the user reaches the next screen believing a
    // credential is stored when nothing holds it.
    expect(document.getElementById('onboarding-remote-url')).not.toBeNull();
    expect(screen.queryByRole('heading', { name: 'Ready' })).toBeNull();
  });

  it('refuses ONLY the credential -- a non-secret still degrades to localStorage', async () => {
    // The split this fix is about. `backend_mode` and `backend_url` are
    // preferences: losing them silently is worse than a plaintext file, so they
    // may degrade. A credential may not.
    installBridge('all');
    await runSharedPathWithSecrets();

    await waitFor(() => expect(localStorage.getItem('rigrun_backend_mode')).toBe('remote'));
    expect(localStorage.getItem('rigrun_backend_url')).toBe('https://rigrun.example.org:4443');
    expect(localStorage.getItem('rigrun_backend_bearer_token')).toBeNull();
  });

  it('refuses the OpenRouter key too, even when the bearer token sealed fine', async () => {
    // The two secrets are written on different lines under different
    // conditions, so a fix applied to one and not the other would still pass
    // the cases above. This seals everything EXCEPT the cloud key, using the
    // allowlist-rejection message that is the real P3-162 mechanism.
    installBridge(
      ['openrouter_api_key'],
      'STOR-F85: Preference key not in allowlist: openrouter_api_key',
    );
    await runSharedPathWithSecrets();

    await waitFor(() => expect(sealed['backend_bearer_token']).toBe('shared-server-token'));
    await waitFor(() => expect(alertText()).toMatch(/openrouter_api_key/));
    expect(localStorage.getItem('rigrun_openrouter_api_key')).toBeNull();
    expect(alertText()).toMatch(/not in allowlist/);
  });

  it('does not send a cloud key it just refused to store', async () => {
    // P0-71 made the wizard POST the key to /v1/config/cloud-key. Sending a
    // credential we have declined to hold would put it somewhere anyway.
    installBridge('all');
    await runSharedPathWithSecrets();

    await waitFor(() => expect(alertText()).toMatch(/backend_bearer_token/));
    expect(requestsTo('/v1/config/cloud-key')).toHaveLength(0);
  });

  it('leaves an older build\'s cleartext copy alone rather than destroying it', async () => {
    // A profile written before P3-35 has the secret in localStorage. On the
    // SUCCESS path that mirror is removed (asserted above). On the REFUSAL path
    // removing it would delete the only remaining copy of a credential we have
    // just declined to store -- so it stays, and logout is what clears it
    // knowingly (lib/store-registry.ts).
    localStorage.setItem('rigrun_backend_bearer_token', 'leaked-from-an-older-build');
    installBridge('all');
    await runSharedPathWithSecrets();

    await waitFor(() => expect(alertText()).toMatch(/backend_bearer_token/));
    expect(localStorage.getItem('rigrun_backend_bearer_token')).toBe('leaked-from-an-older-build');
  });
});
