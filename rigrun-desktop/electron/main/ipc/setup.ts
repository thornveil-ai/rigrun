// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { ipcMain, shell, app } from 'electron';
import os from 'os';
import path from 'path';
import fs from 'fs';
import log from 'electron-log';

import ElectronStore from 'electron-store';
import { assertTrustedSender } from './security';
import {
  findOllamaBinary,
  getEngineStatus,
  ensureOllamaRunning,
  listModels,
  pullModel,
  getModelStoreInfo,
  freeBytesFor,
} from '../ollama-manager';
import { getBackendBaseUrl } from '../constants';
import { evaluateEgressLogged } from '../egress-policy';
import { verifyWindowsInstaller } from '../installer-signature';
import { pinnedFetch } from '../net-fetch';
import {
  componentGet,
  componentRequestUrl,
  type ComponentRequest,
  type ComponentResponse,
} from '../component-net';

const store = new ElectronStore();

/**
 * Publisher the downloaded Ollama installer must be signed by. Overridable for
 * the day the vendor's certificate subject changes; the default is strict, and
 * an empty value is treated as "no expected signer" and refused rather than as
 * "accept anything".
 */
const OLLAMA_EXPECTED_SIGNER = process.env.RIGRUN_OLLAMA_SIGNER ?? 'Ollama';

// Track in-flight pull AbortController so we can cancel on window close
let activePullController: AbortController | null = null;

// Mutex flag to prevent concurrent Ollama installations
let installingOllama = false;

const MAX_REDIRECTS = 5;

/**
 * Where the Ollama installer comes from.
 *
 * ONE constant, on purpose (FINISH.md P0-301). The size the confirmation
 * quotes and the bytes the download fetches have to be the same URL, or the
 * dialog is describing a different file from the one that lands on the disk.
 */
const OLLAMA_INSTALLER_URL = 'https://ollama.com/download/OllamaSetup.exe';

/**
 * The in-flight installer download, so the user can stop it — FINISH.md P0-301.
 *
 * Two status events for the whole transfer, and no way out. `abort()`
 * destroys the request and the file stream; the handler's catch deletes the
 * partial and returns `{ cancelled: true }` so the renderer does not render
 * a user's own decision as a failure.
 *
 * THE SIZE IS A READING AND IT MOVES (FINISH.md P3-2022). Two of them:
 * 1,574,272,976 bytes on 2026-09-11 and 1,569,993,232 on 2026-09-20 -- the
 * vendor reships the installer. The first was written here as a bare figure
 * and read as a fixed fact for nine days. Nothing in the product uses either
 * number: `sizeBytes` on InstallPlan is the `Content-Length` of the exact
 * response the download will read, which is the whole point of P3-297. These
 * two are kept only to show the order of magnitude and that it drifts.
 */
let activeInstallDownload: { abort: () => void } | null = null;

/**
 * Set by `setup:cancel-install` so the handler can tell a cancel apart from a
 * dropped connection. Both arrive as the same stream error.
 */
let installCancelledByUser = false;

/**
 * How often a download may speak. 250 ms is fast enough to look live and slow
 * enough that a 1.5 GB transfer does not send ~100k IPC messages.
 */
const INSTALL_PROGRESS_INTERVAL_MS = 250;

/** What `setup:install-plan` tells the renderer BEFORE anything is downloaded. */
export interface InstallPlan {
  /**
   * `bundled`  — the installer ships with RigRun; nothing is downloaded.
   * `download` — it is fetched from ollama.com.
   * `blocked`  — egress policy refuses; `reason` says which rule.
   * `unreachable` — the host never answered, so there is nothing to plan.
   * `unsupported` — not a platform RigRun can install on.
   */
  source: 'bundled' | 'download' | 'blocked' | 'unreachable' | 'unsupported';
  /**
   * Bytes the transfer will cost, or `null` when the server would not say.
   *
   * NULL IS A THIRD STATE AND IS RENDERED AS ONE. P3-297: a count is measured
   * or absent, never inferred. There is no baked-in "about 1.5 GB" here — the
   * number the dialog shows is the `Content-Length` of the exact response the
   * download will read, or no number at all.
   */
  sizeBytes: number | null;
  /** Host the bytes come from, so the dialog names it rather than implying one. */
  host: string | null;
  /** Free space on the volume the installer is written to, or null if unreadable. */
  freeBytes: number | null;
  /** Populated only for `blocked`. */
  reason?: string;
  /**
   * WHO refused, for `unreachable`. FINISH.md P3-2022.
   *
   * `'proxy'` when the administrator's proxy is the thing that did not
   * answer, `'network'` for everything else, and absent when the plan is
   * not `unreachable`.
   *
   * The copy used to say "Check this computer's connection" for both. On a
   * machine behind a dead proxy that is advice about a connection which is
   * working, and it names the wrong party: ollama.com answered nothing
   * because nothing ASKED it. Chromium knew -- the transport raised
   * `net::ERR_PROXY_CONNECTION_FAILED` -- and the probe threw the string
   * away, which is the P0-1631 shape one layer along: the message described
   * the dependency that was probed rather than the thing that failed.
   */
  refusedBy?: 'proxy' | 'network';
}

