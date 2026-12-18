// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * electron/main/cert-pinning.ts (NET-F02) — FINISH.md P0-95.
 *
 * The bug these tests exist for was an ORDERING bug, and ordering bugs are
 * invisible to a test that imports a module and pokes at it. The pin set was
 * computed at module scope, i.e. at `require` time, which in a real main
 * process is long before `app.whenReady()`. Its only user-configurable source
 * goes through `safeStorage`, which is not usable until the app is ready. So
 * the preference branch returned nothing on every launch, the empty pin set
 * refused every non-loopback TLS connection, and the Settings field that
 * writes that preference had no reader anywhere in the process.
 *
 * The preferences double below therefore models the thing that actually
 * matters: secure storage is UNAVAILABLE until the app is ready, and it
 * RECORDS every read together with the readiness at the time of that read. A
 * test can then assert what a require-time read would have seen, which is what
 * the shipped code was seeing.
 *
 * What these tests cannot reach: this is the real module against a fake
 * Electron, not a packaged app. The real-runtime half is covered by
 * __tests__/startup-order.electron.cjs, which runs actual Electron with actual
 * safeStorage and an actual electron-store.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => {
  const state = {
    /** Electron app readiness. safeStorage is unusable before this is true. */
    ready: false,
    packaged: false,
    /** Encrypted preference store contents. */
    prefs: new Map<string, string>(),
    /** Every preference read, with the readiness at call time. */
    reads: [] as { key: string; readyAtRead: boolean }[],
    /** Registered ipcMain listeners. */
    listeners: new Map<string, Array<() => void>>(),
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
  };
  return { state };
});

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
  ipcMain: {
    on: (channel: string, fn: () => void) => {
      const list = h.state.listeners.get(channel) ?? [];
      list.push(fn);
      h.state.listeners.set(channel, list);
    },
    removeAllListeners: (channel: string) => {
      h.state.listeners.delete(channel);
    },
    emit: (channel: string) => {
      for (const fn of h.state.listeners.get(channel) ?? []) fn();
    },
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The preferences double reproduces the real contract: a value that IS stored
// but cannot be decrypted is an ERROR, not an absence, and secure storage is
// unavailable until the app is ready.
vi.mock('../ipc/preferences', () => ({
  readPreferenceOutcome: (key: string) => {
    h.state.reads.push({ key, readyAtRead: h.state.ready });
    const stored = h.state.prefs.get(key);
    if (stored === undefined) return { status: 'absent' };
    if (!h.state.ready) {
      return { status: 'error', reason: 'OS secure storage is unavailable (app not ready)' };
    }
    return { status: 'ok', value: stored };
  },
  // Present so a REVERTED cert-pinning.ts (which imports this name instead)
  // still resolves, and fails on behaviour rather than on a missing export.
  readPreferenceSafe: (key: string) => {
    h.state.reads.push({ key, readyAtRead: h.state.ready });
    const stored = h.state.prefs.get(key);
    if (stored === undefined || !h.state.ready) return null;
    return stored;
  },
}));

// FINISH.md P3-2021. THE PINS DESCRIBE ONE HOST, AND THE PROC NOW ASKS WHICH.
//
// Until this row the production branch read `!isDev && !isLocalhost &&
// pins.size > 0` and nothing else, so one server's fingerprint was demanded
// of every remote host the default session reached. Every case in this file
// was written against `server.example.mil` as THE backend, which is what this
// process is now explicitly pointed at -- previously it was pointed at the
// default `http://localhost:8787` and the cases passed because the host was
// not consulted at all.
vi.mock('../constants', () => ({
  getBackendBaseUrl: () => 'https://server.example.mil',
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PIN_A = 'sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const PIN_B = 'sha256/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';

const OK = 0;
const FAILED = -2;

/** Run the registered verify proc and return the numeric callback result. */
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

async function loadModule() {
  vi.resetModules();
  return import('../cert-pinning');
}

describe('certificate pinning (NET-F02 / P0-95)', () => {
  const originalPins = process.env.RIGRUN_CERT_PINS;
  const originalRequired = process.env.RIGRUN_CERT_PIN_REQUIRED;

  beforeEach(() => {
    delete process.env.RIGRUN_CERT_PINS;
    delete process.env.RIGRUN_CERT_PIN_REQUIRED;
    h.state.ready = false;
    h.state.packaged = false;
    h.state.prefs.clear();
    h.state.reads.length = 0;
    h.state.listeners.clear();
    h.state.verifyProc = null;
  });

  afterEach(() => {
    if (originalPins === undefined) delete process.env.RIGRUN_CERT_PINS;
    else process.env.RIGRUN_CERT_PINS = originalPins;
    if (originalRequired === undefined) delete process.env.RIGRUN_CERT_PIN_REQUIRED;
    else process.env.RIGRUN_CERT_PIN_REQUIRED = originalRequired;
  });

  it('exports setupCertificatePinning and registers a verify proc', async () => {
    h.state.ready = true;
    const mod = await loadModule();
    expect(typeof mod.setupCertificatePinning).toBe('function');
    mod.setupCertificatePinning();
    expect(h.state.verifyProc).not.toBeNull();
  });

  // --- the ordering defect -------------------------------------------------

  it('does not read the pin preference at module-require time', async () => {
    // A user who has saved a pin in Settings, on an app that has not yet
    // reached whenReady().
    h.state.prefs.set('cert_pins', PIN_A);
    h.state.ready = false;

    await loadModule();

    // Reverted code reads here, while secure storage cannot answer, and caches
    // that empty answer for the life of the process.
    expect(
      h.state.reads,
      'cert-pinning read its configuration at require time, before the app was ready',
    ).toEqual([]);
  });

  it('a pin saved in Settings is in force for a remote host in production', async () => {
    h.state.prefs.set('cert_pins', PIN_A);

    const mod = await loadModule();

    // ... app becomes ready, preferences bootstrap runs, THEN pinning is set up.
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();

    expect(mod.getLoadedPinCount()).toBe(1);
    expect(verify('server.example.mil', PIN_A)).toBe(OK);
  });

  it('rejects a remote host whose fingerprint does not match the pin', async () => {
    h.state.prefs.set('cert_pins', PIN_A);
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();

    expect(verify('server.example.mil', PIN_B)).toBe(FAILED);
  });

  it('merges pins from the environment and the preference', async () => {
    process.env.RIGRUN_CERT_PINS = PIN_A;
    h.state.prefs.set('cert_pins', PIN_B);
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();

    expect(mod.getLoadedPinCount()).toBe(2);
    expect(verify('server.example.mil', PIN_A)).toBe(OK);
    expect(verify('failover.example.mil', PIN_B)).toBe(OK);
  });

  // --- fail loudly, never degrade -----------------------------------------

  it('refuses remote hosts when a pin IS configured but cannot be read', async () => {
    // Keychain locked / secure storage unavailable while a pin is stored.
    const mod = await loadModule();
    h.state.packaged = true;
    h.state.ready = true;

    const prefs = await import('../ipc/preferences');
    const spy = vi
      .spyOn(prefs, 'readPreferenceOutcome')
      .mockReturnValue({ status: 'error', reason: 'keychain is locked' });

    mod.setupCertificatePinning();
    spy.mockRestore();

    expect(mod.getLoadedPinCount()).toBe(0);
    expect(mod.getPinState()?.loadFailed).toBe(true);
    expect(
      verify('server.example.mil', PIN_A),
      'an unreadable pin configuration resolved to "allow"',
    ).toBe(FAILED);
  });

  it('refuses remote hosts when the configured pins are malformed', async () => {
    process.env.RIGRUN_CERT_PINS = 'not-a-pin,also-not-a-pin';
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();

    expect(mod.getPinState()?.loadFailed).toBe(true);
    expect(verify('server.example.mil', PIN_A)).toBe(FAILED);
  });

  it('throws rather than loading an empty pin set before the app is ready', async () => {
    const mod = await loadModule();
    h.state.ready = false;
    expect(() => mod.setupCertificatePinning()).toThrow(/before app\.whenReady/);
  });

  // --- unconfigured posture ------------------------------------------------

  it('permits a CA-validated remote host when NO pin is configured', async () => {
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();

    expect(mod.getPinState()?.loadFailed).toBe(false);
    expect(verify('server.example.mil', PIN_A)).toBe(OK);
  });

  it('refuses a remote host with no pins when RIGRUN_CERT_PIN_REQUIRED is set', async () => {
    process.env.RIGRUN_CERT_PIN_REQUIRED = '1';
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();

    expect(verify('server.example.mil', PIN_A)).toBe(FAILED);
    // Loopback is still reachable so a local backend keeps working.
    expect(verify('127.0.0.1', PIN_A)).toBe(OK);
  });

  it('always rejects when CA validation itself failed', async () => {
    h.state.prefs.set('cert_pins', PIN_A);
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();

    expect(verify('server.example.mil', PIN_A, /* caOk */ false)).toBe(FAILED);
  });

  // --- the Settings field is live -----------------------------------------

  it('applies a pin saved after startup without a restart', async () => {
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();
    expect(mod.getLoadedPinCount()).toBe(0);

    // Settings -> Backend -> Advanced writes the preference, which broadcasts.
    h.state.prefs.set('cert_pins', PIN_B);
    const { ipcMain } = await import('electron');
    ipcMain.emit('rigrun:cert-pins-changed');

    expect(mod.getLoadedPinCount()).toBe(1);
    expect(verify('server.example.mil', PIN_B)).toBe(OK);
    expect(verify('server.example.mil', PIN_A)).toBe(FAILED);
  });

  // --- loopback is not the host these pins describe -- FINISH.md P4-25 ------

  it('does not apply remote-host pins to a loopback TLS connection', async () => {
    // The P4-25 shape. In production, with pins configured for the REMOTE
    // backend, a TLS connection to the LOCAL one was matched against those
    // pins and refused with -2 -- which reaches the user as "the backend is
    // unreachable", a network fault rather than the policy decision it is.
    //
    // Harmless while the local backend speaks plain HTTP, because this proc
    // never runs for it. The moment a local-TLS mode exists it is a silent,
    // misattributed outage, and nobody debugging it will be reading
    // cert-pinning code.
    h.state.prefs.set('cert_pins', PIN_A);
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();
    expect(mod.getLoadedPinCount()).toBe(1);

    for (const host of ['localhost', '127.0.0.1', '::1']) {
      expect(
        verify(host, PIN_B),
        `${host} was refused because its certificate did not match a pin that ` +
          `describes the REMOTE backend; a local-TLS mode would read as a network fault`,
      ).toBe(OK);
    }
  });

  it('still enforces the same pins on the remote host in the same run', async () => {
    // THE CONTROL. Exempting loopback must not be reachable by exempting
    // everything: an implementation that simply stopped checking pins would
    // satisfy the test above perfectly and delete NET-F02.
    h.state.prefs.set('cert_pins', PIN_A);
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();

    expect(verify('127.0.0.1', PIN_B)).toBe(OK);
    expect(
      verify('server.example.mil', PIN_B),
      'the loopback exemption widened to remote hosts; NET-F02 is now inert',
    ).toBe(FAILED);
    expect(verify('server.example.mil', PIN_A)).toBe(OK);
  });

  it('does not exempt loopback from CA validation or from a misconfigured pin source', async () => {
    // The exemption is a NARROWING of pin scope, not of validation. Both of
    // the other refusals still apply to loopback, and a local-TLS mode has
    // to solve the CA question separately rather than inheriting an
    // exemption it was never granted.
    h.state.prefs.set('cert_pins', PIN_A);
    const mod = await loadModule();
    h.state.ready = true;
    h.state.packaged = true;
    mod.setupCertificatePinning();

    expect(
      verify('127.0.0.1', PIN_A, /* caOk */ false),
      'a loopback certificate that failed CA validation was accepted',
    ).toBe(FAILED);
  });
});

// ---------------------------------------------------------------------------
// FINISH.md P3-242 — the initialisation line must not read as a control being on
// ---------------------------------------------------------------------------
//
// The packaged build logged, at info:
//
//     Certificate pinning initialized
//     (mode=production, pins=0, loadFailed=false, pinRequired=false)
//
// Every field was accurate. The line as a whole was not: with pins=0 and
// pinRequired=false in production, nothing is pinned and every TLS connection is
// accepted on CA trust alone — the posture of not calling the function at all.
// It is also precisely the line someone auditing "is pinning on?" would grep
// for, find, and tick off.
//
// These tests pin the DISTINCTION, not the wording: an inert control must not be
// announced at info, and must say that it is inert.
describe('initialisation log states the posture, not that a function ran (P3-242)', () => {
  // This describe is a SIBLING of the one above, so it does not inherit its
  // beforeEach. Without its own reset, h.state.prefs kept a pin from an earlier
  // test and the zero-pin cases silently became one-pin cases -- the tests ran
  // green against the wrong scenario. Reset explicitly.
  beforeEach(() => {
    delete process.env.RIGRUN_CERT_PINS;
    delete process.env.RIGRUN_CERT_PIN_REQUIRED;
    h.state.ready = false;
    h.state.packaged = false;
    h.state.prefs.clear();
    h.state.reads.length = 0;
    h.state.listeners.clear();
    h.state.verifyProc = null;
  });

  async function setupAndCollect(opts: { packaged: boolean; pins?: string }) {
    if (opts.pins) h.state.prefs.set('cert_pins', opts.pins);
    // loadModule() calls vi.resetModules(), which re-runs the electron-log mock
    // factory and mints NEW spies. Grabbing the logger before that would leave
    // this test asserting against spies the module under test never calls -- a
    // test that passes vacuously. Order here is load-then-capture, deliberately.
    const mod = await loadModule();
    const logMod = await import('electron-log');
    const log = (logMod as unknown as { default: Record<string, ReturnType<typeof vi.fn>> })
      .default;
    log.info.mockClear();
    log.warn.mockClear();
    log.error.mockClear();

    h.state.ready = true;
    h.state.packaged = opts.packaged;
    mod.setupCertificatePinning();

    const text = (fn: ReturnType<typeof vi.fn>) =>
      fn.mock.calls.map((c) => c.join(' ')).join('\n');
    return { info: text(log.info), warn: text(log.warn), error: text(log.error) };
  }

  it('does NOT claim initialisation at info when production has zero pins', async () => {
    const out = await setupAndCollect({ packaged: true });
    // The exact string the packaged build emitted.
    expect(out.info).not.toMatch(/Certificate pinning initialized/);
    // And nothing at info may imply pinning is operating.
    expect(out.info).not.toMatch(/pinning (is )?(active|enabled|on)\b/i);
  });

  it('says, at warn, that pinning is not active and why', async () => {
    const out = await setupAndCollect({ packaged: true });
    expect(out.warn).toMatch(/NOT ACTIVE/);
    expect(out.warn).toMatch(/CA trust alone/i);
  });

  it('keeps the structured detail that made the line useful for debugging', async () => {
    const out = await setupAndCollect({ packaged: true });
    const all = `${out.info}\n${out.warn}\n${out.error}`;
    expect(all).toMatch(/mode=production/);
    expect(all).toMatch(/pins=0/);
    expect(all).toMatch(/loadFailed=false/);
    expect(all).toMatch(/pinRequired=false/);
  });

  it('DOES report at info when pins are genuinely enforced', async () => {
    // The other half of the distinction: this must not become "always warn",
    // which would be the same failure wearing the opposite mask.
    const out = await setupAndCollect({ packaged: true, pins: PIN_A });
    expect(out.info).toMatch(/ACTIVE/);
    expect(out.info).toMatch(/1 pin/);
    expect(out.warn).not.toMatch(/NOT ACTIVE/);
  });

});
