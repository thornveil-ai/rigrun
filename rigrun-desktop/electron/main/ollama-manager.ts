// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn, execFileSync, ChildProcess } from 'child_process';
import os from 'os';
import path from 'path';
import fs from 'fs';
import log from 'electron-log';
import { pinnedFetch } from './net-fetch';
import { evaluateEgressLogged } from './egress-policy';

// ---------------------------------------------------------------------------
// WHICH OLLAMA IS "THE" OLLAMA -- FINISH.md P0-213
//
// THE DEFECT
// ----------
// This module was written around a module-level constant:
//
//     const OLLAMA_API = 'http://127.0.0.1:11434';
//
// and every function in it -- the readiness probe, the model list, the pull,
// and the supervisor that decides whether to spawn `ollama serve` -- addressed
// that constant. Nothing here ever read `chat_backend.base_url`, which is the
// field go-server publishes on /health to say which model server chat was
// ACTUALLY retargeted at (internal/server/chat_backend_status.go: the server
// probes its configured address, and when that does not answer it sweeps and
// ADOPTS whatever does).
//
// So on any machine where the engine is not loopback -- a tailnet rig, a second
// box, a container, `OLLAMA_HOST` pointed anywhere -- the desktop supervised one
// process while the router talked to another, and every status this module
// reported was about the wrong machine:
//
//   - `isOllamaRunning()` said false while chat streamed perfectly.
//   - `ensureOllamaRunning()` SPAWNED a second, local `ollama serve` that
//     nothing would ever send a token to, and then reported it as the engine.
//   - `listModels()` returned this machine's models, not the ones chat can use,
//     so the wizard offered to download models the engine already had.
//   - `getModelStoreInfo()` measured free space on THIS disk for a pull that
//     lands on the ENGINE's disk.
//
// It is the rolling-alias defect again (P3-82): everything reports healthy
// because each half is honest about a different machine.
//
// WHAT THIS DOES INSTEAD
// ----------------------
// One resolver, `getEngineEndpoint()`, is the single definition of "the
// engine", and it FOLLOWS THE ROUTER. Precedence, highest first:
//
//   1. `chat_backend.base_url` from /health, pushed in by the readiness watch
//      that is already polling it. This is the address chat is pointed at right
//      now, which is the only address whose health is worth reporting.
//   2. `OLLAMA_HOST`, Ollama's own convention for "the engine is over there".
//   3. `http://127.0.0.1:11434`, the assumption -- now labelled as one.
//
// And the supervisor SUPERVISES NOTHING IT DID NOT START. When the resolved
// endpoint is not on this machine, `ensureOllamaRunning()` does not spawn: it
// probes the remote address and says where it looked. Starting a local engine
// that the router will never use is not a fallback, it is a second wrong answer.
//
// `stopOllama()` needed no change and gets none -- it was already gated on
// `weStartedOllama`, which is now guaranteed to stay false in the remote case.
//
// WHAT THE USER SEES. `getEngineStatus()` carries the host and the SOURCE of
// the address across IPC, so the engine step and the download confirmation can
// name the machine that is answering instead of implying it is this one.
// ---------------------------------------------------------------------------

/** The address used when nothing better is known. An assumption, not a fact. */
export const DEFAULT_OLLAMA_API = 'http://127.0.0.1:11434';

/**
 * Where the engine address came from. Rendered, not just logged: "Ollama is
 * running" means something different when the address was adopted by the router
 * than when it was assumed by this file.
 */
export type EngineSource =
  /** The router swept, found a model server, and retargeted chat at it. */
  | 'router-adopted'
  /** The router's configured backend answered, or is the one it will retry. */
  | 'router-configured'
  /** Ollama's own OLLAMA_HOST environment variable. */
  | 'ollama-host-env'
  /** Nothing told us anything; 127.0.0.1 is a guess. */
  | 'assumed-local';

export interface EngineEndpoint {
  /** Origin, no trailing slash. */
  url: string;
  /** `host:port` for a person to read. */
  host: string;
  source: EngineSource;
  /**
   * True only when the address is this machine's loopback.
   *
   * This is the field that decides whether anything is supervised. It is
   * derived from the URL, never assumed from `source`: a router-configured
   * address can perfectly well BE loopback, and an assumed one cannot be
   * anything else.
   */
  onThisMachine: boolean;
}

