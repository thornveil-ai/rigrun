// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The shell's security-relevant handlers, EXERCISED — FINISH.md P4-23.
 *
 * The row's finding: a grep for `buildCspPolicy`, `img-src`,
 * `setPermissionRequestHandler`, `setWindowOpenHandler` and `isSafeExternalUrl`
 * across `tests/`, `apps/desktop/e2e/`, `electron/`, `scripts/` and `tools/`
 * returned only the source files that define them. The CSP, the permission
 * handler, the window-open handler and the external-URL gate had no test of any
 * kind — and the auditor's conclusion is the right one: that is why the blocked
 * images, the denied microphone and the dropped health fields all survived into
 * a shipped installer.
 *
 * Re-verified at HEAD before writing this: `sanitizeHealthResponse` HAS gained
 * real coverage (backend-health-sanitiser.test.ts), and `isAllowedInAppNavigation`
 * has navigation-allowlist.test.ts. The `setPermissionRequestHandler` grep hit in
 * that file is its electron MOCK, not an assertion. So four of the six were
 * still bare. This file covers those four.
 *
 * THE STANDARD THIS FILE HOLDS ITSELF TO. The row also names the failure mode
 * of the tests that already existed in this directory: `cert-pinning.test.ts`
 * asserts a verify proc is REGISTERED without ever invoking the callback,
 * `auth.test.ts` asserts a module 'should be importable without throwing',
 * `credentials.test.ts` asserts an allowlist 'should be defined'. None of them
 * can fail against a broken implementation.
 *
 * So every handler below is CALLED, with the arguments the real caller passes,
 * and the assertion is on what it did. Nothing here asserts that a function
 * exists, is defined, or was registered — registration is only ever the means
 * of getting hold of the callback.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// The electron mock. Every registration point records the callback it was
// handed, so the tests can invoke the real handler bodies.
// ---------------------------------------------------------------------------

const captured = {
  permissionCheckHandler: null as
    | ((wc: unknown, permission: string, origin: string, details?: unknown) => boolean)
    | null,
  permissionHandler: null as
    | ((wc: unknown, permission: string, cb: (granted: boolean) => void, details?: unknown) => void)
    | null,
  windowOpenHandler: null as (({ url }: { url: string }) => { action: string }) | null,
  willNavigate: null as ((event: { preventDefault: () => void }, url: string) => void) | null,
  openedExternally: [] as string[],
};

const shellOpenExternal = vi.fn((url: string) => {
  captured.openedExternally.push(url);
  return Promise.resolve();
});

class MockWebContents {
  on(event: string, cb: unknown) {
    if (event === 'will-navigate') {
      captured.willNavigate = cb as typeof captured.willNavigate;
    }
  }
  setWindowOpenHandler(cb: unknown) {
    captured.windowOpenHandler = cb as typeof captured.windowOpenHandler;
  }
  openDevTools() {}
  closeDevTools() {}
  session = { webRequest: { onHeadersReceived: vi.fn() } };
}

class MockBrowserWindow {
  webContents = new MockWebContents();
  on() {}
  once() {}
  isMaximized() {
    return false;
  }
  maximize() {}
  getBounds() {
    return { width: 1200, height: 800, x: 0, y: 0 };
  }
  loadURL() {}
  show() {}
}

vi.mock('electron', () => ({
  BrowserWindow: MockBrowserWindow,
  ipcMain: { on: vi.fn(), handle: vi.fn(), removeAllListeners: vi.fn() },
  session: {
    defaultSession: {
      setPermissionCheckHandler: (cb: unknown) => {
        captured.permissionCheckHandler = cb as typeof captured.permissionCheckHandler;
      },
      setPermissionRequestHandler: (cb: unknown) => {
        captured.permissionHandler = cb as typeof captured.permissionHandler;
      },
      webRequest: { onHeadersReceived: vi.fn() },
    },
  },
  shell: { openExternal: shellOpenExternal },
  app: {
    isPackaged: false,
    getAppPath: () => '/app',
    getPath: () => '/tmp',
    whenReady: () => Promise.resolve(),
  },
  screen: {
    getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
  },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    private m = new Map<string, unknown>();
    get(k: string, d?: unknown) {
      return this.m.has(k) ? this.m.get(k) : d;
    }
    set(k: string, v: unknown) {
      this.m.set(k, v);
    }
    delete(k: string) {
      this.m.delete(k);
    }
  }
  return { default: MockStore };
});

vi.mock('../ipc/preferences', () => ({
  readPreferenceSafe: () => null,
  readPreferenceOutcome: () => ({ status: 'absent' }),
}));

vi.mock('../context-menu', () => ({ attachContextMenu: vi.fn() }));

