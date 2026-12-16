// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { BrowserWindow, ipcMain, session, shell, app, screen } from 'electron';
import Store from 'electron-store';
import log from 'electron-log';
import path from 'path';
import { DEV_SERVER_PORT, getBackendBaseUrl, getRollingAliasPort } from './constants';
import { attachContextMenu } from './context-menu';
import { isAirGapped } from './egress-policy';
import { readPreferenceSafe } from './ipc/preferences';

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized: boolean;
}

const DEFAULT_WINDOW_STATE: WindowState = {
  width: 1200,
  height: 800,
  isMaximized: false,
};

/**
 * Window-state store.
 *
 * Constructed defensively: `electron-store` parses the backing JSON eagerly
 * inside its constructor, so a corrupt `window-state.json` throws at MODULE
 * LOAD and takes the whole app down with "App threw an error during load"
 * before any window exists. Observed for real with a UTF-8 BOM on the file
 * (`Unexpected token '﻿'`) — anything that writes it with a BOM, a   (allow-bytes: U+FEFF -- the quoted error text IS a BOM)
 * partial write from a hard power-off, or a half-synced file will brick a
 * launch.
 *
 * Remembering window geometry is a convenience. It must never be able to
 * prevent the app from starting, so a failed load resets to defaults and
 * carries on.
 */
function createStateStore(): Store<{ windowState: WindowState }> {
  const options = {
    name: 'window-state',
    defaults: { windowState: DEFAULT_WINDOW_STATE },
  };
  try {
    return new Store<{ windowState: WindowState }>(options);
  } catch (err) {
    log.warn(
      `window-state store unreadable (${(err as Error).message}); resetting to defaults`
    );
    // `clearInvalidConfig` makes conf discard and rewrite a file it cannot
    // parse instead of throwing.
    try {
      return new Store<{ windowState: WindowState }>({ ...options, clearInvalidConfig: true });
    } catch (err2) {
      log.error(
        `window-state store could not be recreated (${(err2 as Error).message}); ` +
          'delete window-state.json to restore persistence'
      );
      // Last resort: an in-memory shim so geometry is simply not persisted
      // this session. Never fatal.
      const mem = { windowState: DEFAULT_WINDOW_STATE };
      return {
        get: (k: string, d: unknown) => (mem as Record<string, unknown>)[k] ?? d,
        set: (k: string, v: unknown) => {
          (mem as Record<string, unknown>)[k] = v;
        },
      } as unknown as Store<{ windowState: WindowState }>;
    }
  }
}

const stateStore = createStateStore();

/** The part of a display a window may legitimately occupy. */
interface WorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * How much of the window must land on a real display for the saved position
 * to be honoured. Not 'fully visible' -- a user who deliberately parks a
 * window half off the edge is not making a mistake, and a restore that
 * silently re-centres it is its own defect. This is the smaller question:
 * can they SEE enough to grab it.
 */
const MIN_VISIBLE_X = 120;
const MIN_VISIBLE_Y = 40;

/**
 * FINISH.md P3-1898 -- restored geometry is validated against the machine it
 * is restored ONTO.
 *
 * `createStateStore` above was already hardened for this file against a BOM, a
 * torn write and unparseable config -- but only against a PARSE failure. Valid
 * JSON naming a monitor that is no longer plugged in is semantically wrong and
 * parses perfectly, and it opens the window off-screen, which to a user is
 * indistinguishable from the app not starting. `screen` was imported nowhere in
 * electron/main; `getAllDisplays` appeared once in the whole tree, as a MOCK in
 * shell-security-controls.test.ts -- a test double for a call that did not exist.
 *
 * Pure and exported so it can be tested without an Electron window.
 */
