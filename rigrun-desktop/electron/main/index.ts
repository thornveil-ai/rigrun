// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { app, BrowserWindow, dialog, ipcMain, protocol, net } from 'electron';

// ---------------------------------------------------------------------------
// Crash reporting: not initialised, and not one environment variable away.
// ---------------------------------------------------------------------------
//
// FINISH.md P0-98. This file used to open with an unconditional
//
//     Sentry.init({ dsn: process.env.SENTRY_DSN || '', ... })
//
// read at LAUNCH. Setting one environment variable therefore turned crash
// reporting on in an already-shipped, already-signed binary: no rebuild, no
// consent prompt, no indication in the UI, and no toggle anywhere in the app
// to turn it off again. The comment above it said "effectively disabled",
// which is true of an empty DSN and is not the claim the product makes: the
// Privacy FAQ renders "crash reporting is built in and stays inert because no
// RigRun build configures anywhere to report to", and About renders "Zero
// telemetry, zero tracking / None". Those are unconditional sentences about
// something that was conditional on the process environment.
//
// The renderer half is safe for a different reason and is left alone:
// lib/sentry.ts reads NEXT_PUBLIC_SENTRY_DSN, which Next inlines at BUILD
// time, so a shipped bundle cannot acquire one from its environment.
//
// There is no consent surface in this product. So there is no consent, so
// crash reporting does not initialise, and the import goes with it: an init
// with an empty DSN still installs process-wide crash handlers, which is a
// capability the user has not agreed to even when it sends nothing.
//
// If crash reporting is ever built, this is the one place that changes, and it
// gates on the recorded consent. A DSN is a destination, never a permission.

import log from 'electron-log';
import inspector from 'node:inspector';
import path from 'path';
import { createMainWindow } from './window';
import { createTray, destroyTray } from './tray';
import { createAppMenu } from './menu';
import { registerIpcHandlers } from './ipc';
import {
  readPreferenceSafe as readPreferenceSafeSync,
  bootstrapPreferencesFromEnv,
  writePreferenceSafe,
} from './ipc/preferences';
const readPreferenceSafe = async (k: string): Promise<string | null> => readPreferenceSafeSync(k);
import { registerDeepLinkProtocol, handleDeepLink } from './deeplink';
import { setupAutoUpdater } from './updater';
import {
  startBackendReadinessWatch,
  stopBackendReadinessWatch,
  onBackendReadiness,
  declareBackendNotStarted,
  declareBackendExited,
} from './backend-readiness';
import { watchLocalCredential } from './local-credential-watch';
import { setReadinessTarget } from './ipc/readiness';
import { setAuthPushTarget } from './ipc/auth';
import {
  startBackend,
  stopBackend,
  stopBackendGracefully,
  onStartupNotice,
  raiseStartupNotice,
  isBackendRunning,
  onBackendRestarted,
  type BackendStartResult,
} from './backend-process';
import { describeLocalCredentialFailure, loadLocalCredential } from './local-credential';
import { startPyros, stopPyros, isPyrosBundled } from './pyros-process';
import { ensureOllamaRunning, stopOllama } from './ollama-manager';
import { installGracefulQuitHandlers, configureSafeConsoleTransport } from './quit-lifecycle';
import { setTrustedMainWindow } from './ipc/security';
import { setupCertificatePinning } from './cert-pinning';
import {
  APP_PROTOCOL,
  getBackendBaseUrl,
  setBackendBaseUrl,
} from './constants';

// Register custom app:// protocol for production static file serving.
// Must be called before app.whenReady().
/**
 * Say how old the bundled server binary is, relative to the Go sources it was
 * built from. Dev only -- FINISH.md [[P3-201]].
 *
 * Three outcomes, never two: FRESH, STALE with the newest source named, and
 * NOT CHECKED when there is no `go-server/` or no bundle to compare. The third
 * is not a pass -- a silent launch over an unread tree is what this exists to
 * stop -- so it is logged in the same voice as the other two.
 */