// ---------------------------------------------------------------------------
// 1. buildCspPolicy — the renderer's whole content-security boundary.
// ---------------------------------------------------------------------------

describe('buildCspPolicy (P4-23)', () => {
  it('permits the image sources the app actually renders', async () => {
    // The blocked-images defect, stated as a test. Every one of these is a
    // shape the renderer genuinely produces: bundled assets over app://,
    // base64 data: URIs from paste and from generated diagrams, and blob:
    // URLs from object URLs. A CSP that omits any of them shows the user a
    // broken image with no error anywhere they can see.
    const prod = await policy(false);
    const imgSrc = directive(prod, 'img-src');
    for (const src of ["'self'", 'app:', 'data:', 'blob:']) {
      expect(imgSrc, `img-src must permit ${src}`).toContain(src);
    }
  });

  it('never permits a remote origin by default', async () => {
    // The other direction, and the one that matters more. An img-src of `*`
    // or `https:` would satisfy the test above perfectly while turning the
    // CSP into decoration.
    const prod = await policy(false);
    const imgSrc = directive(prod, 'img-src');
    expect(imgSrc).not.toContain('*');
    expect(imgSrc).not.toMatch(/https?:(?!\/\/)/);
    expect(directive(prod, 'default-src')).not.toContain('*');
  });

  it('keeps the sinks shut', async () => {
    const prod = await policy(false);
    for (const d of ['media-src', 'object-src', 'frame-src']) {
      expect(directive(prod, d), `${d} must be 'none'`).toBe("'none'");
    }
  });

  it('admits a configured backend origin to connect-src and nothing else', async () => {
    // The dynamic half. Remote mode adds a Tailscale host; the policy has to
    // widen for it WITHOUT widening for anything else.
    const withBackend = await policy(false, ['https://box.tailnet.ts.net:4443']);
    expect(directive(withBackend, 'connect-src')).toContain('https://box.tailnet.ts.net:4443');

    // ...and the origin lands ONLY in connect-src. A backend that could also
    // serve scripts or images would be an entirely different trust decision.
    for (const d of ['script-src', 'img-src', 'default-src', 'style-src']) {
      expect(directive(withBackend, d), `${d} must not gain the backend origin`).not.toContain(
        'box.tailnet.ts.net',
      );
    }
  });

  it('does not leak dev-only allowances into the production policy', async () => {
    const dev = await policy(true);
    const prod = await policy(false);
    // 'unsafe-eval' is a documented dev-only allowance (Next's dev bundler).
    expect(directive(dev, 'script-src')).toContain("'unsafe-eval'");
    expect(directive(prod, 'script-src')).not.toContain("'unsafe-eval'");
    // The dev server must not be reachable from a packaged build.
    //
    // FINISH.md P0-1680. These two lines used to read
    //
    //     expect(prod).not.toContain('localhost');
    //     expect(prod).not.toContain('ws://');
    //
    // and both are FALSE of the policy this product ships. `policy(false)`
    // passes `backendOrigins: []`, an argument the product never builds: the
    // real call is `buildCspPolicy(isDev, readBackendOriginsFromPrefs())`, and
    // that resolver always contributes at least the loopback pair for the
    // backend port and the rolling-memory alias -- eight origins on a fresh
    // install, six containing `localhost` and four beginning `ws://`. A test
    // asserting against an input nobody constructs proves nothing, and this
    // one had been standing in for audit finding ELEC-HIGH03.
    //
    // What the assertion was REACHING for is below, and it survives real
    // origins: the dev server's port is not in a packaged policy. The
    // cleartext invariant that is genuinely true -- every http/ws origin in
    // connect-src is loopback -- is asserted in
    // `p0-1680-the-cleartext-connect-src.test.ts`, which builds the policy
    // from the real resolver and REFUSES an empty origin list. The risk
    // acceptance for the cleartext itself is docs/adr/0003-csp-risk-acceptances.md
    // anchor `p0-1680` (66A moved it there out of the untracked audit corpus,
    // so this pointer now resolves in a clone).
    const { DEV_SERVER_PORT } = await import('../constants');
    expect(dev, 'the dev policy must name the dev server').toContain(`:${DEV_SERVER_PORT}`);
    expect(prod, 'a packaged build must not be able to reach the dev server').not.toContain(
      `:${DEV_SERVER_PORT}`,
    );
  });

  it('production script-src does not allow WebAssembly compilation', async () => {
    const prod = await policy(false);
    expect(directive(prod, 'script-src')).not.toContain('wasm-unsafe-eval');
  });
});

// ---------------------------------------------------------------------------
// 2. isSafeExternalUrl — the gate on shell.openExternal.
// ---------------------------------------------------------------------------