export function windowStateOnDisplays(
  state: WindowState,
  displays: { workArea: WorkArea }[]
): WindowState {
  // No displays means `screen` could not answer, not that the window is
  // off-screen. Refusing to restore on an unanswerable question would make
  // every launch forget its geometry the moment this call started throwing.
  if (!displays || displays.length === 0) return state;

  const areas = displays
    .map((d) => d && d.workArea)
    .filter(
      (a): a is WorkArea =>
        !!a && [a.x, a.y, a.width, a.height].every((n) => typeof n === 'number' && isFinite(n))
    );
  if (areas.length === 0) return state;

  const widest = Math.max(...areas.map((a) => a.width));
  const tallest = Math.max(...areas.map((a) => a.height));
  const out: WindowState = {
    ...state,
    width: Math.max(1, Math.min(state.width, widest)),
    height: Math.max(1, Math.min(state.height, tallest)),
  };

  if (typeof state.x !== 'number' || typeof state.y !== 'number') {
    // Nothing saved, or a half-written record. Electron centres it.
    delete out.x;
    delete out.y;
    return out;
  }

  const visible = areas.some((a) => {
    const overlapX =
      Math.min(state.x! + out.width, a.x + a.width) - Math.max(state.x!, a.x);
    const overlapY =
      Math.min(state.y! + out.height, a.y + a.height) - Math.max(state.y!, a.y);
    return overlapX >= MIN_VISIBLE_X && overlapY >= MIN_VISIBLE_Y;
  });
  if (visible) return out;

  log.warn(
    `saved window position (${state.x},${state.y}) is on no connected display; ` +
      'opening centred instead'
  );
  delete out.x;
  delete out.y;
  return out;
}

/** `screen` throws before the app is ready; geometry is never worth a crash. */
function connectedDisplays(): { workArea: WorkArea }[] {
  try {
    return (screen.getAllDisplays() ?? []) as { workArea: WorkArea }[];
  } catch (err) {
    log.warn(`could not enumerate displays (${(err as Error).message})`);
    return [];
  }
}

export function getWindowState(): WindowState {
  return windowStateOnDisplays(
    stateStore.get('windowState', DEFAULT_WINDOW_STATE),
    connectedDisplays()
  );
}

function saveWindowState(win: BrowserWindow): void {
  const isMaximized = win.isMaximized();
  const bounds = win.getBounds();

  stateStore.set('windowState', {
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    isMaximized,
  });
}

/**
 * F-17/F-18: Validate URLs before passing to shell.openExternal
 * to prevent RCE via malicious protocols (e.g., file://, javascript:, custom://).
 * Only HTTPS URLs are considered safe for external navigation.
 *
 * FINISH.md P4-23: exported so the rule can be exercised without constructing
 * a BrowserWindow. It gates shell.openExternal from BOTH will-navigate and
 * setWindowOpenHandler, so a regression here hands an arbitrary URL to the
 * operating system -- and until P4-23 nothing in the tree called it.
 */
export function isSafeExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * May this URL be navigated to INSIDE the app window, keeping the preload and
 * the whole IPC surface?
 *
 * FINISH.md P0-96(3): `file:` used to be on this list. A `file:` navigation
 * keeps the SAME webContents, so the preload stays injected and
 * `assertTrustedSender()` still passes — a `file:` origin would hold every IPC
 * channel the renderer has. Nothing in this app loads over `file:`: dev goes to
 * `http://localhost:DEV_SERVER_PORT` and production to
 * `app://localhost/index.html` (see loadURL below). The allowance bought
 * nothing and cost the trust boundary.
 *
 * Exported so the rule can be tested without constructing a BrowserWindow.
 */
export function isAllowedInAppNavigation(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'app:') return true;
    // The dev server is plain http; requiring a scheme here stops a
    // host-only match from admitting e.g. ftp://localhost:3456.
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return (
      parsed.host === `localhost:${DEV_SERVER_PORT}` ||
      parsed.host === `127.0.0.1:${DEV_SERVER_PORT}`
    );
  } catch {
    // Unparseable URL — never navigate to it.
    return false;
  }
}

/**
 * Extract http/https origins (scheme://host:port) from the configured
 * backend URL preference. Returns the HTTP origin and its WebSocket
 * counterpart so streaming connections also pass CSP. Always returns
 * at least the default loopback backend so local mode works before any
 * pref is written.
 */