/** The last thing /health said about the chat backend, or null if never asked. */
let routerChatBackend: { state: string; baseUrl: string } | null = null;

/**
 * Record what the router says its chat backend is.
 *
 * Pushed in by `backend-readiness.ts`, which already polls /health for the life
 * of the process, rather than fetched here: a second poller is a second chance
 * for the two to disagree, which is the defect this whole block exists to fix.
 *
 * Every one of the four states carries a meaningful address. `adopted` and
 * `ready` name the server that is answering; `searching` and `none` name the
 * address that is being retried -- and reporting on 127.0.0.1 while the router
 * retries a tailnet host is the same lie in a quieter voice. So the address is
 * taken from any state that supplies one; only the SOURCE label distinguishes
 * them.
 */
export function setRouterChatBackend(next: { state?: string; baseUrl?: string } | null): void {
  if (!next || typeof next.baseUrl !== 'string' || !next.baseUrl.trim()) {
    routerChatBackend = null;
    return;
  }
  routerChatBackend = { state: String(next.state ?? ''), baseUrl: next.baseUrl.trim() };
}

/** Test seam and shutdown hygiene: forget what the router said. */
export function resetRouterChatBackend(): void {
  routerChatBackend = null;
}

/**
 * Whether a hostname is this machine's loopback.
 *
 * `0.0.0.0` and `::` are BIND addresses that a server prints at itself; dialled
 * from here they reach this machine, so they count as local. Anything else --
 * including a LAN address of this very host -- does not, because "we can spawn
 * and kill the process behind it" is the question being asked, and that is only
 * true of a process we could have started ourselves.
 */
function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '::' || h === '0.0.0.0' || /^127\./.test(h);
}

/** Parse an address into an endpoint, or null when it is not a usable URL. */
function toEndpoint(raw: string, source: EngineSource): EngineEndpoint | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return {
      url: u.origin,
      host: `${u.hostname}:${port}`,
      source,
      onThisMachine: isLoopbackHost(u.hostname),
    };
  } catch {
    return null;
  }
}

/**
 * The engine, as best anyone knows. See the block comment above for the
 * precedence and why it is that way round.
 *
 * Never throws and never returns null: an unparseable router address or a
 * mistyped `OLLAMA_HOST` falls through to the next source rather than taking
 * the app down, and the source label then says which one answered.
 */
/**
 * Fetch the resolved engine, through the network stack that suits its address.
 *
 * FINISH.md P0-2021. Three call sites -- two `/api/tags` and `/api/pull` --
 * used undici's global `fetch` unconditionally, on a written premise that
 * P0-213 had already retired: the engine FOLLOWS THE ROUTER and can be a
 * remote `https:` host. Global fetch consults no session, so that host was
 * reached with Node's bundled roots, no verify proc, no OS trust store and no
 * session proxy, while `net-fetch.ts` asserted no TLS was involved.
 *
 * The choice is made from the endpoint's own `onThisMachine`, which is
 * `isLoopbackHost(hostname)` -- the same bit `toEndpoint()` computed when it
 * parsed the address -- rather than from a second string test here. A remote
 * engine is Chromium's problem; a loopback engine keeps global fetch, which is
 * what the exemption was always right about.
 */
export async function engineFetch(url: string, init?: RequestInit): Promise<Response> {
  if (getEngineEndpoint().onThisMachine) {
    return fetch(url, init);
  }
  return pinnedFetch(url, init);
}

export function getEngineEndpoint(): EngineEndpoint {
  if (routerChatBackend) {
    const source: EngineSource =
      routerChatBackend.state === 'adopted' ? 'router-adopted' : 'router-configured';
    const fromRouter = toEndpoint(routerChatBackend.baseUrl, source);
    if (fromRouter) return fromRouter;
  }

  const fromEnv = process.env.OLLAMA_HOST;
  if (fromEnv && fromEnv.trim()) {
    // Ollama accepts a bare `host:port` here as well as a URL.
    const trimmed = fromEnv.trim();
    const raw = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const parsed = toEndpoint(raw, 'ollama-host-env');
    if (parsed) return parsed;
  }

  return toEndpoint(DEFAULT_OLLAMA_API, 'assumed-local') as EngineEndpoint;
}