describe('isSafeExternalUrl (P4-23)', () => {
  it('refuses every scheme that hands the OS something to execute', async () => {
    const { isSafeExternalUrl } = await import('../window');
    for (const url of [
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'ms-msdt:/id PCWDiagnostic',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'smb://attacker/share/payload.exe',
      'http://plain-http.example.com/',
      'not a url at all',
      '',
    ]) {
      expect(isSafeExternalUrl(url), `${url} must not be handed to the OS`).toBe(false);
    }
  });

  it('permits https, which is the point of having the gate', async () => {
    // The positive control. Without it, `return false` passes every assertion
    // above and silently breaks every documentation link in the app.
    const { isSafeExternalUrl } = await import('../window');
    expect(isSafeExternalUrl('https://rigrun.dev/docs')).toBe(true);
    expect(isSafeExternalUrl('https://github.com/thornveil-ai/rigrun')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3 & 4. The handlers registered by createMainWindow, INVOKED.
// ---------------------------------------------------------------------------

describe('window handlers (P4-23)', () => {
  beforeEach(async () => {
    captured.permissionHandler = null;
    captured.permissionCheckHandler = null;
    captured.windowOpenHandler = null;
    captured.willNavigate = null;
    captured.openedExternally = [];
    shellOpenExternal.mockClear();
    const { createMainWindow } = await import('../window');
    createMainWindow();
  });

  it('setPermissionRequestHandler denies device access and allows clipboard write', () => {
    const handler = captured.permissionHandler;
    if (!handler) throw new Error('createMainWindow registered no permission handler');

    const answer = (permission: string, details?: unknown): boolean => {
      let granted: boolean | undefined;
      handler(
        {},
        permission,
        (g) => {
          granted = g;
        },
        details,
      );
      if (granted === undefined) {
        throw new Error(`the permission handler never called its callback for ${permission}`);
      }
      return granted;
    };

    // The denials. A handler that forgot to call back at all would hang the
    // request forever, which is why `answer` throws rather than defaulting.
    for (const p of [
      'media',
      'geolocation',
      'notifications',
      'midi',
      'midiSysex',
      'pointerLock',
      'fullscreen',
      'openExternal',
      'some-permission-chromium-adds-next-year',
    ]) {
      expect(answer(p), `${p} must be denied`).toBe(false);
    }

    // `media` with no details is still denied above -- an unknown request is
    // not an audio request. FINISH.md P3-74 opened the AUDIO case and nothing
    // else; the microphone test below covers the narrow grant, and the camera,
    // which stays refused by the same branch that opened it.

    // The one allowance, and the reason it exists: the code-block copy button.
    // This is the positive control — a handler that denied everything would
    // pass every line above while breaking a visible feature.
    expect(answer('clipboard-sanitized-write')).toBe(true);
  });

  // FINISH.md P3-74, blocker 1 of the four ADR 0002's CORRECTION names.
  //
  // The handler returned callback(false) for EVERY permission except the
  // clipboard one, so getUserMedia was refused inside the packaged app before
  // any OS consent dialog appeared. Voice could not have worked however
  // perfectly the backend were configured, and that was invisible only because
  // the microphone button never rendered.
  //
  // The grant is narrow on both axes, and BOTH are asserted -- a test that only
  // checked "audio is allowed" would pass just as happily against a handler
  // that had opened the camera and every remote origin with it.
  it('grants the microphone to in-app content, audio only, and nothing else', () => {
    const handler = captured.permissionHandler;
    const check = captured.permissionCheckHandler;
    if (!handler) throw new Error('createMainWindow registered no permission handler');
    if (!check) throw new Error('createMainWindow registered no permission CHECK handler');

    const answer = (permission: string, details?: unknown): boolean => {
      let granted: boolean | undefined;
      handler(
        {},
        permission,
        (g) => {
          granted = g;
        },
        details,
      );
      if (granted === undefined) throw new Error('the handler never called back');
      return granted;
    };

    const APP = 'app://localhost/index.html';

    // THE GRANT: audio, from our own content.
    expect(
      answer('media', { mediaTypes: ['audio'], requestingUrl: APP }),
      'the microphone must be reachable or voice input cannot work at all',
    ).toBe(true);

    // THE CAMERA, refused by the same branch.
    expect(answer('media', { mediaTypes: ['video'], requestingUrl: APP })).toBe(false);
    expect(answer('media', { mediaTypes: ['audio', 'video'], requestingUrl: APP })).toBe(false);

    // A FOREIGN ORIGIN does not inherit the microphone.
    expect(answer('media', { mediaTypes: ['audio'], requestingUrl: 'https://example.com/' })).toBe(
      false,
    );
    expect(answer('media', { mediaTypes: ['audio'], requestingUrl: 'file:///C:/evil.html' })).toBe(
      false,
    );

    // AN UNKNOWN REQUEST is not an audio request.
    expect(answer('media', { requestingUrl: APP })).toBe(false);
    expect(answer('media', { mediaTypes: [], requestingUrl: APP })).toBe(false);
    expect(answer('media', { mediaTypes: ['audio'] })).toBe(false);

    // THE CHECK HANDLER AGREES WITH THE REQUEST HANDLER. Chromium runs a
    // synchronous check for navigator.permissions.query and for cached
    // decisions, and Electron's default for it is ALLOW -- so leaving it unset
    // would have the two gates disagree, with the check path reporting the
    // camera as available while the request path refuses it. Note the
    // different spelling: the check handler passes `mediaType`, singular.
    expect(check({}, 'media', APP, { mediaType: 'audio' })).toBe(true);
    expect(check({}, 'media', APP, { mediaType: 'video' })).toBe(false);
    expect(check({}, 'media', 'https://example.com', { mediaType: 'audio' })).toBe(false);
    expect(check({}, 'geolocation', APP, {})).toBe(false);
  });

  it('setWindowOpenHandler denies the popup and only forwards https', () => {
    const handler = captured.windowOpenHandler;
    if (!handler) throw new Error('createMainWindow registered no window-open handler');

    // An unsafe URL: denied AND not handed to the OS.
    expect(handler({ url: 'file:///C:/evil.html' }).action).toBe('deny');
    expect(captured.openedExternally).toEqual([]);

    // A safe URL: still denied as an in-app popup, but forwarded to the
    // browser. Both halves matter — returning 'allow' would open a
    // preload-bearing window on a remote origin.
    expect(handler({ url: 'https://rigrun.dev/docs' }).action).toBe('deny');
    expect(captured.openedExternally).toEqual(['https://rigrun.dev/docs']);
  });

  it('will-navigate blocks and forwards on exactly the same rule', () => {
    const handler = captured.willNavigate;
    if (!handler) throw new Error('createMainWindow registered no will-navigate handler');

    // An allowed in-app navigation proceeds: preventDefault is NOT called.
    let prevented = false;
    handler({ preventDefault: () => (prevented = true) }, 'app://localhost/index.html');
    expect(prevented, 'an app:// navigation must be allowed to proceed').toBe(false);
    expect(captured.openedExternally).toEqual([]);

    // A remote https URL is blocked in-app and opened in the browser.
    prevented = false;
    handler({ preventDefault: () => (prevented = true) }, 'https://rigrun.dev/docs');
    expect(prevented).toBe(true);
    expect(captured.openedExternally).toEqual(['https://rigrun.dev/docs']);

    // A file: URL is blocked and NOT handed to the OS. This is P0-96's
    // mechanism and F-17's together: the navigation would have carried the
    // preload, and openExternal would have launched whatever it pointed at.
    prevented = false;
    captured.openedExternally = [];
    handler({ preventDefault: () => (prevented = true) }, 'file:///C:/Windows/System32/calc.exe');
    expect(prevented).toBe(true);
    expect(captured.openedExternally).toEqual([]);
  });

  it('M8: blocks shell.openExternal from window-open and will-navigate when Air-gapped mode is on', async () => {
    const { recordServerAirGapped } = await import('../egress-policy');
    const openWork =
      'https://github.com/thornveil-ai/rigrun/blob/main/docs/OPEN-WORK.md#open-work-7-elite-pool-training';
    try {
      recordServerAirGapped({ air_gapped: true });
      const winOpen = captured.windowOpenHandler!;
      expect(winOpen({ url: openWork }).action).toBe('deny');
      expect(captured.openedExternally).toEqual([]);

      let prevented = false;
      const nav = captured.willNavigate!;
      nav({ preventDefault: () => (prevented = true) }, openWork);
      expect(prevented).toBe(true);
      expect(captured.openedExternally).toEqual([]);
    } finally {
      recordServerAirGapped({ air_gapped: false });
    }
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

async function policy(isDev: boolean, backendOrigins: string[] = []): Promise<string> {
  const { buildCspPolicy } = await import('../window');
  return buildCspPolicy(isDev, backendOrigins);
}

/**
 * Pull one directive's value out of a CSP string.
 *
 * Throws when the directive is absent rather than returning '', because ''
 * would make `expect(...).not.toContain('*')` pass for a directive that does
 * not exist at all — a missing directive falls back to default-src and is a
 * real weakening, not a pass.
 */
function directive(csp: string, name: string): string {
  const found = csp
    .split(';')
    .map((d) => d.trim())
    .find((d) => d === name || d.startsWith(name + ' '));
  if (found === undefined) {
    throw new Error(`CSP has no ${name} directive; it would fall back to default-src.\nCSP: ${csp}`);
  }
  return found.slice(name.length).trim();
}