export function readBackendOriginsFromPrefs(): string[] {
  // FINISH.md P0-1680: EXPORTED so a test can build the policy the PRODUCT
  // builds. `createMainWindow` calls `buildCspPolicy(isDev,
  // readBackendOriginsFromPrefs())`, and the only CSP test that existed called
  // `buildCspPolicy(false, [])` -- an argument this function never returns,
  // because it always adds at least the loopback pair. Two of that test's
  // assertions (`not.toContain('localhost')`, `not.toContain('ws://')`) were
  // therefore true of a policy the product never ships and FALSE of the one it
  // does. A test whose subject is an input nobody constructs proves nothing.
  // FINISH.md P0-205. This set was eight string literals naming 8787 and 8096.
  //
  // Both numbers move. electron/main/backend-port.ts relocates the backend to
  // 8800-8809 when 8787 is taken, and RIGRUN_ROLLING_MEMORY_PORT relocates the
  // alias — which startBackend() resolves, probes and now publishes through
  // getRollingAliasPort(). A literal cannot follow either, and the CSP is the
  // one place where being wrong FAILS CLOSED: lib/api.ts routes chat to the
  // port the server reported, and a connect-src naming the old one blocks it
  // with a console violation and no sentence anyone reads.
  //
  // Derived instead from the two resolvers. Both loopback spellings are kept
  // because CSP treats `localhost` and `127.0.0.1` as different origins and
  // either may be what the preference or the resolver produced.
  const aliasPort = getRollingAliasPort();
  const origins = new Set<string>();
  const addLoopbackPair = (port: number | string): void => {
    for (const host of ['localhost', '127.0.0.1']) {
      origins.add(`http://${host}:${port}`);
      origins.add(`ws://${host}:${port}`);
    }
  };
  // The backend this process actually started (see setBackendBaseUrl, rewritten
  // by index.ts from the port startBackend() reported), plus its loopback twin.
  let backendPort: string | null = null;
  try {
    backendPort = new URL(getBackendBaseUrl()).port || null;
  } catch {
    // getBackendBaseUrl() is unparseable only if RIGRUN_SERVER_URL is garbage;
    // addOrigin below still gets its chance, and the alias pair still lands.
  }
  if (backendPort) addLoopbackPair(backendPort);
  // Rolling Memory alias — always allowed so 'auto' mode on a local backend
  // works without CSP rewiring, at the port the backend was told to bind.
  addLoopbackPair(aliasPort);
  const addOrigin = (rawUrl: string | null): void => {
    if (!rawUrl) return;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      const httpOrigin = `${parsed.protocol}//${parsed.host}`;
      const wsOrigin = `${parsed.protocol === 'https:' ? 'wss' : 'ws'}://${parsed.host}`;
      origins.add(httpOrigin);
      origins.add(wsOrigin);
    } catch {
      // invalid URL, ignore
    }
  };
  try {
    // The port the backend ACTUALLY got. When 8787 was taken, startBackend()
    // moved and index.ts rewrote backend_url — but only if safeStorage was
    // available. Adding the resolved origin directly means the CSP still
    // permits the real backend on a machine where the encrypted pref store
    // could not be written. (FINISH.md P5-24.)
    addOrigin(getBackendBaseUrl());
    const backendUrl = readPreferenceSafe('backend_url');
    addOrigin(backendUrl);
    // Rolling Memory v4 runs on its own port (default 8096). When mode is
    // 'auto' we derive from backend_url by swapping the port; when 'custom'
    // the user supplies an explicit URL. Either way the CSP must allow it.
    const rmMode = readPreferenceSafe('rolling_memory_mode') || 'auto';
    if (rmMode === 'custom') {
      addOrigin(readPreferenceSafe('rolling_memory_url'));
    } else if (rmMode === 'auto' && backendUrl) {
      try {
        const parsed = new URL(backendUrl);
        // FINISH.md P0-205. This read `parsed.port = '8096'` — the last
        // surviving instance of the exact expression P3-307 removed from
        // lib/api.ts and use-backend-status.ts. It survived because
        // wiring-gate.mjs RULE 8 proves an IPC field is READ somewhere, and
        // window.ts is main-process code with no IPC field to consume, so the
        // rule is structurally blind to it. That is why P0-205 ships a gate
        // that looks for the EXPRESSION rather than for a consumer.
        parsed.port = String(aliasPort);
        addOrigin(parsed.toString());
      } catch {
        // ignore malformed backend_url
      }
    }
  } catch {
    // ignore
  }
  return Array.from(origins);
}