/** What the desktop can truthfully say about the engine, for IPC. */
export interface EngineStatus extends EngineEndpoint {
  /** Did the resolved address answer /api/tags just now? */
  running: boolean;
  /**
   * Is this process willing to start and stop that engine?
   *
   * False whenever the engine is somewhere else -- the honest answer to "who is
   * looking after this", and the thing the old code got wrong by never asking.
   */
  supervised: boolean;
}

/** The engine endpoint, probed. The one call the IPC layer needs. */
export async function getEngineStatus(): Promise<EngineStatus> {
  const endpoint = getEngineEndpoint();
  const running = await isOllamaRunning();
  return { ...endpoint, running, supervised: endpoint.onThisMachine };
}

let ollamaProcess: ChildProcess | null = null;
let weStartedOllama = false;
let ensurePromise: Promise<boolean> | null = null;

/**
 * Find the Ollama binary on this system.
 * Checks known install locations first (trusted), then falls back to PATH.
 */
export function findOllamaBinary(): string | null {
  // Check common install locations FIRST (trusted paths) to avoid PATH poisoning.
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const candidates = [
      path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
      path.join(localAppData, 'Ollama', 'ollama.exe'),
      'C:\\Program Files\\Ollama\\ollama.exe',
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
  } else {
    const candidates = ['/usr/local/bin/ollama', '/usr/bin/ollama'];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
  }

  // Fall back to PATH lookup using execFileSync (no shell interpretation).
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const result = execFileSync(cmd, ['ollama'], { encoding: 'utf-8', timeout: 5000 }).trim();
    if (result) return result.split('\n')[0].trim();
  } catch {
    // Not in PATH
  }

  return null;
}

/**
 * Check whether THE ENGINE is responding -- the address `getEngineEndpoint()`
 * resolves, which on a machine whose router adopted a remote model server is not
 * this machine at all (P0-213).
 */