/**
 * Ask the installer URL how big it is, following redirects, without fetching it.
 *
 * Uses the same transport as the download itself (`component-net.ts`) rather
 * than `pinnedFetch`, so the probe and the transfer share one trust posture —
 * a size learned over a different channel from the download is a size that can
 * disagree with it. Both were Node's `https` until P0-2020; both are now
 * Chromium on the component-download session, which is what makes either of
 * them work on a machine behind a proxy. They move together on purpose.
 *
 * Returns `null` for "the server did not say", never a guess. ollama.com 307s
 * to GitHub which 302s twice; only the final 200 carries a real
 * `Content-Length`, and the redirect hops carry `Content-Length: 0`, so the
 * number is taken from the terminal response only.
 *
 * 51D: `reached` IS A SEPARATE FACT FROM `sizeBytes`, AND IT HAS TO BE.
 *
 * This function used to return a bare `number | null`, and SEVEN distinct
 * outcomes resolved to the same `null`: a DNS failure, a socket error, the
 * 15 s timeout, a redirect chain over MAX_REDIRECTS, a non-HTTPS redirect, a
 * 4xx, and a 200 carrying no `Content-Length`. The renderer then printed one
 * sentence over all seven — *"The server did not say how large the file is"* —
 * which on a machine with no network at all is a claim about something that
 * never happened. That is the fabricated-answer class this file's own
 * `sizeBytes` comment exists to refuse, one field along: the SIZE was honest
 * and the REACHABILITY was invented.
 *
 * So `reached` is true only when an HTTP status line actually came back. It is
 * not a judgement about whether the download will succeed — a 4xx is reached
 * and still doomed — it is the narrow fact that separates "nobody answered"
 * from "somebody answered and did not say". Those lead somewhere different: one
 * is a connection to check, the other is a download that can start anyway.
 */
/**
 * Which party refused, from Chromium's error string. FINISH.md P3-2022.
 *
 * EXPORTED so a test can drive it with the exact strings the transport
 * emits, and so the classification is falsifiable without a proxy on the
 * bench. The four proxy codes are Chromium's whole proxy family; anything
 * else -- DNS, a refused socket, a timeout, no error at all -- is
 * `'network'`, which is the honest default because it is what the old
 * single sentence already assumed and is right whenever we cannot show
 * otherwise.
 */
export function classifyUnreachable(failure: string | null): 'proxy' | 'network' {
  if (!failure) return 'network';
  return /ERR_(?:PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|PROXY_AUTH_(?:UNSUPPORTED|REQUESTED)|MANDATORY_PROXY_CONFIGURATION_FAILED)/.test(failure)
    ? 'proxy'
    : 'network';
}
/**
 * P3-2022: `failure` is the transport's own words for why nothing answered,
 * kept rather than collapsed into `reached: false`. It is never shown to a
 * user -- a Chromium error code is not a sentence -- it is classified into
 * `refusedBy` so the sentence can name the right party.
 */