/**
 * Build the full CSP policy string. connect-src is dynamic so Remote mode
 * (https://tailscale-host:4443) and Shared mode (http://lan:port) are
 * permitted without blanket-opening the policy.
 *
 * FINISH.md P4-23: exported for the same reason. This string is the whole of
 * the renderer content-security boundary, it is rebuilt at runtime whenever
 * the backend URL changes, and it had no test of any kind -- which is how the
 * blocked-images defect reached a shipped installer.
 */
export function buildCspPolicy(isDev: boolean, backendOrigins: string[]): string {
  const connectSrc = [
    "'self'",
    ...(isDev
      ? [
          `http://localhost:${DEV_SERVER_PORT}`,
          `ws://localhost:${DEV_SERVER_PORT}`,
        ]
      : ['app:']),
    ...backendOrigins,
  ].join(' ');

  if (isDev) {
    return (
      "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'; " +
      "style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; " +
      "font-src 'self' data:; " +
      `connect-src ${connectSrc}; ` +
      "media-src 'none'; " +
      "object-src 'none'; " +
      "frame-src 'none'; " +
      "base-uri 'self'; " +
      "form-action 'self';"
    );
  }

  // Production CSP.
  //
  // FINISH.md P0-269. 'unsafe-inline' on script-src and style-src is a
  // DELIBERATE allowance, and the risk acceptance for it is
  // `docs/adr/0003-csp-risk-acceptances.md`, section "'unsafe-inline' —
  // adjudicated on the merits" (anchor p0-269). READ THAT BEFORE CHANGING THIS
  // STRING; it carries the measurement, what each keyword actually costs, and
  // what would invalidate the acceptance.
  //
  // ref-absent: audit/V2_ELECTRON.md -- PROVENANCE, not an offer. 66A: this
  // instruction used to name that path, and for as long as it did, nobody who
  // had not written the acceptance could follow it.
  //
  // `rigrun-desktop/.gitignore:98` ignores the audit directory, and the corpus
  // is entry 3 of check-private-material.mjs's KEEP-PRIVATE manifest (FINISH.md
  // P0-279), so the acceptance existed on exactly one machine. It is a
  // first-party risk acceptance for a control that ships, not an audit finding,
  // so it moved to the tracked ADR above and a clone now has it. The audit
  // document keeps its own copy for that corpus's internal consistency; the ADR
  // is the published one, and it is the one this comment offers.
  //
  // This comment previously cited `ELEC-CSP01` and `ELEC-MED03`. **Neither said
  // what it was cited for.** ELEC-CSP01 appears nowhere in this repository at
  // all, and ELEC-MED03 is V2_TRIAGE.md:208 — window state restore lacking
  // display bounds validation, an unrelated finding. A control counted as
  // satisfied by the presence of a citation is P3-358's defect; the identifiers
  // are removed rather than renumbered, because inventing a third one is the
  // same mistake.
  //
  // The two halves are NOT the same finding and must not be recombined:
  //
  //   script-src  REQUIRED today. Dropping it blocks the 6 inline Next.js
  //               flight-payload scripts on the index page (28 across the 5
  //               exported pages, 13 distinct sha256) and the app stops at
  //               "Loading...". The old comment's "no server to mint nonces"
  //               is true but incomplete: CSP hashes need no server. They are
  //               the route, and they are a BUILD-SYSTEM change, because every
  //               payload embeds the per-build id and so every hash moves on
  //               every build.
  //   style-src   Required today for a much smaller reason, and CLOSEABLE.
  //               Hashes cannot help — they do not apply to style ATTRIBUTES
  //               without 'unsafe-hashes'. But the renderer's 2,357 runtime
  //               `style={{...}}` props are irrelevant here (React writes them
  //               through the CSSOM, which CSP does not govern); the entire
  //               obstacle is 43 `style=` attributes the static export writes
  //               into markup, 7 of them on the index page.
  //
  // Exfil risk is mitigated, partially, by the strict connect-src allowlist
  // built above — see the acceptance for the full residual-risk statement.
  //
  // AND THAT ALLOWLIST IS CLEARTEXT, DELIBERATELY. FINISH.md P0-1680.
  // `connect-src` carries `http://` and `ws://` to loopback and there is no
  // `upgrade-insecure-requests`. Both are decisions, not oversights, and
  // both are adjudicated in `docs/adr/0003-csp-risk-acceptances.md`, anchor
  // `p0-1680` (66A: same move as the P0-269 acceptance above):
  //
  //   loopback cleartext  ACCEPTED. It is the renderer half of the Go
  //                       server's own TLS posture (P0-5,
  //                       go-server/internal/server/tls.go), which decided
  //                       the same question the same way and keeps TLS one
  //                       environment variable away.
  //   upgrade-insecure-   REFUSED, on a measurement. In real Chromium it is
  //   requests            a NO-OP for 127.0.0.1 and localhost (already
  //                       potentially-trustworthy, so not upgraded) and it
  //                       BREAKS Shared mode, whose LAN origin it rewrites
  //                       to https:// for this same connect-src to block.
  //                       Re-run: node scripts/csp-uir-probe.mjs [--with-uir]
  //
  // The live residual is NOT loopback: `readBackendOriginsFromPrefs` admits
  // whatever `backend_url` holds, and Settings saves it with no scheme
  // check, so an `http://<lan-host>` backend is permitted in cleartext.
  // That belongs to the configuration validator, not here (P3-1950).
  return (
    "default-src 'self' app:; " +
    "script-src 'self' app: 'unsafe-inline'; " +
    "style-src 'self' app: 'unsafe-inline'; " +
    "img-src 'self' app: data: blob:; " +
    "font-src 'self' app: data:; " +
    `connect-src ${connectSrc}; ` +
    "media-src 'none'; " +
    "object-src 'none'; " +
    "frame-src 'none'; " +
    "base-uri 'self' app:; " +
    "form-action 'self' app:;"
  );
}