export async function isOllamaRunning(): Promise<boolean> {
  try {
    const response = await engineFetch(`${getEngineEndpoint().url}/api/tags`, {
      signal: AbortSignal.timeout(3000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Ensure Ollama is running. If not running, start it.
 * Coalesces concurrent calls onto the same in-flight promise.
 * Returns true if Ollama is available after this call.
 */
export async function ensureOllamaRunning(): Promise<boolean> {
  // Coalesce concurrent calls
  if (ensurePromise) return ensurePromise;

  ensurePromise = doEnsureOllamaRunning();
  try {
    return await ensurePromise;
  } finally {
    ensurePromise = null;
  }
}

async function doEnsureOllamaRunning(): Promise<boolean> {
  const endpoint = getEngineEndpoint();

  // Already running?
  if (await isOllamaRunning()) {
    log.info(`Ollama already running at ${endpoint.host} (${endpoint.source})`);
    return true;
  }

  // FINISH.md P0-213. The engine is somewhere else and it is not answering.
  // Spawning `ollama serve` HERE would produce a second engine on a second
  // machine that the router will never send a token to, and this function would
  // then return true -- "the engine is up" -- about a process that is not the
  // engine. Supervise nothing; report the address that was actually tried.
  if (!endpoint.onThisMachine) {
    log.warn(
      `Chat is pointed at ${endpoint.host} (${endpoint.source}) and it did not answer. ` +
        'Not starting a local Ollama: it would not be the engine.',
    );
    return false;
  }

  // Try to start it
  const binary = findOllamaBinary();
  if (!binary) {
    log.warn('Ollama binary not found — cannot auto-start');
    return false;
  }

  log.info(`Starting Ollama: ${binary} serve`);

  // Optimize Ollama for maximum performance:
  // - Flash attention: enables efficient attention computation, 2x effective context
  // - KV cache q8_0: quantized KV cache doubles usable context in same VRAM (negligible quality loss)
  // - Keep alive -1: keeps models loaded permanently, enables KV prefix reuse between turns
  const ollamaEnv = {
    ...process.env,
    OLLAMA_FLASH_ATTENTION: '1',
    OLLAMA_KV_CACHE_TYPE: 'q8_0',
    OLLAMA_KEEP_ALIVE: '-1',
    OLLAMA_NUM_PARALLEL: '2',
  };

  const proc = spawn(binary, ['serve'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
    windowsHide: true,
    env: ollamaEnv,
  });

  ollamaProcess = proc;
  weStartedOllama = true;

  let processExited = false;

  proc.stdout?.on('data', (data: Buffer) => {
    log.debug(`[ollama] ${data.toString().trim()}`);
  });

  proc.stderr?.on('data', (data: Buffer) => {
    log.debug(`[ollama] ${data.toString().trim()}`);
  });

  // Scoped handlers: only null out ollamaProcess if it's still this process
  proc.on('exit', (code) => {
    log.info(`Ollama exited: code=${code}`);
    processExited = true;
    if (ollamaProcess === proc) {
      ollamaProcess = null;
      weStartedOllama = false;
    }
  });

  proc.on('error', (err) => {
    log.error('Failed to start Ollama:', err);
    processExited = true;
    if (ollamaProcess === proc) {
      ollamaProcess = null;
      weStartedOllama = false;
    }
  });

  // Wait for Ollama to become ready (up to 45 seconds — GPU shader
  // compilation on first launch can be slow)
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 500));

    // If the process crashed during startup, bail immediately
    if (processExited) {
      log.warn('Ollama process exited during startup');
      return false;
    }

    if (await isOllamaRunning()) {
      log.info('Ollama is ready');
      return true;
    }
  }

  log.warn('Ollama started but did not become ready in time');
  // Clean up the process that never became ready
  if (ollamaProcess === proc) {
    killProcess(proc);
    ollamaProcess = null;
    weStartedOllama = false;
  }
  return false;
}

/** Kill a child process, handling Windows process trees. */
function killProcess(proc: ChildProcess): void {
  if (process.platform === 'win32' && proc.pid) {
    try {
      execFileSync('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { stdio: 'ignore' });
    } catch {
      try { proc.kill('SIGKILL'); } catch { /* already dead */ }
    }
  } else {
    try { proc.kill('SIGKILL'); } catch { /* already dead */ }
  }
}

/**
 * Stop Ollama if we started it.
 */
export function stopOllama(): void {
  if (!ollamaProcess || !weStartedOllama) return;

  log.info('Stopping Ollama...');
  const proc = ollamaProcess;
  ollamaProcess = null;
  weStartedOllama = false;

  if (process.platform === 'win32' && proc.pid) {
    try {
      execFileSync('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { stdio: 'ignore' });
    } catch {
      try { proc.kill('SIGKILL'); } catch { /* already dead */ }
    }
  } else {
    proc.kill('SIGTERM');
    // Force kill after 3 seconds
    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* already dead */ }
    }, 3000);
    killTimer.unref();
    proc.on('exit', () => clearTimeout(killTimer));
  }
}

/**
 * List the models THE ENGINE has -- P0-213.
 *
 * Addressed at the resolved endpoint, because the question the callers are
 * actually asking is "which models can chat use", and chat uses the engine the
 * router adopted. Answering it from this machine's store while chat runs on
 * another is what made the wizard offer to download models the engine already
 * had, and mark as installed models chat could not reach.
 */
export async function listModels(): Promise<Array<{ name: string; size: number }>> {
  try {
    const response = await engineFetch(`${getEngineEndpoint().url}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return [];
    const data = (await response.json()) as { models?: Array<{ name: string; size: number }> };
    return (data.models || []).map((m) => ({ name: m.name, size: m.size }));
  } catch {
    return [];
  }
}

/**
 * Pull a model from Ollama registry. Calls onProgress with download status.
 * Accepts an optional AbortSignal to cancel the pull.
 * Returns true on success.
 */
/**
 * The outcome of a pull, with the REASON when it failed — FINISH.md P0-194.
 *
 * It used to be a bare boolean, so every cause reached the user as the same
 * sentence: a full disk, a tag that does not exist, and a dropped connection
 * were indistinguishable. P0-194 makes that RigRun's problem to state rather
 * than the user's to go and diagnose elsewhere, and a cause nobody carried
 * across the IPC boundary cannot be stated.
 *
 * `reason` is Ollama's own words, which is the only thing here that actually
 * knows what went wrong. The renderer classifies it; this does not, because a
 * classification made in two places is a classification that disagrees.
 */
export interface PullResult {
  success: boolean;
  reason?: string;
  /** True when the pull ended because it was cancelled, not because it broke. */
  cancelled?: boolean;
}

export async function pullModel(
  modelName: string,
  /**
   * `digest` names the LAYER these byte counts belong to — P0-188.
   *
   * Ollama's /api/pull stream reports `completed`/`total` per blob, not per
   * model, and it restarts both at each new layer. Forwarding only the pair
   * left the renderer unable to tell "layer 1 of 4 finished" from "the model
   * finished", and it guessed the second. This is the field that makes the
   * distinction possible; it is absent on the manifest and verify phases,
   * which carry no byte counts either.
   */
  onProgress: (status: string, completed: number, total: number, digest?: string) => void,
  signal?: AbortSignal,
): Promise<PullResult> {
  // FINISH.md P3-156 -- A FOURTH EGRESS PATH, BY PROXY.
  //
  // The request this function makes is to `http://127.0.0.1:11434/api/pull`,
  // which is LOCAL. The Ollama daemon then fetches gigabytes from a registry on
  // the internet. So the destination host is loopback and the effect is an
  // internet download, and every check that reasons about where the request
  // GOES is blind to it -- including [[P0-96]]'s own census, which is why this
  // path is not in it.
  //
  // THE GENERALISABLE PART, and the reason this comment is longer than the
  // code: THE POLICY QUESTION IS WHAT THE LOCAL SERVICE WILL DO NEXT, NOT WHERE
  // THE REQUEST GOES. Any future main-process call that asks a local daemon to
  // go and get something has the same shape and will pass the same host checks.
  //
  // `component-download` is the kind the policy already declares for exactly
  // this -- "app-initiated download of a component/installer from the
  // internet". Before this call site it had ZERO callers: the vocabulary had
  // been written for a gate nobody had wired, which is the dominant defect
  // shape in this repository wearing a policy costume.
  //
  // WHAT THIS DOES NOT COVER, named rather than left to be found:
  //   - `ipc/setup.ts`'s `OllamaSetup.exe` download, which is a DIRECT egress
  //     and a separate call site;
  //   - `shell.openExternal` from `setWindowOpenHandler` / `will-navigate` in
  //     `window.ts`. 30D left those deliberately -- the user authored the URL
  //     and it carries no document content -- and in a hard air-gap posture
  //     that judgement is arguable. It is a decision, not an oversight, and
  //     this change does not take it.
  const egress = evaluateEgressLogged('component-download', 'ollama-manager:pullModel');
  if (!egress.allowed) {
    // The policy's own sentence, not a house one: it names the posture or the
    // classification that refused, which is the fact the user needs and the
    // only one this layer knows.
    return { success: false, reason: egress.reason };
  }

  try {
    // P0-213: the pull goes to the ENGINE, so its bytes land on the engine's
    // disk. `getModelStoreInfo()` says so rather than measuring this one.
    const response = await engineFetch(`${getEngineEndpoint().url}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: modelName, stream: true }),
      signal,
    });

    if (!response.ok || !response.body) {
      return { success: false, reason: `Ollama answered HTTP ${response.status}` };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // Ollama's /api/pull NDJSON stream signals failure with an {"error": ...}
    // line and success with a final {"status":"success"}. Previously this
    // function ignored both and always returned true, so a failed pull (bad
    // tag, network) reported "Model Ready!" and the first chat then failed.
    let pullError: string | null = null;
    let sawSuccess = false;

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line) as {
          status?: string;
          completed?: number;
          total?: number;
          digest?: string;
          error?: string;
        };
        if (event.error) {
          pullError = event.error;
          return;
        }
        if (event.status === 'success') sawSuccess = true;
        onProgress(event.status || 'downloading', event.completed || 0, event.total || 0, event.digest);
      } catch {
        // Skip malformed lines
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) handleLine(line);
    }
    // Flush any remaining buffered data (incomplete multi-byte + final line).
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);

    if (pullError) {
      log.error(`Model pull failed for ${modelName}: ${pullError}`);
      return { success: false, reason: pullError };
    }
    // Treat a stream that ended without an explicit success marker as failure —
    // never report a model as ready unless Ollama confirmed it.
    if (!sawSuccess) {
      log.error(`Model pull for ${modelName} ended without a success marker`);
      return {
        success: false,
        reason: 'the download ended before Ollama confirmed the model was complete',
      };
    }
    return { success: true };
  } catch (err) {
    if (signal?.aborted) {
      log.info(`Model pull cancelled: ${modelName}`);
      return { success: false, cancelled: true };
    }
    log.error(`Failed to pull model ${modelName}:`, err);
    return { success: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Where a pull lands, and whether there is room for it — FINISH.md P0-188
// ---------------------------------------------------------------------------

/**
 * What the confirmation dialog needs to be able to say out loud before a
 * multi-gigabyte pull starts.
 *
 * `confirmed` is the load-bearing field. Ollama exposes no API for its own
 * store location, so this is DERIVED — and a derived path stated as fact is
 * exactly the class of claim this codebase keeps having to walk back (P0-134,
 * P3-240). So the derivation reports whether it actually found the directory,
 * and the renderer has two different sentences for the two cases. A path that
 * was not found is described as the normal location, not as this machine's.
 *
 * `freeBytes` is `null` for "could not read", never 0 — 0 is a real disk state
 * and would read as "no room" on a machine that has plenty.
 */
export interface ModelStoreInfo {
  path: string;
  confirmed: boolean;
  source: 'env' | 'home' | 'system' | 'remote';
  freeBytes: number | null;
  /**
   * `host:port` of the engine when it is NOT this machine -- FINISH.md P0-213.
   *
   * Absent means the pull lands here. Present means everything else on this
   * object is about a disk this process cannot see, which is why `confirmed` is
   * false and `freeBytes` is null in that case: the old code resolved
   * `~/.ollama/models` and `statfs`'d THIS volume for a transfer that was going
   * to land on the engine's, then handed both to a confirmation dialog that
   * printed them as facts about the download the user was about to approve.
   * A free-space figure for the wrong disk is worse than none.
   */
  engineHost?: string;
}

/**
 * Resolve Ollama's model store, in the order Ollama itself resolves it:
 * `OLLAMA_MODELS` wins, otherwise `~/.ollama/models`, and on Linux a
 * systemd-service install keeps it under the `ollama` service account at
 * /usr/share/ollama/.ollama/models instead.
 */
export function resolveModelStore(): { path: string; confirmed: boolean; source: ModelStoreInfo['source'] } {
  const fromEnv = process.env.OLLAMA_MODELS;
  if (fromEnv && fromEnv.trim()) {
    const p = fromEnv.trim();
    return { path: p, confirmed: existsDir(p), source: 'env' };
  }

  const home = path.join(os.homedir(), '.ollama', 'models');
  if (existsDir(home)) return { path: home, confirmed: true, source: 'home' };

  if (process.platform === 'linux') {
    const service = '/usr/share/ollama/.ollama/models';
    if (existsDir(service)) return { path: service, confirmed: true, source: 'system' };
  }

  // Nothing on disk yet — a first run, before Ollama has pulled anything.
  // Report the home path as UNCONFIRMED rather than asserting it.
  return { path: home, confirmed: false, source: 'home' };
}

function existsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Free space on the volume that holds `p`, in bytes, or null if it cannot be
 * read.
 *
 * Walks up to the nearest existing ancestor: on a first run the model store
 * does not exist yet, and statfs on a missing path fails — but the volume it
 * would live on is the thing being measured, and that volume is readable.
 */
export function freeBytesFor(p: string): number | null {
  let dir = path.resolve(p);
  for (let i = 0; i < 16; i++) {
    try {
      const st = fs.statfsSync(dir);
      return st.bavail * st.bsize;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
  return null;
}

/** The whole answer: where a pull lands and how much room is left there. */
export function getModelStoreInfo(): ModelStoreInfo {
  // P0-213. A pull is issued against the ENGINE, so when the engine is
  // elsewhere the store is elsewhere too and nothing on this filesystem
  // describes it. Say that, rather than describing the wrong disk confidently.
  const endpoint = getEngineEndpoint();
  if (!endpoint.onThisMachine) {
    return {
      path: '',
      confirmed: false,
      source: 'remote',
      freeBytes: null,
      engineHost: endpoint.host,
    };
  }

  const resolved = resolveModelStore();
  return { ...resolved, freeBytes: freeBytesFor(resolved.path) };
}
