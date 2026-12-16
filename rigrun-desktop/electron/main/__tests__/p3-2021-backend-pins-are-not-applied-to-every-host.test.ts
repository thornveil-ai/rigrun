// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-2021 -- THE BACKEND'S PINS WERE APPLIED TO EVERY REMOTE HOST.
 *
 * The production branch read `!isDev && !isLocalhost && pins.size > 0` and had
 * no host scoping at all. The pins come from `RIGRUN_CERT_PINS` and from
 * Settings -> Backend -> Advanced, and they describe ONE server. A single
 * component download makes the default session ask about `ollama.com`,
 * `github.com` and `release-assets.githubusercontent.com`; none of those is
 * the backend, none could ever carry its fingerprint, and all three would have
 * been refused with `callback(-2)` -- which surfaces as the host being
 * unreachable, so a policy decision reads as a network fault ([[P4-25]]).
 *
 * It was LATENT: every `pinnedFetch` caller targets `getBackendBaseUrl()`
 * today, so nothing third-party rides the default session yet. That is also
 * exactly why the obvious fix for [[P0-1647]] -- route the installer download
 * through `pinnedFetch` -- was wrong. It was the change that would have made
 * this live, for the enterprise user the pins exist for.
 *
 * THE CASES ARE A PAIR, deliberately. A test that only proved "a vendor host
 * is allowed" would pass against a build with pinning deleted, so each file
 * here also proves the pinned host is still REFUSED on a mismatch in the same
 * run, from the same pin set.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  state: {
    ready: false,
    packaged: false,
    prefs: new Map<string, string>(),
    verifyProc: null as
      | ((
          request: {
            hostname: string;
            certificate: { fingerprint: string };
            verificationResult: string;
            errorCode: number;
          },
          callback: (result: number) => void,
        ) => void)
      | null,
  },
  /** What the main process currently thinks the backend origin is. */
  backendUrl: { value: 'https://server.example.mil' },
}));

vi.mock('electron', () => ({
  session: {
    defaultSession: {
      setCertificateVerifyProc: vi.fn((proc: never) => {
        h.state.verifyProc = proc as never;
      }),
    },
  },
  app: {
    get isPackaged() {
      return h.state.packaged;
    },
    isReady: () => h.state.ready,
  },
  ipcMain: { on: () => {}, removeAllListeners: () => {} },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../ipc/preferences', () => ({
  readPreferenceOutcome: (key: string) => {
    const stored = h.state.prefs.get(key);
    if (stored === undefined) return { status: 'absent' };
    if (!h.state.ready) return { status: 'error', reason: 'not ready' };
    return { status: 'ok', value: stored };
  },
}));

// Mutable, because `setBackendBaseUrl()` re-points a running main process and
// the scoping must follow it rather than a value captured at startup.
vi.mock('../constants', () => ({
  getBackendBaseUrl: () => h.backendUrl.value,
}));

const PIN_A = 'sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const PIN_B = 'sha256/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';
const VENDOR_CERT = 'sha256/CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=';

const OK = 0;
const FAILED = -2;

function verify(hostname: string, fingerprint: string, caOk = true): number {
  if (!h.state.verifyProc) throw new Error('no verify proc was registered');
  let result: number | undefined;
  h.state.verifyProc(
    {
      hostname,
      certificate: { fingerprint },
      verificationResult: caOk ? 'net::OK' : 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: caOk ? 0 : -202,
    },
    (r) => {
      result = r;
    },
  );
  if (result === undefined) throw new Error('verify proc never invoked its callback');
  return result;
}

/** A packaged, ready app with one pin configured for the backend. */
async function pinnedProduction(): Promise<void> {
  h.state.packaged = true;
  h.state.ready = true;
  h.state.prefs.set('cert_pins', PIN_A);
  vi.resetModules();
  const mod = await import('../cert-pinning');
  mod.setupCertificatePinning();
}

beforeEach(() => {
  h.state.verifyProc = null;
  h.state.prefs.clear();
  h.backendUrl.value = 'https://server.example.mil';
});

describe('P3-2021 a backend pin is checked against the backend', () => {
  it('does not demand the backend fingerprint of a vendor host', async () => {
    await pinnedProduction();

    // The three hosts a single component download really asks about.
    for (const host of ['ollama.com', 'github.com', 'release-assets.githubusercontent.com']) {
      expect(
        verify(host, VENDOR_CERT),
        `${host} was refused for not carrying the BACKEND's fingerprint, which it can never have`,
      ).toBe(OK);
    }

    // The control: the same pin set, in the same run, still refuses a
    // mismatched certificate on the host it was configured for.
    expect(
      verify('server.example.mil', PIN_B),
      'scoping the pins must not stop them being enforced where they belong',
    ).toBe(FAILED);
    expect(verify('server.example.mil', PIN_A)).toBe(OK);
  });

  it('follows the backend when the app is re-pointed at a different server', async () => {
    await pinnedProduction();

    // Settings -> Backend changes where this process talks to mid-run.
    h.backendUrl.value = 'https://failover.example.mil';

    expect(
      verify('failover.example.mil', PIN_B),
      'the NEW backend is the pinned host now, and this fingerprint does not match',
    ).toBe(FAILED);
    expect(
      verify('server.example.mil', PIN_B),
      'the OLD address is no longer the backend, so its certificate is a CA question',
    ).toBe(OK);
  });

  it('falls open to CA validation when the backend origin cannot be parsed', async () => {
    h.backendUrl.value = 'not-a-url';
    await pinnedProduction();

    // A garbled RIGRUN_SERVER_URL must not turn every vendor host into an
    // unreachable one. Refusing on "we do not know which host is pinned" is
    // P4-25's symptom: a policy decision read as a network fault.
    expect(verify('ollama.com', VENDOR_CERT)).toBe(OK);
    // And CA validation is still the control that does apply.
    expect(verify('ollama.com', VENDOR_CERT, /* caOk */ false)).toBe(FAILED);
  });

  it('still refuses a remote host when the pin source is misconfigured', async () => {
    h.state.packaged = true;
    h.state.ready = true;
    h.state.prefs.set('cert_pins', 'this-is-not-a-pin');
    vi.resetModules();
    const mod = await import('../cert-pinning');
    mod.setupCertificatePinning();

    // Host scoping narrows WHICH host a fingerprint is demanded of. It must not
    // reach the fail-closed branch for a control that cannot read its own
    // configuration -- that one is about the pin source, not about a peer.
    expect(verify('ollama.com', VENDOR_CERT)).toBe(FAILED);
    expect(verify('server.example.mil', PIN_A)).toBe(FAILED);
  });
});