async function reportBundledBackendAge(): Promise<void> {
  try {
    const { statSync, readdirSync } = await import('node:fs');
    const repoRoot = path.resolve(app.getAppPath(), '..');
    const bundle = path.join(app.getAppPath(), 'resources', 'backend');
    const goRoot = path.join(repoRoot, 'go-server');

    const binaries = readdirSync(bundle).filter((f) => f.startsWith('rigrun-server'));
    if (binaries.length === 0) {
      log.info('Bundled backend: freshness NOT checked - no rigrun-server binary in resources/backend');
      return;
    }
    const builtAt = Math.max(
      ...binaries.map((f) => statSync(path.join(bundle, f)).mtimeMs),
    );

    let newest = 0;
    let newestPath = '';
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === 'vendor' || e.name === 'testdata' || e.name.startsWith('.')) continue;
          walk(p);
        } else if (e.name.endsWith('.go') && !e.name.endsWith('_test.go')) {
          const m = statSync(p).mtimeMs;
          if (m > newest) { newest = m; newestPath = p; }
        }
      }
    };
    walk(goRoot);

    if (newest === 0) {
      log.info('Bundled backend: freshness NOT checked - no go-server sources beside this checkout');
      return;
    }
    if (newest > builtAt) {
      log.warn(
        `Bundled backend is STALE: built ${new Date(builtAt).toISOString()}, newest Go source `
          + `${new Date(newest).toISOString()} (${newestPath}). This dev session is running a `
          + 'server older than the sources beside it. Rebuild with npm run build:backend:win '
          + '(or :mac / :linux).',
      );
    } else {
      log.info(`Bundled backend is FRESH: built ${new Date(builtAt).toISOString()}`);
    }
  } catch (err) {
    log.info('Bundled backend: freshness NOT checked -', err);
  }
}