export function createMainWindow(): BrowserWindow {
  const state = getWindowState();
  const isDev = !app.isPackaged;

  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 800,
    minHeight: 600,
    title: 'RigRun AI Assistant',
    // The File / Edit / View / Help strip is hidden on Windows and Linux. The
    // menu still exists, so its shortcuts (Ctrl+N, Ctrl+B, Ctrl+, and the
    // rest) keep working, and pressing Alt shows the strip for anyone who
    // wants it. macOS is unaffected: its menu lives in the system bar.
    autoHideMenuBar: true,
    backgroundColor: '#1A1714', // Dark theme background
    show: false, // Show when ready
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
    },
  });

  // Show when ready to avoid flash
  win.once('ready-to-show', () => {
    if (state.isMaximized) {
      win.maximize();
    }
    win.show();
  });

  // NO `will-download` HANDLER, AND NO DOWNLOAD REACHES ONE. FINISH.md P0-160.
  //
  // This line used to read "PDF downloads are handled via IPC (file:savePdf)
  // -- no will-download needed". Both halves were false. `file:savePdf` had
  // zero renderer callers, and the renderer's only save path was
  // export-utils' downloadBlob(): URL.createObjectURL plus a synthetic
  // `<a download>` click. The packaged window loads from the custom `app://`
  // scheme, and a blob: URL minted against a custom scheme does not start a
  // download here: the click throws nothing, `will-download` never fires, and
  // no file appears. Export reported success for the entire life of the
  // feature because downloadBlob returned void and could not fail.
  //
  // The fix is NOT to add a `will-download` handler. A handler here would only
  // catch downloads Chromium already decided to start, and it never gets that
  // far. Saving goes through `file:saveFile` (electron/main/ipc/file.ts),
  // which owns the dialog, owns the write, and returns written/cancelled/
  // failed so the renderer cannot mistake silence for success.

  // Save window state on changes
  win.on('resize', () => saveWindowState(win));
  win.on('move', () => saveWindowState(win));
  win.on('close', () => saveWindowState(win));

  // F-14/F-15/F-16: Hardened CSP, dynamic connect-src.
  //
  // connect-src must include whatever backend the user configured during
  // onboarding. Three modes:
  //   local   — http://localhost:8787 (bundled Go backend on loopback)
  //   remote  — https://<operator>:<port> (e.g. Tailscale cert, 4443)
  //   shared  — http(s)://<lan-host>:<port>
  //
  // We build the policy from the current `backend_url` preference and
  // rebuild it whenever the pref changes (onboarding save, settings
  // change). The session webRequest handler reads `currentCspPolicy`
  // fresh on every request, so no reload is required after a change.

  const cspHandler = session.defaultSession.webRequest;
  let currentCspPolicy = buildCspPolicy(isDev, readBackendOriginsFromPrefs());

  cspHandler.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [currentCspPolicy],
      },
    });
  });

  // Listen for pref changes so CSP picks up new backend URLs immediately.
  // preferences.ts emits after every set — we intercept here rather than
  // add a new IPC channel to keep the renderer contract unchanged.
  ipcMain.on('rigrun:backend-url-changed', () => {
    currentCspPolicy = buildCspPolicy(isDev, readBackendOriginsFromPrefs());
    log.info('CSP rebuilt after backend URL change');
  });

  // Note: CSP meta tag injection is NOT needed in production because we use
  // the custom app:// protocol (registered as standard + secure), and
  // onHeadersReceived fires for it. The HTTP header path is sufficient.

  // Deny permissions by default (camera, geolocation, notifications, etc.).
  //
  // TWO are allowed, and nothing else:
  //
  //   clipboard-sanitized-write  the code-block "copy" button. Chromium's name
  //                              for the async clipboard writeText path;
  //                              "sanitized" means plain text only.
  //   media, AUDIO ONLY          the microphone, for voice input.
  //
  // FINISH.md P3-74, blocker 1 of the four ADR 0002's CORRECTION names. This
  // handler returned callback(false) for EVERY permission except the clipboard
  // one, so `getUserMedia` was refused inside the packaged app before any OS
  // consent dialog could appear. No amount of backend wiring reaches past it:
  // whisper could have been configured perfectly and the microphone would still
  // have rejected with NotAllowedError on every click. It was invisible only
  // because the voice button never rendered.
  //
  // WHY THIS IS NOT A LOOSENING OF THE DEFAULT-DENY POSTURE. The grant is
  // narrowed on both axes that matter:
  //
  //   - mediaTypes must contain 'audio' and must NOT contain 'video'. A camera
  //     request is refused by the same branch that allows the microphone, so
  //     "voice input works" never silently becomes "the webcam works".
  //   - the request must come from content this app is allowed to be showing,
  //     checked with isAllowedInAppNavigation -- the same predicate that
  //     governs will-navigate. Remote content that somehow got loaded does not
  //     inherit the microphone.
  //
  // Everything else still falls through to callback(false), including
  // permissions Chromium has not invented yet.
  //
  // The two handlers describe the media type DIFFERENTLY -- the request handler
  // passes `mediaTypes: ('audio'|'video')[]`, the check handler passes
  // `mediaType: 'audio'|'video'|'unknown'` -- so both spellings are normalised
  // here rather than each caller guessing. Reading only one of them would deny
  // on the other path while looking like it was checking something.
  const permissionAllowsMicrophone = (
    permission: string,
    details?: { mediaTypes?: string[]; mediaType?: string; requestingUrl?: string },
  ): boolean => {
    if (permission !== 'media') return false;

    // No media type at all is not "audio" -- it is an unknown request, and an
    // unknown is denied.
    const mediaTypes = Array.isArray(details?.mediaTypes)
      ? details.mediaTypes
      : details?.mediaType
        ? [details.mediaType]
        : [];
    if (mediaTypes.length === 0) return false;
    if (mediaTypes.includes('video')) return false;
    if (!mediaTypes.includes('audio')) return false;

    // A request with no URL is not trusted; there is nothing to check it
    // against.
    const url = details?.requestingUrl;
    if (!url) return false;
    return isAllowedInAppNavigation(url);
  };

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    if (permission === 'clipboard-sanitized-write') {
      callback(true);
      return;
    }
    if (permissionAllowsMicrophone(permission, details as { mediaTypes?: string[]; requestingUrl?: string })) {
      log.info('Microphone access granted to in-app content (audio only)');
      callback(true);
      return;
    }
    callback(false);
  });

  // The REQUEST handler above is not the only gate. Chromium also runs a
  // synchronous CHECK -- for navigator.permissions.query, and for getUserMedia
  // when a decision is already cached -- and Electron's default for that check
  // is to allow. Leaving it unset would mean the two gates disagree: the
  // request path denies the camera and the check path says it is available.
  // Same predicate, same answer, both directions.
  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) => {
    if (permission === 'clipboard-sanitized-write') return true;
    return permissionAllowsMicrophone(permission, {
      mediaType: (details as { mediaType?: string } | undefined)?.mediaType,
      requestingUrl: requestingOrigin,
    });
  });

  // Block navigation to external URLs
  win.webContents.on('will-navigate', (event, url) => {
    if (isAllowedInAppNavigation(url)) return;

    event.preventDefault();
    log.warn(`Blocked navigation to: ${url}`);
    // M8: Never hand external URLs to the OS browser while Air-gapped mode is on.
    if (isAirGapped()) {
      log.warn(`Blocked external browser launch while air-gapped: ${url}`);
      return;
    }
    // F-17: Only open safe HTTPS URLs externally
    if (isSafeExternalUrl(url)) {
      shell.openExternal(url);
    } else {
      log.warn(`Blocked unsafe external URL: ${url}`);
    }
  });

  // Block new windows, open in default browser instead
  // F-18: Only open safe HTTPS URLs externally; M8: refuse while air-gapped.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAirGapped()) {
      log.warn(`Blocked external browser launch while air-gapped: ${url}`);
    } else if (isSafeExternalUrl(url)) {
      shell.openExternal(url);
    } else {
      log.warn(`Blocked unsafe window open URL: ${url}`);
    }
    return { action: 'deny' };
  });

  // Load the renderer
  if (isDev) {
    win.loadURL(`http://localhost:${DEV_SERVER_PORT}`);
    // DevTools is opt-in via RIGRUN_DEVTOOLS=1 rather than automatic.
    //
    // `mode: 'detach'` makes DevTools a SEPARATE top-level window, and it
    // frequently wins the race to become the process's "main" window. Any
    // tooling that places windows by grabbing the first Electron window
    // handle (window managers, layout scripts, screenshot harnesses) parks
    // the inspector where the app should be and leaves the real UI floating
    // at its saved bounds. Unconditionally opening it also costs a second
    // or two of renderer startup on every launch for something most dev
    // sessions never look at.
    if (process.env.RIGRUN_DEVTOOLS === '1') {
      win.webContents.openDevTools({ mode: 'detach' });
    }
  } else {
    // Production: use custom app:// protocol so absolute asset paths
    // (/_next/static/...) resolve correctly against the out/ directory.
    win.loadURL('app://localhost/index.html');

    // Disable DevTools in production to prevent renderer inspection/injection.
    win.webContents.on('devtools-opened', () => {
      win.webContents.closeDevTools();
    });
  }

  // Right-click menu. Electron provides none by default, so without this the
  // app has no copy/paste/select-all on right-click at all. Attached after
  // load wiring so it applies to both the dev URL and the packaged app://
  // protocol.
  attachContextMenu(win);

  return win;
}