function probeInstallerSize(
  url: string,
): Promise<{ sizeBytes: number | null; reached: boolean; failure: string | null }> {
  return new Promise((resolve) => {
    let redirects = 0;
    // Hoisted beside `redirects`, NOT declared per hop: a chain that answers a
    // 307 and then fails on the next hop HAS reached the host, and a per-hop
    // flag would report that as unreachable — reintroducing the collapse this
    // change exists to remove, just one redirect later.
    let sawResponse = false;
    // P3-2022. The LAST transport error, which on a chain is the hop that
    // actually stopped it.
    let lastError: string | null = null;
    const ask = (target: string) => {
      let settled = false;
      const done = (v: number | null) => {
        if (!settled) {
          settled = true;
          resolve({ sizeBytes: v, reached: sawResponse, failure: lastError });
        }
      };
      const req = componentRequestUrl(target, { method: 'HEAD' }, (res) => {
        const status = res.statusCode || 0;
        // Set on ARRIVAL, before any branch: every path out of this callback is
        // a path on which a server answered, whatever it answered with.
        sawResponse = true;
        res.resume();
        if (status >= 300 && status < 400 && res.headers.location) {
          if (++redirects > MAX_REDIRECTS) { done(null); return; }
          let next: URL;
          try { next = new URL(res.headers.location, target); } catch { done(null); return; }
          if (next.protocol !== 'https:') { done(null); return; }
          ask(next.toString());
          return;
        }
        if (status >= 400) { done(null); return; }
        const raw = res.headers['content-length'];
        const n = typeof raw === 'string' ? Number.parseInt(raw, 10) : NaN;
        done(Number.isFinite(n) && n > 0 ? n : null);
      });
      req.on('error', (err: Error) => {
        lastError = err?.message ?? String(err);
        done(null);
      });
      // A size probe must never become the reason an install cannot start.
      req.setTimeout(15_000, () => { req.destroy(); done(null); });
      req.end();
    };
    ask(url);
  });
}

/**
 * Where an air-gapped build keeps its own copy of the installer.
 *
 * Extracted so `setup:install-plan` and `setup:install-ollama` cannot come to
 * disagree about whether a download is going to happen — a dialog that warns
 * about 1.5 GB of metered traffic for a file already sitting in `resources/`
 * is its own small lie.
 */
function bundledInstallerPath(): string {
  return path.join(
    app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../../resources'),
    'ollama',
    'OllamaSetup.exe',
  );
}

/**
 * The wire shape of GET /v1/system/hardware — see
 * go-server/internal/detect/hardware_report.go, which is where it is defined
 * and the only place allowed to change it.
 */
interface BackendHardwareReport {
  detected_at?: string;
  platform?: string;
  error?: string;
  gpu?: {
    present?: boolean;
    name?: string;
    type?: string;
    driver?: string;
    /** null when vram_known is false. Never substitute a number for the null. */
    vram_gb?: number | null;
    vram_known?: boolean;
    vram_source?: string;
  };
}

/**
 * What the renderer receives from `setup:gpu-info`.
 *
 * `vramGB` is `number | null` on purpose. The pre-P0-134 shape was
 * `{ detected: boolean; vramGB: number }`, which forced a number to exist even
 * when nothing had measured one — so "detection failed" and "detected 0 GB"
 * were the same value, and callers defaulted the 0 to something plausible.
 */
// DELIBERATE ZERO-IMPORT EXPORT. Nothing outside this file imports
// `GpuInfoResult` today — the renderer reads the structurally identical
// declaration on electron/preload/api.ts, because the preload boundary is where
// the renderer's type has to live. It is exported anyway so that the handler's
// return type is nameable from a test, and so the next person to widen the
// shape edits a named interface rather than an inline object literal that has
// silently drifted from the preload copy.
export interface GpuInfoResult {
  /** A real accelerator was identified (false = CPU-only, or unknown). */
  present: boolean;
  name: string | null;
  type: string;
  /** null means UNKNOWN. Render it as unknown; do not fill it in. */
  vramGB: number | null;
  vramKnown: boolean;
  /** Which probe produced the figure, or the guess that would have. */
  vramSource: string | null;
  detectedAt: string | null;
  error: string | null;
}

/** The only shape returned when the machine's VRAM is not known. */
function unknownGpuInfo(reason: string): GpuInfoResult {
  return {
    present: false,
    name: null,
    type: 'unknown',
    vramGB: null,
    vramKnown: false,
    vramSource: null,
    detectedAt: null,
    error: reason,
  };
}