if (app.isPackaged) {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'app',
      privileges: {
        secure: true,
        standard: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
}

// Configure logging
log.transports.file.level = 'info';
log.transports.console.level = 'debug';
configureSafeConsoleTransport(log.transports.console);
log.info('RigRun Desktop starting...');

let mainWindow: BrowserWindow | null = null;

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  log.info('Another instance is running, quitting');
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    if (mainWindow) {
      // FINISH.md P3-111 (2). `restore()` un-minimises and `focus()` raises, and
      // NEITHER un-hides. This app hides to the tray, so relaunching the shortcut
      // while it was tray-hidden focused an INVISIBLE window: the second instance
      // exited, nothing appeared, and the user's only remaining affordance was the
      // tray icon they had just failed to notice. `deeplink.ts` gets this right
      // three lines away, which is how it was found.
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();

      // Handle deep link from second instance
      const deepLinkUrl = commandLine.find((arg) => arg.startsWith(`${APP_PROTOCOL}://`));
      if (deepLinkUrl) {
        handleDeepLink(mainWindow, deepLinkUrl);
      }
    }
  });

  app.whenReady().then(async () => {
    try {
      log.info('App ready');

      // FINISH.md [[P3-201]] (1). THE BUNDLED BACKEND IS STALE IN DEV AND
      // NOTHING SAYS SO.
      //
      // A live run logged `A/B test manager initialized` from a binary built
      // before A/B testing was deleted from the source. `scripts/check-backend.mjs`
      // ([[P0-75]]) detects exactly this and is wired only into `dist:*`, so the
      // one path that never runs it is the one a developer uses all day.
      // Measured at wave 71: the gate reports STALE at HEAD with 72 non-test Go
      // files newer than the bundle.
      //
      // A WARNING, NOT A GATE, and that is measured rather than cautious: the
      // gate exits 1 today, so wiring it into `npm run dev` would stop every
      // frontend developer from starting the app over a backend they are not
      // changing. A dev launch that refuses to start is a worse product than a
      // dev launch that says what it is running.
      //
      // Packaged builds are not checked here: `dist:*` already ran the gate for
      // real, and a packaged tree has no `go-server/` to compare against, so the
      // answer would be "could not check" on every user's machine.
      if (!app.isPackaged) {
        void reportBundledBackendAge();
      }

      // Register app:// protocol handler — serves static files from out/
      // Uses app.getAppPath() (not __dirname) so path resolves correctly
      // whether the app is packed in an asar archive or not.
      if (app.isPackaged) {
        const outDir = path.resolve(app.getAppPath(), 'out');
        protocol.handle('app', (req) => {
          const url = new URL(req.url);
          let filePath = decodeURIComponent(url.pathname);
          // Default to index.html
          if (filePath === '/' || filePath === '') filePath = '/index.html';
          // DUMB-USER A3: /c/{id} is a client-side virtual route — the static
          // export has no file for it (dynamic segments can't be exported).
          // Serve the SPA shell; the renderer's URL sync loads the conversation.
          if (filePath === '/c' || filePath.startsWith('/c/')) {
            filePath = '/index.html';
          }
          // Trailing slash → serve index.html inside that directory
          if (filePath.endsWith('/')) filePath += 'index.html';
          // Sub-routes without extension (e.g. /chat) → /chat/index.html
          if (!filePath.endsWith('/') && !path.extname(filePath)) {
            filePath = filePath + '/index.html';
          }
          const fullPath = path.resolve(outDir, filePath.slice(1)); // strip leading /
          // Path traversal containment — block requests that escape outDir
          if (!fullPath.startsWith(outDir + path.sep) && fullPath !== outDir) {
            log.warn(`Blocked path traversal attempt: ${req.url}`);
            return new Response('Forbidden', { status: 403 });
          }
          return net.fetch('file://' + fullPath);
        });
        log.info('Registered app:// protocol handler');
      }

      // Register custom protocol for deep links
      registerDeepLinkProtocol();

      // Register all IPC handlers before creating windows
      registerIpcHandlers();

      // Seed encrypted preferences from RIGRUN_SERVER_URL / _BACKEND_BEARER_TOKEN
      // / _BACKEND_MODE env vars if set. Safe no-op when prefs already
      // populated. RIGRUN_SERVER_URL, not RIGRUN_BACKEND_URL — see P5-26(1).
      bootstrapPreferencesFromEnv();

      // NET-F02: Set up certificate pinning before any network request.
      //
      // ORDER IS LOAD-BEARING (FINISH.md P0-95). This reads the `cert_pins`
      // encrypted preference, so it must run after app.whenReady() — which is
      // what makes safeStorage usable — AND after bootstrapPreferencesFromEnv(),
      // which is what seeds that preference from RIGRUN_CERT_PINS on a first
      // run. It used to sit above both of those, and before that the pin set
      // was computed at module-require time, so the preference branch could
      // not return a pin on any launch on any platform.
      //
      // Still ahead of everything that touches the network: the backend spawn,
      // the health probe, window creation and the auto-updater are all below.
      setupCertificatePinning();

      // Set when the bundled backend could not be started at all (no free
      // port, or an unusable RIGRUN_BACKEND_PORT). Used to skip a pointless
      // 30-second health wait so the window appears immediately instead.
      let localBackendFailed = false;
      // FINISH.md P3-279. Hoisted out of the `if (serverEnabled)` block below so
      // the readiness declaration further down can forward the resolver's own
      // account of the failure instead of inventing a generic one. Null means
      // startBackend() was never called (remote/shared mode, or the server
      // component switched off), which is not a failure and has no detail.
      let backendStart: BackendStartResult | null = null;

      // Resolve backend mode from encrypted preferences. Three modes:
      //   'local'  — spawn the bundled rigrun-server on loopback, start Ollama
      //   'remote' — connect to operator-owned server (e.g. https://server:4443)
      //   'shared' — connect to a pre-existing server on the LAN (no spawn)
      // Missing / legacy configurations default to 'local' to preserve old
      // behaviour. This replaces the unconditional spawn that broke thin-client
      // deployments (no GPU required) and bundled-client-pointing-at-remote
      // deployments.
      const backendMode = await readPreferenceSafe('backend_mode');
      const configuredUrl = await readPreferenceSafe('backend_url');
      const effectiveMode = backendMode || 'local';

      // Package-deal component flags. Default to 'true' so a fresh install
      // spawns everything; users opt-out from onboarding or settings.
      // Pref value 'false' disables the component. Any other value (null,
      // 'true', missing) keeps it enabled.
      // FINISH.md [[P3-201]] / [[P3-163]]. THE RAW VALUES ARE KEPT, because
      // ABSENT AND CHOSEN ARE DIFFERENT FACTS and the booleans below collapse
      // them. A live first run on a brand-new profile -- no preferences at all
      // -- logged `Ollama component disabled by user preference -- skipping`,
      // which states that somebody made a decision nobody made. The CODE is
      // right (opt-in is the deliberate default); the SENTENCE was not, and a
      // log line is the first thing read when a fresh install does not do what
      // the reader expected.
      const serverPref = await readPreferenceSafe('component_server_enabled');
      const pyrosPref = await readPreferenceSafe('component_pyros_enabled');
      const ollamaPref = await readPreferenceSafe('component_ollama_enabled');

      const serverEnabled = serverPref !== 'false';
      const pyrosEnabled = pyrosPref !== 'false';
      // Ollama is now an OPT-IN local fallback (primary backend is vLLM). It only
      // auto-starts if the user explicitly enabled it ('true'); default is OFF.
      const ollamaEnabled = ollamaPref === 'true';

      /**
       * Why a component is off: because it was TURNED off, or because nobody
       * has said. `readPreferenceSafe` answers null for both "never written"
       * and "could not be read", and this deliberately does not try to tell
       * those two apart -- it says what it knows, which is that no stored
       * preference was seen.
       */
      const offBecause = (pref: string | null | undefined): string =>
        pref === null || pref === undefined || pref === ''
          ? 'no stored preference, so the default applies'
          : `user preference (${pref})`;

      if (effectiveMode === 'local') {
        if (serverEnabled) {
          // Local: spawn the bundled Go backend (no-op if binary missing).
          //
          // AWAITED, unlike before. startBackend() now decides which port it
          // can actually get, and everything downstream — the health probe
          // below, the main process's own fetches, the renderer's backend_url,
          // the CSP connect-src allowlist — has to agree with that answer.
          // Firing it and moving on is what made a hardcoded 8787 the only
          // possible design (FINISH.md P5-24).
          const started = await startBackend();
          backendStart = started;
          localBackendFailed = started.status === 'port-unavailable';
          if (started.port !== null) {
            const localUrl = `http://localhost:${started.port}`;
            setBackendBaseUrl(localUrl);

            // Keep the stored backend_url — which the RENDERER reads, and which
            // window.ts turns into the CSP connect-src allowlist — pointing at
            // the port the backend actually got. Only rewritten when the stored
            // value is absent or loopback: if someone in 'local' mode has
            // deliberately pointed the app somewhere else, that is their call.
            const storedIsLoopback =
              !configuredUrl || /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(configuredUrl);
            if (storedIsLoopback && configuredUrl !== localUrl) {
              writePreferenceSafe('backend_url', localUrl);
              ipcMain.emit('rigrun:backend-url-changed');
              log.info(`backend_url updated to ${localUrl}`);
            }
          }
        } else {
          log.info(`Server component off — ${offBecause(serverPref)}; skipping backend spawn`);
        }
      } else {
        log.info(
          `Backend mode = '${effectiveMode}'; skipping local spawn. Target: ${configuredUrl || getBackendBaseUrl()}`,
        );
      }

      // Computed AFTER the spawn so it names the port the backend really got.
      // In local mode setBackendBaseUrl() above has already been applied, and a
      // loopback configuredUrl has been rewritten, so both branches agree.
      const effectiveBackendUrl =
        effectiveMode === 'local'
          ? getBackendBaseUrl()
          : configuredUrl || getBackendBaseUrl();
      const healthUrl = `${effectiveBackendUrl.replace(/\/+$/, '')}/health`;

      // Pyros engine — spawn in Local mode when bundled and not opted out.
      // Runs alongside the Go backend on port 8788.
      if (effectiveMode === 'local' && pyrosEnabled && isPyrosBundled()) {
        startPyros().catch((err) => log.warn('Pyros startup failed:', err));
      } else if (effectiveMode === 'local' && pyrosEnabled && !isPyrosBundled()) {
        log.info('Pyros not bundled — skipping Pyros spawn (no pyros binary has ever been committed; see FINISH.md P5-17)');
      } else if (!pyrosEnabled) {
        log.info(`Pyros component off — ${offBecause(pyrosPref)}; skipping spawn`);
      }

      // THE WINDOW IS CREATED HERE, BEFORE ANY WAITING (FINISH.md P0-165).
      //
      // It used to be created after a 30-second blocking health probe, so the
      // whole of that budget sat on the path to first paint: measured
      // T0 19:02:40, first window 19:03:26 — 46 seconds of nothing on screen,
      // 35 of them waiting for a server the window does not need in order to
      // exist. It needs one in order to CHAT, which is a different claim and a
      // later one.
      //
      // What it still comes after, and must: startBackend(), because that is
      // what decides which port the server got, and window.ts turns that port
      // into the CSP connect-src allowlist. That call is a port probe and a
      // spawn — milliseconds, not seconds — so nothing slow is hiding behind it.
      //
      // Registered as trusted BEFORE it loads the URL so early IPC calls from
      // the renderer don't race with setTrustedMainWindow.
      mainWindow = createMainWindow();
      setTrustedMainWindow(mainWindow);

      // Point backend-readiness pushes at this window. Done before the watch
      // starts, so the first state it computes is delivered rather than
      // dropped on the floor.
      setReadinessTarget(mainWindow);

      // FINISH.md P0-1762. And point the backend-RESTART notice at it, for the
      // same reason and with the same timing: the supervisor can restart the
      // server at any moment, that restart invalidates every token the window
      // is holding (P0-1659), and a window that is not told finds out when the
      // user's next message 401s and is lost.
      setAuthPushTarget(mainWindow);

      // Anything the user is owed about how the backend started — a port it had
      // to move to, or a refusal to start — is shown HERE, after the window
      // exists, and NOT awaited. The code this replaces called
      // dialog.showErrorBox() from inside this same whenReady() handler before
      // any window existed; showErrorBox is synchronous, so a busy port froze
      // startup at that line forever and the app never drew a UI at all.
      // (FINISH.md P5-24.)
      onStartupNotice((notice) => {
        log.info(`Startup notice: ${notice.title}`);
        const options: Electron.MessageBoxOptions = {
          type: notice.level === 'error' ? 'warning' : 'info',
          title: 'RigRun',
          message: notice.title,
          detail: notice.body,
          buttons: ['OK'],
          noLink: true,
        };
        const shown = mainWindow
          ? dialog.showMessageBox(mainWindow, options)
          : dialog.showMessageBox(options);
        shown.catch((err) => log.warn('Could not show startup notice:', err));
      });

      // Watch the backend instead of waiting for it.
      //
      // NOT AWAITED, and that is the whole of P0-165. startBackendReadinessWatch
      // returns immediately and publishes state as it learns it; the window above
      // is already on screen and subscribes over IPC. There is no budget here to
      // exceed, because there is no decision being made against a deadline.
      //
      // Skipped only when the local backend is known not to have started at all
      // — there is nothing to watch, and startBackend() has already raised a
      // notice saying why.
      if (localBackendFailed) {
        // FINISH.md P0-175. Nothing to WATCH is not the same as nothing to
        // SAY, and this branch used to do neither. With no watch the readiness
        // state stayed null for the life of the window, and the renderer reads
        // null as "the watcher has not reported yet" and renders the startup
        // screen — so the one launch where the app knows for CERTAIN that no
        // server exists was the launch that showed "starting…" with no end and
        // nothing to press, directly behind a modal that had just said the
        // server did not start.
        //
        // Still no probe, and that is deliberate: startBackend() could not take
        // a port, so `healthUrl` below is the default one, which is most likely
        // held by whatever took it. Polling it would report a stranger's server
        // as ours.
        log.warn('Local backend did not start; there is nothing to watch');
        // FINISH.md P3-279. The second argument used to be the generic sentence
        // below, written here, and the third did not exist.
        //
        //   'RigRun could not start its own server on this computer, so nothing
        //    is listening.'
        //
        // True, and unusable. It cannot name the reason because this call site
        // does not know it: startBackend() resolved the port, failed, and
        // described the failure in a sentence that went to the log and a modal.
        // What reached the screen was that generic line plus `healthUrl` — and
        // `healthUrl` on THIS branch is the default address, 8787, because a
        // failed resolution never rewrote the base URL. So a user who had set
        // RIGRUN_BACKEND_PORT=not-a-port was told to go and look at port 8787.
        //
        // Both are forwarded now. `started.detail` is the resolver's own
        // sentence, which names the value verbatim and says what to do about it;
        // `started.offendingPort` is the value alone, so the screen can lead
        // with it instead of with an address nobody chose.
        declareBackendNotStarted(
          healthUrl,
          backendStart?.detail ??
            'RigRun could not start its own server on this computer, so nothing is listening.',
          backendStart?.offendingPort,
        );
      } else {
        startBackendReadinessWatch(healthUrl, {
          // The ONLY authoritative "it is dead" signal, and it is not an HTTP
          // observation: it is the child process's exit, which
          // backend-process.ts watches directly. Passed only in local mode —
          // there is no child to watch otherwise, so there is nothing this can
          // truthfully say.
          isProcessAlive: effectiveMode === 'local' && serverEnabled ? isBackendRunning : undefined,
        });
        // FINISH.md P3-2524. The poll above is the only thing that ever told
        // the renderer a backend had died, and once `ready` it samples every
        // ten seconds while `publish()` drops an unchanged answer -- so the
        // ordinary crash, which the supervisor repairs in two seconds, emitted
        // NOTHING. Not `gone`, not `starting`, not even a repeat of `ready`.
        //
        // `onBackendRestarted` fires synchronously from the child's `exit`
        // event, which is the authoritative death signal and was already wired
        // for the session-invalidation notice. Subscribed HERE rather than
        // inside backend-readiness so that module keeps no dependency on the
        // process supervisor; index.ts already owns both.
        onBackendRestarted((event) => declareBackendExited(event.reason));
        watchLocalCredential({
          isLocalServer: effectiveMode === 'local' && serverEnabled,
          url: healthUrl,
          subscribe: onBackendReadiness,
          raise: raiseStartupNotice,
        });
      }

      // Only auto-start Ollama in local mode — remote servers have their own
      if (effectiveMode === 'local' && ollamaEnabled) {
        ensureOllamaRunning()
          .then((running) => {
            if (running) log.info('Ollama is running');
            else log.warn('Ollama not available — local models will be unavailable');
          })
          .catch((err) => {
            log.warn('Failed to ensure Ollama is running:', err);
          });
      } else if (!ollamaEnabled) {
        log.info(`Ollama component off — ${offBecause(ollamaPref)}; skipping`);
      } else {
        log.info('Skipping Ollama (remote/shared backend mode)');
      }

      // The server we just started must have provisioned the credential this
      // app signs in with. Say so out loud when it has not.
      //
      // FINISH.md P0-112 / P3-160. The desktop no longer passes -no-auth, so a
      // local server always writes <dataDir>/local-credential.json before it
      // serves /health. If it is not there, or cannot be read, the app has no
      // authority: file upload, tool execution, tool approval, codegen, Code
      // Mode and the sandbox routes are all scope-gated and will refuse it. The
      // only symptom the user would otherwise get is a sign-in form for a
      // server on their own computer, with no account to type into it -- which
      // is exactly the experience that got authentication switched off in the
      // first place.
      //
      // THE GUARD USED TO BE UNREACHABLE IN THE CASE IT WAS WRITTEN FOR.
      //
      // FINISH.md P0-161. Read the paragraph above again: the symptom it names
      // is "a sign-in form for a server on their own computer, with no account
      // to type into it". That is not what happens when a server comes up and
      // forgets to write a credential — that is a rare bug. It is what happened
      // on EVERY launch where the server took longer to start than the desktop
      // was willing to wait, which was measured at 47s and 175s against a
      // 30-second budget. And the condition was
      //
      //	effectiveMode === 'local' && serverEnabled && backendReady
      //
      // where backendReady is exactly the thing that is FALSE in that case. The
      // guard was switched off by the failure it was written to explain.
      //
      // It is driven by the readiness watch now, which has no deadline, so:
      //
      //	ready, credential present   nothing is said, and the renderer signs in
      //	ready, credential missing   the notice below, as originally intended
      //	port never answers          a notice naming the port — the case that
      //	                            used to be silent
      //
      // The third one is the repair. A server that is still starting says so,
      // second by second, and the app renders that; a server that never opens
      // its port at all is a different claim and gets a different sentence.
      //
      // Registered AFTER onStartupNotice() has its sink, so notices are
      // delivered rather than parked — only one notice can be parked, and
      // parking this one would silently discard whatever startBackend() had
      // already left there (a port it had to move to, for instance).
      // The watcher itself lives in local-credential-watch.ts, where it can be
      // called by a test. Nine lines inside this handler could only ever be
      // "tested" by asserting their own source text, and that is how an
      // assertion came to pin `backendReady` — the very condition that switched
      // the alarm off — in place. See that file.

      // Create system tray
      createTray(mainWindow);

      // Create application menu
      createAppMenu(mainWindow);

      // Setup auto-updater for packaged builds. The electron-builder.yml
      // publish config points at GitHub Releases for thornveil-ai/rigrun.
      // Set RIGRUN_UPDATER_DISABLED=1 to opt out (useful in offline /
      // air-gapped deployments where the auto-update probe would just fail
      // repeatedly). When the releases endpoint returns 404 or the latest
      // Release has no latest.yml, electron/main/updater.ts classifies
      // the missing feed as noUpdateAvailableYet rather than a hard error.
      //
      // Package-deal note: the auto-updater ships the entire package as one
      // installer. Pyros and the RigRun Server come bundled in the next
      // release rather than being updated independently — this avoids the
      // in-use-binary swap problem and keeps the compat matrix coherent.
      if (app.isPackaged && process.env.RIGRUN_UPDATER_DISABLED !== '1') {
        setupAutoUpdater(mainWindow);
      }

      mainWindow.on('closed', () => {
        mainWindow = null;
      });
    } catch (err) {
      log.error('Fatal error during app initialization:', err);
      app.quit();
    }
  });

  // Stop managed processes before quitting, holding Electron open across any
  // re-entrant before-quit / window-all-closed events until the Go backend
  // finishes draining sandbox containers and exits.
  installGracefulQuitHandlers(app, {
    stopBackendReadinessWatch,
    destroyTray,
    isInspectorActive: () => Boolean(inspector.url()),
    stopBackendGracefully,
    stopOllama,
    stopPyros,
  });
}
