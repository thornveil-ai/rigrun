// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-242 — "the auto-updater 404s on every launch and writes GitHub
 * session cookies to disk".
 *
 * The defect, observed in the packaged 0.2.0 build: updater.ts set
 * `autoUpdater.logger = log`, and electron-updater dumps the entire failed HTTP
 * response — status, body and every response header — at ERROR level. The
 * release repository is private, so every launch 404s, so every launch wrote
 * roughly 150 lines at [error] into %APPDATA%\rigrun-desktop\logs\main.log,
 * including:
 *     set-cookie: _gh_sess=...; _octo=...
 *
 * Two distinct problems, and these tests hold both fixed:
 *
 *   1. Session cookies were persisted to a plain-text file that users attach to
 *      bug reports. Nothing needed them there.
 *   2. An expected, unactionable condition was logged three times per launch at
 *      the highest severity — which teaches whoever reads this log to ignore
 *      [error], the one habit a log must never teach.
 *
 * The tests deliberately assert the PROPERTY (no cookie value survives; the
 * private-repo 404 is not an error-level event) rather than the wording, except
 * where the wording is the point.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

interface Logger {
  debug: (...a: unknown[]) => void;
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

const h = vi.hoisted(() => {
  const updater = {
    logger: null as Logger | null,
    autoDownload: true,
    autoInstallOnAppQuit: false,
    handlers: new Map<string, (arg: unknown) => void>(),
  };
  return { updater };
});

vi.mock('electron-updater', () => ({
  autoUpdater: {
    set logger(v: Logger) {
      h.updater.logger = v;
    },
    // P3-301: annotated, not inferred. `set logger` takes a Logger and the slot
    // starts null, so an inferred getter returns `Logger | null` and TypeScript
    // rejects the pair. Declaring both halves explicitly is what licenses them
    // to differ, and `Logger | null` is the truth: this double IS null until
    // setupAutoUpdater installs one, which is exactly what setup() checks.
    get logger(): Logger | null {
      return h.updater.logger;
    },
    set autoDownload(v: boolean) {
      h.updater.autoDownload = v;
    },
    set autoInstallOnAppQuit(v: boolean) {
      h.updater.autoInstallOnAppQuit = v;
    },
    checkForUpdates: () => Promise.resolve(null),
    on(event: string, cb: (arg: unknown) => void) {
      h.updater.handlers.set(event, cb);
    },
    removeAllListeners() {
      h.updater.handlers.clear();
    },
  },
  UpdateInfo: class {},
}));

vi.mock('electron', () => ({ BrowserWindow: class {} }));

const logSpies = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('electron-log', () => ({ default: logSpies }));
vi.mock('../constants', () => ({ UPDATE_CHECK_INTERVAL_MS: 3_600_000 }));
vi.mock('../backend-readiness', () => ({ onBackendReadiness: () => () => {} }));
vi.mock('../ipc/preferences', () => ({
  readPreferenceOutcome: () => ({ status: 'absent' }),
  readPreferenceSafe: () => null,
}));

/** A realistic slice of what electron-updater hands its logger on a 404. */
const GITHUB_404 = [
  'Error: HttpError: 404 Not Found',
  '"method": "GET", "url": "https://github.com/thornveil-ai/rigrun/releases.atom"',
  'headers: {',
  '  "content-type": "text/html; charset=utf-8",',
  '  "set-cookie": "_gh_sess=WnFkbGx4SFZ2Rk0zQ3c9PS0t; path=/; secure; HttpOnly",',
  '  "set-cookie": "_octo=GH1.1.1878283592.1756000000; path=/; domain=.github.com",',
  '}',
].join('\n');

const SECRETS = ['WnFkbGx4SFZ2Rk0zQ3c9PS0t', 'GH1.1.1878283592.1756000000'];

/**
 * The logger the production code installed on the electron-updater double.
 *
 * A function, so the read happens in a scope where `h.updater.logger` has its
 * declared type rather than the `null` `setup()` narrowed it to. See P3-301
 * note in `setup()`.
 */
function installedLogger(): Logger | null {
  return h.updater.logger;
}

async function setup() {
  vi.resetModules();
  logSpies.debug.mockClear();
  logSpies.info.mockClear();
  logSpies.warn.mockClear();
  logSpies.error.mockClear();
  h.updater.logger = null;
  h.updater.handlers.clear();

  const mod = await import('../updater');
  const fakeWindow = {
    isDestroyed: () => false,
    webContents: { send: vi.fn() },
    on: vi.fn(),
  };
  mod.setupAutoUpdater(fakeWindow as never);
  // P3-301: read the slot through `installedLogger()`, not inline. The
  // `h.updater.logger = null` a few lines up narrows the PROPERTY to `null`,
  // and TypeScript carries that narrowing straight through the
  // `setupAutoUpdater` call that is the entire point of this function -- so the
  // guard's false branch typed as `never`, and every `logger.error(...)` in
  // this file became "Property 'error' does not exist on type 'never'". A
  // twelve-error cascade from one unsound narrowing, in a compile target
  // nothing ran. Reading inside a function TypeScript has not narrowed gives
  // back the declared type; the throw is what establishes it is non-null.
  const installed = installedLogger();
  if (!installed) throw new Error('setupAutoUpdater did not install a logger');
  return { logger: installed, window: fakeWindow };
}

const joined = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map((c) => c.map(String).join(' ')).join('\n');

describe('auto-updater log hygiene (P3-242)', () => {
  beforeEach(() => {
    h.updater.logger = null;
  });

  it('installs a wrapper, not electron-log itself', async () => {
    // The whole fix hangs off this. If `autoUpdater.logger = log` comes back,
    // electron-updater writes straight to disk and nothing below can intervene.
    const { logger } = await setup();
    expect(logger).not.toBe(logSpies);
    expect(typeof logger.error).toBe('function');
  });

  it('never writes a session cookie value to the log', async () => {
    const { logger } = await setup();
    logger.error(GITHUB_404);
    const everything = [
      joined(logSpies.debug),
      joined(logSpies.info),
      joined(logSpies.warn),
      joined(logSpies.error),
    ].join('\n');
    for (const secret of SECRETS) {
      expect(everything, `cookie value ${secret} reached the log`).not.toContain(secret);
    }
    expect(everything).toContain('<redacted>');
  });

  it('redacts cookies on every level, not only error', async () => {
    const { logger } = await setup();
    logger.info(GITHUB_404);
    logger.warn(GITHUB_404);
    logger.debug(GITHUB_404);
    const everything = [
      joined(logSpies.debug),
      joined(logSpies.info),
      joined(logSpies.warn),
    ].join('\n');
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
  });

  it('does not log the private-repo 404 at error level', async () => {
    const { logger } = await setup();
    logger.error(GITHUB_404);
    expect(
      joined(logSpies.error),
      'the expected private-repo 404 was logged at [error]',
    ).toBe('');
    expect(joined(logSpies.warn)).toMatch(/not readable/i);
  });

  it('explains that 404 means "not readable", not "wrong URL"', async () => {
    // The reason this is worth saying: GitHub returns 404 rather than 403 to an
    // unauthenticated caller, so the status code invites exactly the wrong fix.
    const { logger } = await setup();
    logger.error(GITHUB_404);
    expect(joined(logSpies.warn)).toMatch(/private/i);
  });

  it('states it once per session and drops repeats to debug', async () => {
    const { logger } = await setup();
    logger.error(GITHUB_404);
    const warnAfterFirst = joined(logSpies.warn);
    logger.error(GITHUB_404);
    logger.error(GITHUB_404);
    expect(joined(logSpies.warn), 'repeated 404s kept warning').toBe(warnAfterFirst);
    expect(joined(logSpies.debug)).toContain('404');
    expect(joined(logSpies.error)).toBe('');
  });

  it('still logs a GENUINE updater error at error level', async () => {
    // The suppression must be narrow. If it swallows everything, the updater
    // becomes silent instead of quiet, which is a worse bug than the one fixed.
    const { logger } = await setup();
    logger.error('Error: ENOSPC: no space left on device, write');
    expect(joined(logSpies.error)).toMatch(/ENOSPC/);
  });

  // FINISH.md P0-2725. THE THREE ARMS BELOW EXIST BECAUSE THE TEST DIRECTLY
  // UNDER THEM IS VACUOUS WITH RESPECT TO ITS OWN NAME: it is called 'sends
  // the renderer a redacted message' and asserts only that no SECRET appears
  // in what was sent. If nothing is sent, `expect('').not.toContain(secret)`
  // passes trivially -- so it passed both before and after the behaviour it
  // names was changed. Lane 67E found it while measuring something else.
  it('does NOT tell the renderer about a feed with nothing to offer', async () => {
    // Measured by 67E with a control (a public repository with zero releases):
    // electron-updater says 'No published versions on GitHub', which carries no
    // 404 and so escaped the old text match. update-notification.tsx:195 then
    // drew a red 'Update error:' banner for 8 s -- on every check, for every
    // user, the moment the repository went public. There is no release to
    // update to is a STATE, not a fault a user can act on.
    const { window } = await setup();
    const onError = h.updater.handlers.get('error');
    expect(onError, 'no error handler was registered').toBeTruthy();
    for (const benign of [
      GITHUB_404,
      'No published versions on GitHub',
      'Cannot find latest.yml in the latest release artifacts',
      "ENOENT: no such file or directory, open 'C:\\Users\\Jesse\\AppData\\Local\\Temp\\win-unpacked\\resources\\app-update.yml'",
    ]) {
      window.webContents.send.mockClear();
      onError!(Object.assign(new Error(benign), { message: benign }));
      const errors = window.webContents.send.mock.calls.filter(
        (c: unknown[]) => c[0] === 'updates:error',
      );
      expect(errors, `a benign feed state reached the renderer: ${benign}`).toHaveLength(0);
    }
  });

  it('DOES tell the renderer about a genuine updater failure', async () => {
    // The control for the arm above. A suppression that swallows everything
    // makes the updater silent rather than quiet, which is worse than the
    // defect it fixed -- the suite already argues this for the log and had
    // never argued it for the renderer.
    const { window } = await setup();
    const onError = h.updater.handlers.get('error');
    const real = 'Error: ENOSPC: no space left on device, write';
    window.webContents.send.mockClear();
    onError!(Object.assign(new Error(real), { message: real }));
    const errors = window.webContents.send.mock.calls.filter(
      (c: unknown[]) => c[0] === 'updates:error',
    );
    expect(errors, 'a genuine updater failure was swallowed').toHaveLength(1);
    expect(String(errors[0][1])).toMatch(/ENOSPC/);
  });

  it('sends the renderer a redacted message', async () => {
    const { window } = await setup();
    const onError = h.updater.handlers.get('error');
    expect(onError, 'no error handler was registered').toBeTruthy();
    onError!(Object.assign(new Error(GITHUB_404), { message: GITHUB_404 }));
    const sent = window.webContents.send.mock.calls
      .map((c: unknown[]) => c.map(String).join(' '))
      .join('\n');
    for (const secret of SECRETS) {
      expect(sent, `cookie value ${secret} was sent to the renderer`).not.toContain(secret);
    }
  });

  it('U7: sends plain connection wording instead of raw net::ERR_NAME_NOT_RESOLVED to the renderer', async () => {
    const { window } = await setup();
    const onError = h.updater.handlers.get('error');
    window.webContents.send.mockClear();
    onError!(Object.assign(new Error('net::ERR_NAME_NOT_RESOLVED'), { message: 'net::ERR_NAME_NOT_RESOLVED' }));
    const errors = window.webContents.send.mock.calls.filter(
      (c: unknown[]) => c[0] === 'updates:error',
    );
    expect(errors).toHaveLength(1);
    expect(String(errors[0][1])).toMatch(/could not reach the update server/i);
    expect(String(errors[0][1])).toMatch(/connection/i);
    expect(String(errors[0][1])).not.toMatch(/net::ERR_/i);
  });
});