export function registerSetupHandlers(): void {
  // Check if this is the first run (setup not yet completed)
  ipcMain.handle('setup:is-first-run', (event) => {
    assertTrustedSender(event);
    return !store.get('setupComplete', false);
  });

  // Mark setup as complete
  ipcMain.handle('setup:complete', (event) => {
    assertTrustedSender(event);
    store.set('setupComplete', true);
    log.info('Setup marked as complete');
    return true;
  });

  // Reset setup (for testing — allows re-running the wizard)
  ipcMain.handle('setup:reset', (event) => {
    assertTrustedSender(event);
    store.delete('setupComplete');
    log.info('Setup reset — wizard will show on next launch');
    return true;
  });

  // Check if Ollama is installed (binary exists)
  ipcMain.handle('setup:check-ollama', (event) => {
    assertTrustedSender(event);
    const binaryPath = findOllamaBinary();
    return {
      installed: binaryPath !== null,
      path: binaryPath,
    };
  });

  // Is THE ENGINE running, and which machine is it on? -- FINISH.md P0-213.
  //
  // `isOllamaRunning()` alone was a boolean about an address this handler never
  // named, and the address was a hardcoded 127.0.0.1 that stopped being true the
  // moment the router adopted a model server somewhere else. The endpoint comes
  // back with it now so the renderer can say WHICH machine answered rather than
  // implying it was this one.
  ipcMain.handle('setup:ollama-status', async (event) => {
    assertTrustedSender(event);
    return getEngineStatus();
  });

  // Start Ollama if not running
  ipcMain.handle('setup:start-ollama', async (event) => {
    assertTrustedSender(event);
    const ready = await ensureOllamaRunning();
    return { ready };
  });

  // List installed Ollama models
  ipcMain.handle('setup:list-models', async (event) => {
    assertTrustedSender(event);
    const models = await listModels();
    return { models };
  });

  // Pull a model (streaming progress via events)
  ipcMain.handle('setup:pull-model', async (event, modelName: string) => {
    assertTrustedSender(event);

    // Strict model name validation to prevent registry poisoning.
    // Only allow Ollama library model names (e.g. "gemma4:e4b", "gemma4:26b").
    // Block fully-qualified registry URLs (e.g. "evil.com/model:latest").
    const MODEL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}(:[a-zA-Z0-9._-]{1,50})?$/;
    if (!modelName || typeof modelName !== 'string' || !MODEL_NAME_PATTERN.test(modelName)) {
      return { success: false, reason: 'that is not a model name RigRun will fetch' };
    }

    log.info(`Setup: pulling model ${modelName}`);

    // Create AbortController so we can cancel if window closes
    const controller = new AbortController();
    activePullController = controller;

    const sender = event.sender;

    // Abort pull if the window is already destroyed or gets destroyed
    if (sender.isDestroyed()) {
      activePullController = null;
      return { success: false, cancelled: true };
    }
    const onDestroyed = () => controller.abort();
    sender.once('destroyed', onDestroyed);

    try {
      const result = await pullModel(modelName, (status, completed, total, digest) => {
        try {
          if (!sender.isDestroyed()) {
            // P0-188: `digest` identifies the layer. Without it the renderer
            // could only see a counter that reached its total and reset, and
            // it rendered the first such reset as 100%.
            sender.send('setup:pull-progress', { status, completed, total, digest });
          }
        } catch {
          // Window may have closed
        }
      }, controller.signal);

      // P0-194: the reason travels with the outcome. The renderer is the one
      // place that turns it into a sentence; the main process does not
      // paraphrase it on the way past.
      return result;
    } finally {
      activePullController = null;
      sender.removeListener('destroyed', onDestroyed);
    }
  });

  /**
   * Where a pull will land, and how much room is left there — FINISH.md P0-188.
   *
   * The Model step used to start a pull of up to ~31 GB on one click, with no
   * statement of what would be fetched, how big it was, or where it would go.
   * This is the third of those three, and it is the one the renderer cannot
   * work out for itself: the renderer has the model table, so it knows names
   * and sizes, but the filesystem is main-process knowledge.
   *
   * It never throws. A confirmation that cannot render because its
   * where-it-goes lookup failed is a worse outcome than a confirmation that
   * says the location is unknown, so failure is a value here, not an
   * exception — and the renderer has a distinct sentence for it.
   */
  ipcMain.handle('setup:model-store', (event) => {
    assertTrustedSender(event);
    try {
      return getModelStoreInfo();
    } catch (err) {
      log.warn('Setup: could not resolve the Ollama model store:', err);
      return { path: '', confirmed: false, source: 'home' as const, freeBytes: null };
    }
  });

  /**
   * Stop the pull that is running — FINISH.md P0-188.
   *
   * `activePullController` has existed since pulls were added and NOTHING
   * ever called `.abort()` on it except the window-destroyed handler, which
   * aborts its own local `controller` reference. The module-level variable was
   * assigned, cleared, and read by nobody: the exact shape this effort keeps
   * finding (a mechanism built, never joined). So a user who started a 31 GB
   * pull on a hotspot had no control that stopped it short of killing the app.
   *
   * Returns whether there was anything to cancel, so the renderer can tell
   * "stopped it" from "it had already finished".
   */
  ipcMain.handle('setup:cancel-pull', (event) => {
    assertTrustedSender(event);
    if (!activePullController) return { cancelled: false };
    log.info('Setup: cancelling in-flight model pull at user request');
    activePullController.abort();
    return { cancelled: true };
  });

  // P3-307: 'setup:system-info' deleted with its bridge member. Zero renderer
  // callers, and a THIRD projection of GET /health alongside 'backend:health'
  // and (until this row) 'backend:version'. Its `backendReady` is 'backend:health'
  // status, its `version` is that response's version, and its `ollamaStatus` is
  // 'setup:ollama-status'. electron/main/local-credential-watch.ts records what
  // a second opinion on readiness cost the last time one existed.

  /**
   * GPU facts for the onboarding model step.
   *
   * P0-134: this handler used to BE a GPU detector — a second one. It shelled
   * out to rocm-smi, nvidia-smi and `Get-CimInstance Win32_VideoController`,
   * took the largest AdapterRAM it found, and, because AdapterRAM is a uint32
   * that saturates at 4,293,918,720 bytes, clamped anything at or under 4 GB to
   * a hardcoded 8. On a machine with an RX 9070 XT and a Windows "Virtual
   * Display Driver" it selected the virtual adapter and reported 8 GB, while
   * the Go backend — reading the 64-bit qwMemorySize registry value in the same
   * five seconds — logged "detected AMD Radeon RX 9070 XT (16 GB VRAM) — Elite
   * mode ENABLED". Downstream the user was told the models they had already
   * installed exceeded their VRAM.
   *
   * All of that enumeration is DELETED. Detection lives in exactly one place,
   * server-side (INFERENCE-DISCOVERY-DESIGN §2 rule 5), and this handler is now
   * a transport: it asks GET /v1/system/hardware and passes the answer through
   * without reinterpreting it.
   *
   * NO FALLBACK. If the backend cannot be reached, this returns
   * `vramKnown: false` and no number. A second detector reintroduced here "just
   * for when the backend is down" is the defect, not the mitigation.
   */
  ipcMain.handle('setup:gpu-info', async (event): Promise<GpuInfoResult> => {
    assertTrustedSender(event);
    try {
      const response = await pinnedFetch(`${getBackendBaseUrl()}/v1/system/hardware`, {
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) {
        return unknownGpuInfo(`backend returned HTTP ${response.status}`);
      }
      const report = (await response.json()) as BackendHardwareReport;
      const gpu = report?.gpu;
      if (!gpu) {
        return unknownGpuInfo(report?.error || 'backend returned no gpu field');
      }
      return {
        present: Boolean(gpu.present),
        name: typeof gpu.name === 'string' && gpu.name !== '' ? gpu.name : null,
        type: typeof gpu.type === 'string' ? gpu.type : 'unknown',
        // The backend sends null when the figure would be a guess. Preserve the
        // null; do NOT coalesce it to 0, which reads as a number downstream.
        vramGB: typeof gpu.vram_gb === 'number' ? gpu.vram_gb : null,
        vramKnown: gpu.vram_known === true && typeof gpu.vram_gb === 'number',
        vramSource: typeof gpu.vram_source === 'string' ? gpu.vram_source : null,
        detectedAt: typeof report.detected_at === 'string' ? report.detected_at : null,
        error: report.error || null,
      };
    } catch (err) {
      log.warn('setup:gpu-info — backend hardware report unavailable:', err);
      return unknownGpuInfo(err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * What an install would cost, asked BEFORE anything is downloaded — P0-301.
   *
   * The Engine step used to fire `setup:install-ollama` straight off a primary
   * button: 1.57 GB with no stated size, no destination, no metered warning and
   * no way back. This is the same answer P0-188 gave the MODEL download, one
   * screen earlier, and the renderer feeds it to the same confirmation shell.
   *
   * It is a READ. Nothing here starts an install, and the HEAD probe is the
   * only byte that moves — which is why the egress check runs first: a
   * classified or air-gapped session must not reach ollama.com even to ask how
   * big something is.
   */
  ipcMain.handle('setup:install-plan', async (event): Promise<InstallPlan> => {
    assertTrustedSender(event);

    if (process.platform !== 'win32') {
      return { source: 'unsupported', sizeBytes: null, host: null, freeBytes: null };
    }

    const freeBytes = freeBytesFor(os.tmpdir());

    const bundled = bundledInstallerPath();
    if (fs.existsSync(bundled)) {
      let sizeBytes: number | null = null;
      try { sizeBytes = fs.statSync(bundled).size; } catch { sizeBytes = null; }
      return { source: 'bundled', sizeBytes, host: null, freeBytes };
    }

    const egress = evaluateEgressLogged('component-download', 'setup:install-plan');
    if (!egress.allowed) {
      return {
        source: 'blocked',
        sizeBytes: null,
        host: null,
        freeBytes,
        reason:
          `${egress.reason} Place OllamaSetup.exe in the app's resources/ollama ` +
          'directory to install without network access.',
      };
    }

    const host = new URL(OLLAMA_INSTALLER_URL).host;
    const probe = await probeInstallerSize(OLLAMA_INSTALLER_URL);
    // 51D. An offline machine used to land in `download` with `sizeBytes: null`
    // and a confirm button that was ENABLED — so the one screen a stranger with
    // no Ollama must pass offered them a 1.57 GB transfer that could not begin,
    // under a sentence asserting what a server had said. `unreachable` is its
    // own source for the same reason `blocked` and `unsupported` are theirs:
    // the dialog already disables confirm on those, and the shape of "RigRun
    // cannot do this from here" was already built.
    if (!probe.reached) {
      // P3-2022: name the party that refused, not the one that was asked.
      return {
        source: 'unreachable',
        sizeBytes: null,
        host,
        freeBytes,
        refusedBy: classifyUnreachable(probe.failure),
      };
    }
    return {
      source: 'download',
      sizeBytes: probe.sizeBytes,
      host,
      freeBytes,
    };
  });

  /**
   * Stop an installer download in flight — P0-301.
   *
   * Returns whether there was anything to stop, so the renderer can tell "I
   * stopped it" apart from "it had already finished", the same contract
   * `setup:cancel-pull` uses.
   */
  ipcMain.handle('setup:cancel-install', (event) => {
    assertTrustedSender(event);
    if (!activeInstallDownload) return { cancelled: false };
    log.info('Setup: cancelling in-flight Ollama installer download at user request');
    installCancelledByUser = true;
    activeInstallDownload.abort();
    return { cancelled: true };
  });

  // Install Ollama (downloads and runs the installer)
  ipcMain.handle('setup:install-ollama', async (event) => {
    assertTrustedSender(event);

    // Prevent concurrent installations
    if (installingOllama) {
      return { success: false, error: 'Installation already in progress' };
    }

    log.info('Setup: initiating Ollama installation');
    // P0-301. Cleared per attempt, or a Retry after a cancel inherits the
    // previous run's verdict and reports itself as cancelled.
    installCancelledByUser = false;

    if (process.platform === 'win32') {
      // Use unique temp path to avoid file corruption from concurrent calls
      const tmpPath = path.join(os.tmpdir(), `OllamaSetup-${Date.now()}.exe`);
      installingOllama = true;

      try {
        const sender = event.sender;

        // Wave 3A: Check for bundled OllamaSetup.exe first (airgap support)
        const bundledPath = bundledInstallerPath();
        if (fs.existsSync(bundledPath)) {
          log.info('Setup: using bundled Ollama installer');
          if (!sender.isDestroyed()) {
            sender.send('setup:install-status', { status: 'installing' });
          }
          fs.copyFileSync(bundledPath, tmpPath);
        } else {
          // P0-96: reaching the internet from the main process bypasses the
          // renderer's CSP allowlist, the classification guard and the
          // server's offline mode, because all three sit below this call.
          // The bundled-installer branch above is the air-gapped path and is
          // deliberately NOT gated — it touches no network.
          const egress = evaluateEgressLogged('component-download', 'setup:install-ollama');
          if (!egress.allowed) {
            if (!sender.isDestroyed()) {
              sender.send('setup:install-status', { status: 'error' });
            }
            return {
              success: false,
              error:
                `${egress.reason} Place OllamaSetup.exe in the app's resources/ollama ` +
                'directory to install without network access.',
            };
          }

          // Download from internet
          if (!sender.isDestroyed()) {
            sender.send('setup:install-status', { status: 'downloading' });
          }

          // Download Ollama installer with redirect handling
          await new Promise<void>((resolve, reject) => {
          let redirectCount = 0;
          const file = fs.createWriteStream(tmpPath);

          /**
           * P0-301 — the transfer reports itself.
           *
           * `total` is the `Content-Length` of the FINAL 200 and nothing else.
           * The redirect hops carry `Content-Length: 0`, and a chunked transfer
           * carries none at all; in both cases this stays `null` and the
           * renderer shows bytes received with NO percentage. A denominator
           * that was never sent is not a denominator (P3-297).
           */
          let total: number | null = null;
          let received = 0;
          let lastSentAt = 0;
          let current: ComponentRequest | null = null;
          let aborted = false;

          const emit = (force: boolean) => {
            const now = Date.now();
            if (!force && now - lastSentAt < INSTALL_PROGRESS_INTERVAL_MS) return;
            lastSentAt = now;
            if (!sender.isDestroyed()) {
              sender.send('setup:install-status', { status: 'downloading', received, total });
            }
          };

          activeInstallDownload = {
            abort: () => {
              aborted = true;
              try { current?.destroy(); } catch { /* already gone */ }
              try { file.destroy(); } catch { /* already gone */ }
              reject(new Error('cancelled by user'));
            },
          };

          file.on('error', (err) => {
            file.close();
            reject(err);
          });

          const handleResponse = (response: ComponentResponse) => {
            if (aborted) { response.destroy(); return; }
            const statusCode = response.statusCode || 0;

            // Handle redirects (301, 302, 303, 307, 308)
            if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
              redirectCount++;
              if (redirectCount > MAX_REDIRECTS) {
                file.close();
                reject(new Error(`Too many redirects (>${MAX_REDIRECTS})`));
                return;
              }

              const redirectUrl = response.headers.location;

              // Validate redirect stays on HTTPS
              try {
                const parsed = new URL(redirectUrl);
                if (parsed.protocol !== 'https:') {
                  file.close();
                  reject(new Error(`Redirect to non-HTTPS URL: ${parsed.protocol}`));
                  return;
                }
              } catch {
                file.close();
                reject(new Error(`Invalid redirect URL: ${redirectUrl}`));
                return;
              }

              // Consume the redirect response body to free the socket
              response.resume();

              current = componentGet(redirectUrl, handleResponse).on('error', (err) => {
                if (aborted) return;
                file.close();
                reject(err);
              });
              return;
            }

            // Check for HTTP errors
            if (statusCode >= 400) {
              file.close();
              reject(new Error(`Download failed: HTTP ${statusCode}`));
              return;
            }

            // P0-301. The denominator, read ONCE off the response that
            // actually carries the file. `Content-Length` is absent on a
            // chunked transfer and `total` stays null; the renderer then shows
            // bytes with no percentage rather than inventing one.
            const declared = response.headers['content-length'];
            const parsed = typeof declared === 'string' ? Number.parseInt(declared, 10) : NaN;
            total = Number.isFinite(parsed) && parsed > 0 ? parsed : null;

            // Counted alongside the pipe, not instead of it: `pipe()` and this
            // listener both consume the same 'data' events, so the bytes
            // reported are the bytes written.
            response.on('data', (chunk: Buffer) => {
              received += chunk.length;
              emit(false);
            });

            // The first frame, so the bar has a denominator before any byte
            // lands. Without it a fast first chunk is the only thing that ever
            // tells the user how big this is.
            emit(true);

            response.pipe(file);
            file.on('finish', () => {
              file.close();
              emit(true);
              resolve();
            });
          };

          current = componentGet(OLLAMA_INSTALLER_URL, handleResponse)
            .on('error', (err) => {
              if (aborted) return;
              file.close();
              reject(err);
            });
        }).finally(() => {
          activeInstallDownload = null;
        });
        } // end else (download from internet)

        // P0-96: never execute a binary we cannot attribute. HTTPS proves the
        // bytes were not altered in flight; the code signature is the only
        // thing that binds them to the vendor.
        //
        // P0-2020: the download above no longer uses Node's `https`, so it is
        // inside Chromium's stack, the session proxy and the OS trust store.
        // It is still NOT covered by cert-pinning.ts, deliberately and by
        // measurement: the verify proc on the default session is asked about
        // `ollama.com`, `github.com` and `release-assets.githubusercontent.com`
        // for this transfer, and the configured pins describe the user's REMOTE
        // RIGRUN BACKEND, so pinning here would refuse the vendor CDN for every
        // user who set one. This signature check is therefore the attribution
        // control, not a second one — and it was already carrying that weight.
        //
        // Applied to the bundled installer too — a file dropped into
        // resources/ollama is no more trustworthy for having arrived on disk.
        const verdict = await verifyWindowsInstaller(tmpPath, OLLAMA_EXPECTED_SIGNER);
        if (!verdict.trusted) {
          log.error(
            `Setup: REFUSING to launch Ollama installer — ${verdict.reason ?? 'untrusted'} ` +
              `(status=${verdict.status})`,
          );
          try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
          if (!sender.isDestroyed()) {
            sender.send('setup:install-status', { status: 'error' });
          }
          return {
            success: false,
            // FINISH.md P0-194. This used to end "Install Ollama manually from
            // ollama.com." — a refusal that hands the user an errand, and the
            // worst possible one: it sends somebody whose download just failed
            // an integrity check off to fetch the same bytes with no check at
            // all. RigRun refuses the binary AND keeps the remedy in-app.
            error:
              'The Ollama installer failed its code-signature check and was not run. ' +
              'RigRun will not run a binary it cannot attribute to Ollama. ' +
              'Try the install again, or point RigRun at a model server you already run ' +
              'in Settings -> Backend.',
          };
        }
        log.info(`Setup: Ollama installer signature verified (${verdict.subject})`);

        // Wave 5D: Launch installer visibly so the user sees the UAC prompt.
        // The silent /S flag suppresses UAC which confuses non-technical users.
        if (!sender.isDestroyed()) {
          sender.send('setup:install-status', { status: 'installing' });
        }
        const openErr = await shell.openPath(tmpPath);
        if (openErr) {
          log.error('Failed to launch Ollama installer:', openErr);
          // P0-194: "install Ollama manually" was the same errand in one word.
          return {
            success: false,
            error:
              'RigRun downloaded and verified the Ollama installer but could not launch it. ' +
              'Try the install again, or point RigRun at a model server you already run ' +
              'in Settings -> Backend.',
          };
        }

        // Wait for installer to finish by polling for the Ollama binary
        // (shell.openPath returns immediately, installer runs independently)
        let binary: string | null = null;
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 2000));
          binary = findOllamaBinary();
          if (binary) break;
        }

        // Clean up installer after a delay (it may still be in use)
        setTimeout(() => {
          try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        }, 10000);

        return { success: binary !== null };
      } catch (err) {
        // P0-301. A cancel and a dropped connection arrive as the same stream
        // error, and "Installation failed" is a false statement about a
        // transfer the user stopped on purpose — the same distinction
        // `cancelledByUser` draws for the model pull.
        if (installCancelledByUser) {
          log.info('Setup: Ollama installer download cancelled by user; partial file removed');
          try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
          if (!event.sender.isDestroyed()) {
            event.sender.send('setup:install-status', { status: 'cancelled' });
          }
          return { success: false, cancelled: true };
        }
        log.error('Ollama installation failed:', err);
        // Clean up partial download on error
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        return { success: false, error: 'Installation failed. Please check the logs for details.' };
      } finally {
        installingOllama = false;
        activeInstallDownload = null;
      }
    }

    return { success: false, error: 'Auto-install not supported on this platform' };
  });
}
