// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn, execFileSync, ChildProcess } from 'child_process';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { app, safeStorage } from 'electron';
import log from 'electron-log';
import Store from 'electron-store';
import {
  BACKEND_PORT_ENV_VAR,
  DEFAULT_BACKEND_PORT,
  describeResolution,
  isUsable,
  offendingPortValue,
  resolveBackendPort,
  resolveRollingAliasPort,
  describeAliasResolution,
  aliasFailureNeedsDialog,
  isAliasUsable,
  isRollingAliasDisabled,
  ROLLING_ALIAS_DISABLE_ENV_VAR,
  ROLLING_ALIAS_PORT_ENV_VAR,
} from './backend-port';
import { setRollingAliasPort } from './constants';
import { resolveDataDir, isDataDirRedirected } from './data-dir';
import { readPreferenceOutcome } from './ipc/preferences';
import {
  describeLocalCredentialFailure,
  isReissuable,
  loadLocalCredential,
} from './local-credential';

/**
 * Read the persisted AU-9 audit HMAC key, if this install has one.
 *
 * WHY THIS FILE NO LONGER MINTS A KEY IT CANNOT PROVE (FINISH.md P0-68(1))
 * ------------------------------------------------------------------------
 * It used to mint in two places, and both could hand the backend a key that
 * lived exactly one session:
 *
 *   - the persist step was wrapped in a try/catch that logged "using an
 *     ephemeral one for this session" and RETURNED THE UNPERSISTED KEY;
 *   - a "last-resort guarantee" at the spawn site minted
 *     crypto.randomBytes(32) whenever the secure store failed to construct.
 *
 * A key that changes every session is the exact mechanism of P0-63: every
 * record written under the previous key then fails its content signature, and
 * `rigrun audit verify-integrity` reports
 *
 *   CRITICAL: audit-log line 1 fails its content signature under every retained
 *   key — the record was modified or forged without the HMAC key
 *
 * i.e. the tool accuses the user of tampering with their own evidence. Rarer
 * than the README path P0-63 fixed, identical failure.
 *
 * There was a third, worse path in the same function. The read tried
 * `rec.enc && safeStorage.isEncryptionAvailable()`, and when a record was
 * encrypted but the session had NO safeStorage backend, neither branch matched
 * and it fell through to generate — and then `prefStore.set` OVERWROTE the
 * encrypted record with a fresh key. That is not a session rotation, it is the
 * PERMANENT destruction of the only copy of the key the existing chain was
 * signed under. A decrypt failure took the same path. Hence the three-state
 * read below: "absent" and "unreadable" are different answers, and only the
 * first of them is safe to write over.
 *
 * WHAT HAPPENS INSTEAD
 * --------------------
 * Every key this file hands over is one it has PROVED will still be there next
 * launch — written, then read back through the same path the next launch uses,
 * and discarded if those disagree (mintDurableAuditHmacKey). "set() did not
 * throw" is not proof; a store that accepts a write and drops it looks
 * identical to a working one until the restart that loses the chain.
 *
 * When that proof fails, the desktop hands over NOTHING, and this is now a safe
 * answer rather than a fatal one. The premise the old code was built on has
 * expired: its comment said "the Go backend ... does NOT self-generate one",
 * true when written, false since P0-63. cmd/serve/audit_key.go
 * (ensureAuditHMACKey, wired in cmd/serve/main.go ahead of the protector)
 * provisions a durable key file — 32 crypto/rand bytes, O_EXCL, owner-only, in
 * the audit directory — whenever nothing is configured, and refuses to start if
 * it cannot. So "no key from the desktop" now means "the server owns the key",
 * not "the backend dies".
 *
 * Both halves are deliberate. The desktop still mints for a fresh install
 * because safeStorage encrypts the key AT REST, so copying the profile off the
 * machine does not also copy a usable signing key; the server's file sits in
 * the same directory as the log it authenticates. Deferring to the server in
 * every case would have been simpler and would have quietly weakened AU-9 for
 * every future install, which is the kind of degradation that is supposed to be
 * argued for, not inherited.
 *
 * None of the three fallbacks is silent: each one logs at error level, names
 * what failed, and says which key the session will actually sign under.
 */
type StoredAuditKey = { enc: boolean; val: string };

/**
 * Three states, and the third is the entire point of this type. A record that
 * EXISTS but cannot be read this session is not the same as no record, and must
 * never be treated as one — writing over it destroys the chain's only key.
 */
type StoredAuditKeyRead =
  | { state: 'absent' }
  | { state: 'present'; key: string }
  | { state: 'unreadable'; why: string };

function readStoredAuditHmacKey(prefStore: Store): StoredAuditKeyRead {
  let rec: StoredAuditKey | undefined;
  try {
    rec = prefStore.get('audit_hmac_key') as StoredAuditKey | undefined;
  } catch (e) {
    return { state: 'unreadable', why: `the secure store could not be read (${String(e)})` };
  }

  if (!rec || !rec.val) return { state: 'absent' };
  if (!rec.enc) return { state: 'present', key: rec.val };

  if (!safeStorage.isEncryptionAvailable()) {
    return {
      state: 'unreadable',
      why: 'the stored key is OS-encrypted but this session has no safeStorage backend '
        + '(on Linux this usually means no keyring/secret-service is running)',
    };
  }
  try {
    return { state: 'present', key: safeStorage.decryptString(Buffer.from(rec.val, 'base64')) };
  } catch (e) {
    return { state: 'unreadable', why: `the stored key could not be decrypted (${String(e)})` };
  }
}

/**
 * The audit HMAC key to hand the backend, or null to let the backend provision
 * its own durable key file.
 *
 * Null is a legitimate, safe answer — NOT a failure to be papered over by the
 * caller. See the block comment above.
 */
export function auditHmacKeyForBackend(prefStore: Store): string | null {
  const stored = readStoredAuditHmacKey(prefStore);

  switch (stored.state) {
    case 'present':
      return stored.key;

    case 'unreadable':
      // Loud, and specific about the consequence, because this is the one case
      // where a user with existing history can end up with records under two
      // different keys. Leaving the record untouched is what keeps the OTHER
      // half recoverable: fix the keyring, restart, and the stored key is read
      // again. Overwriting it would have made that impossible.
      log.error(
        `AU-9: this install has a stored audit HMAC key, but ${stored.why}. `
        + 'Leaving the stored key untouched and starting the backend without it — the server '
        + 'will sign this session under its own durable key file (~/.rigrun/.audit_hmac_key), '
        + 'so records from this session verify under that key rather than the stored one.',
      );
      return null;

    default:
      // Absent: a fresh install. Mint one — but only hand it over once the
      // store has PROVED it will still be there next launch.
      return mintDurableAuditHmacKey(prefStore);
  }
}

/**
 * Mint a key, persist it, and prove the persistence before returning it.
 *
 * The proof is the whole difference between this and the defect. The old code
 * treated "prefStore.set() did not throw" as success, and when it DID throw it
 * returned the key anyway with a warning. Both roads ended at a key that signed
 * this session and was gone by the next one.
 *
 * Here the only way a key is returned is if reading the store back yields the
 * SAME key just written — which is exactly the question that matters ("will the
 * next launch get this key?"), asked through the very read path the next launch
 * will use. Anything else returns null, and the server provisions its own
 * durable key file instead.
 *
 * Minting here rather than deferring to the server in every case is deliberate.
 * The server's key file lives in the audit directory, beside the log it
 * authenticates. The desktop can do better: safeStorage encrypts the key at
 * rest, so copying the profile off the machine does not also copy a usable
 * signing key. Giving that up for every future install would be a silent
 * downgrade of AU-9, and the defect never required it — the defect was minting
 * keys that did not persist, not minting keys at all.
 */
function mintDurableAuditHmacKey(prefStore: Store): string | null {
  const key = crypto.randomBytes(32).toString('hex'); // 64 hex chars = 256-bit

  try {
    if (safeStorage.isEncryptionAvailable()) {
      prefStore.set('audit_hmac_key', {
        enc: true,
        val: safeStorage.encryptString(key).toString('base64'),
      } as StoredAuditKey);
    } else {
      prefStore.set('audit_hmac_key', { enc: false, val: key } as StoredAuditKey);
    }
  } catch (e) {
    log.error(
      'AU-9: a new audit HMAC key could not be persisted, so it is being DISCARDED rather '
      + 'than used for this session — a key that does not survive a restart makes every '
      + 'record it signed report itself as forged. The backend will provision its own '
      + 'durable key file instead.', e,
    );
    return null;
  }

  // Prove it, through the same read the next launch performs. A store that
  // accepts a write and does not keep it is indistinguishable from a working
  // one right up until the restart that loses the chain.
  const readback = readStoredAuditHmacKey(prefStore);
  if (readback.state !== 'present' || readback.key !== key) {
    log.error(
      'AU-9: a new audit HMAC key was written but did not read back identically '
      + `(${readback.state}), so it is being DISCARDED — it would not have survived a `
      + 'restart. The backend will provision its own durable key file instead.',
    );
    return null;
  }

  log.info('AU-9: provisioned a new persistent audit HMAC key for this install.');
  return key;
}

let backendProcess: ChildProcess | null = null;
let restartCount = 0;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let stableTimer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
const MAX_RESTARTS = 3;
const RESTART_DELAY_MS = 2000;
const STABLE_THRESHOLD_MS = 30000; // Reset restart count after 30s of stable running

/**
 * The port this process settled on, resolved once per app run.
 *
 * Sticky on purpose: the crash-restart path below calls startBackend() again,
 * and re-resolving there could walk the backend onto a third port mid-session
 * while the renderer is still pointed at the second one.
 */
let resolvedPort: number | null = null;

/**
 * A message the user is owed about how startup went — a moved port, or a
 * refusal to start.
 *
 * index.ts drains this AFTER the main window exists and shows it without
 * blocking. That is the whole point of the indirection: the code this replaced
 * called dialog.showErrorBox() — which is SYNCHRONOUS — from inside
 * app.whenReady() before any window was created, so a busy port froze the
 * startup chain permanently. Verified against the installed 0.2.0 build on
 * 2026-08-24: the log stopped at the port-conflict line and the only window the
 * process ever owned was titled "Error". See FINISH.md P5-24.
 */
export interface StartupNotice {
  level: 'info' | 'error';
  title: string;
  body: string;
}
/**
 * Notices raised before index.ts registered its sink, in the order they were
 * raised.
 *
 * P0-1622. This was a
 * single `StartupNotice | null` slot and `raiseNotice` assigned to it, so the
 * SECOND parked notice silently overwrote the first — while the function's own
 * comment three lines below promised "never dropped".
 *
 * It is not a hypothetical ordering: `startBackend` raises the moved-port
 * notice and then, ~20 lines later and still before any window exists, raises
 * the Rolling-Memory-alias notice. A user whose 8787 was taken AND whose 8096
 * is held was told about the alias and never about the move — the one of the
 * two that changes the address their browser, their scripts and their Settings
 * pane have to use.
 *
 * NOT CAPPED, deliberately. A cap is a silent drop with a number on it, which
 * is the defect this array exists to remove; the raisers are four enumerable
 * sites that each fire at most once per start, and the only one that can fire
 * repeatedly (the give-up-on-restarts path) runs minutes after the sink is
 * registered, where nothing parks at all.
 */
let startupNotices: StartupNotice[] = [];
let noticeListener: ((n: StartupNotice) => void) | null = null;

/**
 * Raise a notice. Delivered straight to the listener when index.ts has already
 * registered one (the give-up-on-restarts path fires minutes after startup),
 * parked otherwise so the first drain picks it up. Either way, never dropped,
 * and never shown before there is a window to show it over.
 */
function raiseNotice(n: StartupNotice): void {
  if (noticeListener) {
    noticeListener(n);
    return;
  }
  startupNotices.push(n);
}

/**
 * Raise a notice from outside this module.
 *
 * Added for FINISH.md P0-112: index.ts has to be able to tell the user that the
 * server it just started did not provision the credential the app signs in
 * with, and that has to reach the same dialog every other startup problem uses.
 * This one runs after registration, where notices are delivered straight
 * through; P0-1622 made the parked path keep every notice too, so a caller that
 * ran earlier no longer has to be the only one.
 */
export function raiseStartupNotice(n: StartupNotice): void {
  raiseNotice(n);
}

/**
 * Take the OLDEST parked startup notice, if any. Returns null once the parked
 * queue is empty.
 *
 * P0-1622: oldest-first, because the notices are raised in the order the
 * startup sequence learned them and that is the order they make sense in.
 */
export function consumeStartupNotice(): StartupNotice | null {
  return startupNotices.shift() ?? null;
}

/**
 * Register the sink for startup notices and immediately drain anything parked.
 * index.ts calls this once the main window exists.
 */
export function onStartupNotice(cb: (n: StartupNotice) => void): void {
  noticeListener = cb;
  // P0-1622: drain ALL of them, not just the newest. The sink is assigned
  // first, so a notice raised from inside `cb` is delivered straight through
  // rather than re-parked behind the drain that is still running.
  for (let pending = consumeStartupNotice(); pending !== null; pending = consumeStartupNotice()) {
    cb(pending);
  }
}

// ---------------------------------------------------------------------------
// THE RESTART, ANNOUNCED
//
// FINISH.md P0-1762 / P0-1659. This supervisor restarts the backend on any
// crash, and `cmd/serve/main.go` builds its JWT service with no
// `PrivateKeyPath` -- so `rsa.GenerateKey` runs on every process start and the
// new server verifies NOTHING the old one signed. The refresh token dies too,
// but NOT for that reason (FINISH.md P1-2521): it is an opaque random string
// carrying no signature, and it dies because `auth.NewRefreshTokenStore()` is
// an in-memory map that starts empty. Every restart below is therefore a
// sign-out the product performs on itself, by two mechanisms rather than one.
//
// Measured on the packaged app, 63D: after a kill-by-PID the supervisor
// restarted the backend, `/health` answered again, and `main.log` contains no
// second `auth:login-local`. The window went on showing the composer, the next
// message 401'd, and the typed message was lost.
//
// This is the fact the rest of the app was missing. It is published as an
// EVENT rather than inferred from readiness, because a readiness transition
// from 'gone' back to 'ready' is a guess about what happened in between and
// this is a certainty: this process started that process.
//
// The durable-key half of P0-1659 -- persisting a signing key so a restart does
// not revoke anything -- is a security posture with an owner decision attached,
// and is deliberately NOT what this does.
// ---------------------------------------------------------------------------

export interface BackendRestartEvent {
  /**
   * Increments once per restart, starting at 1. A renderer that is re-created
   * (a reload, a crash-restore) uses it to tell a fresh restart from one it has
   * already handled.
   */
  generation: number;
  /** Why: 'crash', 'spawn-error', or a caller-supplied word for a deliberate one. */
  reason: string;
}

let backendGeneration = 0;
let restartListeners: ((e: BackendRestartEvent) => void)[] = [];

/**
 * Subscribe to backend restarts. Returns an unsubscribe function.
 *
 * NO REPLAY on subscribe, unlike onBackendReadiness. Readiness is a STATE and a
 * late subscriber needs the current one; this is an EVENT, and re-delivering an
 * old restart would drive a sign-in for a session that has since been replaced.
 */
export function onBackendRestarted(cb: (e: BackendRestartEvent) => void): () => void {
  restartListeners.push(cb);
  return () => {
    restartListeners = restartListeners.filter((l) => l !== cb);
  };
}

/** How many times this process has restarted the backend. */
export function getBackendGeneration(): number {
  return backendGeneration;
}

function announceRestart(reason: string): void {
  backendGeneration += 1;
  const event: BackendRestartEvent = { generation: backendGeneration, reason };
  log.warn(
    `Backend restart ${event.generation} (${reason}): every access token the previous ` +
      'process signed is unverifiable (the server mints a new RSA key on each start) and ' +
      'every refresh token it issued is unknown to the new one (the refresh store is in ' +
      'memory), so the session is gone by both routes (FINISH.md P0-1659, P1-2521).',
  );
  for (const listener of [...restartListeners]) {
    try {
      listener(event);
    } catch (err) {
      log.warn('a backend-restart listener threw:', err);
    }
  }
}

/**
 * Restart the backend NOW, from outside the crash path.
 *
 * FINISH.md P0-1761. The one caller is the credential-reissue handler, and the
 * state it runs in is precisely the one where the ordinary supervisor has
 * stopped trying: three crashes, "Backend gave up", an inert Check again. So
 * the restart budget is RESET here -- without that, the press would be the
 * silently-does-nothing button it exists to replace.
 *
 * Returns whether a start was attempted. `false` means this process is shutting
 * down, which is the only state in which restarting would be wrong.
 */
export function restartBackendNow(reason: string): boolean {
  if (stopping) return false;

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (backendProcess) stopBackend();
  // stopBackend() sets `stopping`, which would make the supervisor treat the
  // next exit as deliberate and the next start as forbidden. This is a restart,
  // not a shutdown.
  stopping = false;
  restartCount = 0;

  announceRestart(reason);
  void startBackend();
  return true;
}

/** Test hook: forget the listener, any parked notices, and the resolved port. */
export function __resetBackendProcessStateForTests(): void {
  noticeListener = null;
  startupNotices = [];
  resolvedPort = null;
  backendGeneration = 0;
  restartListeners = [];
}

/** The port the backend is on. Null before startBackend() has resolved one. */
export function getBackendPort(): number | null {
  return resolvedPort;
}

export type BackendStartStatus =
  | 'started'
  | 'already-running'
  | 'binary-missing'
  | 'port-unavailable';

export interface BackendStartResult {
  status: BackendStartStatus;
  /** Present whenever a port was successfully resolved. */
  port: number | null;
  /** True when the backend is NOT on the default port because it was taken. */
  moved: boolean;
  /**
   * Why the backend did not start, in the resolver's own words, when it did not.
   *
   * FINISH.md P3-279. This sentence already existed — describeResolution()
   * produces it and it names the offending value verbatim — and it went to
   * exactly two places: electron-log, and a modal the user dismisses. The screen
   * they are then left looking at was handed a GENERIC sentence written at the
   * call site instead. So the one statement that said what actually went wrong
   * never reached the surface that had to explain it.
   */
  detail?: string;
  /**
   * The port VALUE the caller supplied that could not be used — `not-a-port`,
   * `9999`, or the list of ports tried.
   *
   * Separate from `detail` because the screen has to be able to name it on its
   * own, in its own sentence, rather than hoping a paragraph of remediation text
   * gets read. See offendingPortValue() in backend-port.ts.
   */
  offendingPort?: string;
}

/**
 * Get the path to the Go backend binary.
 * In production: bundled in app resources via extraResources.
 * In dev: expects the binary built separately in the go-server directory.
 */
export function getBackendPath(): string {
  if (app.isPackaged) {
    const ext = process.platform === 'win32' ? '.exe' : '';
    return path.join(process.resourcesPath, 'backend', `rigrun-server${ext}`);
  }

  // Dev mode: look for the binary relative to the project.
  //
  // Both paths below were off by one. At runtime __dirname is
  //   <repo>/rigrun-desktop/electron/main
  // so '..','..','..' lands on <repo> and produced
  //   <repo>/resources/backend/rigrun-server.exe
  // while the binary that `npm run build:backend:win` actually writes is
  //   <repo>/rigrun-desktop/resources/backend/rigrun-server.exe
  // The fallback was one deeper still, resolving to the DRIVE ROOT:
  //   C:\go-server\cmd\serve\serve.exe
  // which is what the log reported. Net effect: in dev the app never
  // found its backend even when the binary was sitting right there, and
  // silently degraded to "external backend mode" -> "offline mode" 30s
  // later. It looked like a backend problem; it was a path join.
  const ext = process.platform === 'win32' ? '.exe' : '';

  // <repo>/rigrun-desktop/resources/backend/rigrun-server.exe
  const devPath = path.join(__dirname, '..', '..', 'resources', 'backend', `rigrun-server${ext}`);
  if (fs.existsSync(devPath)) {
    return devPath;
  }

  // Fallback: <repo>/go-server/. `go build ./cmd/serve` writes the binary
  // named after the package directory into the package dir, so check both
  // that and a repo-root build before giving up.
  const goServerDir = path.join(__dirname, '..', '..', '..', 'go-server');
  for (const candidate of [
    path.join(goServerDir, 'cmd', 'serve', `serve${ext}`),
    path.join(goServerDir, `rigrun-server${ext}`),
    path.join(goServerDir, `serve${ext}`),
  ]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  // Nothing found. Return the canonical dev location so the "not found"
  // log line names the path an operator should actually populate, rather
  // than a drive-root path that was never going to exist.
  return devPath;
}

/**
 * Start the Go backend server as a child process.
 * Spawns with JWT authentication enabled (login required).
 * Pipes stdout/stderr to electron-log.
 *
 * Returns the port it settled on so the caller can point the health probe, the
 * CSP and the renderer at the SAME port. It used to return void and the caller
 * used to not await it, which is the reason the port could not have been made
 * dynamic without changing this signature.
 */
export async function startBackend(): Promise<BackendStartResult> {
  stopping = false;

  const binaryPath = getBackendPath();

  if (!fs.existsSync(binaryPath)) {
    log.warn(`Backend binary not found at ${binaryPath} — running in external backend mode`);
    return { status: 'binary-missing', port: null, moved: false };
  }

  if (backendProcess) {
    log.info('Backend already running, skipping start');
    return {
      status: 'already-running',
      port: resolvedPort,
      moved: resolvedPort !== null && resolvedPort !== DEFAULT_BACKEND_PORT,
    };
  }

  // Resolve the port ONCE per app run; the crash-restart path reuses it (see
  // resolvedPort). Every outcome here produces something the user can act on,
  // shown non-blockingly by index.ts once a window exists — never a modal that
  // freezes startup before there is a UI behind it.
  let moved = false;
  if (resolvedPort === null) {
    const resolution = await resolveBackendPort({
      envValue: process.env[BACKEND_PORT_ENV_VAR],
    });
    const detail = describeResolution(resolution);

    if (!isUsable(resolution)) {
      log.error(`Backend not started: ${detail}`);
      raiseNotice({
        level: 'error',
        title: 'RigRun — the local server did not start',
        body:
          detail +
          '\n\nRigRun is running without its local server. You can free the port and ' +
          'restart, or point RigRun at a server elsewhere from Settings.',
      });
      return {
        status: 'port-unavailable',
        port: null,
        moved: false,
        // FINISH.md P3-279. Carried out of here rather than reconstructed by the
        // caller. index.ts used to write its own sentence at this point, and the
        // thing it could not write was the offending value — it never had it.
        detail,
        offendingPort: offendingPortValue(resolution) ?? undefined,
      };
    }

    resolvedPort = resolution.port;
    moved = resolution.outcome === 'moved';
    if (moved) {
      log.warn(detail);
      raiseNotice({
        level: 'info',
        title: 'RigRun — server moved to another port',
        body: detail,
      });
    } else {
      log.info(detail);
    }
  }

  const port = resolvedPort;
  log.info(`Starting backend: ${binaryPath} (port ${port})`);

  // FINISH.md P3-242. The backend binds a SECOND listener — the Rolling Memory
  // alias, 8096 by default — that RIGRUN_BACKEND_PORT does not cover and that
  // nothing here used to probe. Resolve it now, so a clash is stated before the
  // backend starts rather than inferred afterwards from rolling_alias.bound in
  // /health. See backend-port.ts for why this reports instead of relocating.
  if (isRollingAliasDisabled(process.env[ROLLING_ALIAS_DISABLE_ENV_VAR])) {
    log.info(`Rolling Memory alias disabled by ${ROLLING_ALIAS_DISABLE_ENV_VAR}.`);
  } else {
    const aliasResolution = await resolveRollingAliasPort({
      envValue: process.env[ROLLING_ALIAS_PORT_ENV_VAR],
    });
    const aliasDetail = describeAliasResolution(aliasResolution);
    if ('port' in aliasResolution) {
      setRollingAliasPort(aliasResolution.port);
    }
    if (isAliasUsable(aliasResolution)) {
      log.info(aliasDetail);
    } else {
      log.warn(aliasDetail);
      if (aliasFailureNeedsDialog(aliasResolution)) {
        raiseNotice({
          level: 'info',
          title: 'RigRun — Rolling Memory port unavailable',
          body: aliasDetail,
        });
      }
    }
  }

  // One resolver, shared with ipc/auth.ts and written to agree with the Go
  // server's envutil.DataDir() (FINISH.md P3-160). This used to be its own copy
  // of the expression, and the copy in ipc/auth.ts had drifted into ignoring
  // the environment variable entirely.
  const dataDir = resolveDataDir();

  // Read stored OpenRouter API key from encrypted preferences
  const backendEnv: Record<string, string> = {
    ...process.env as Record<string, string>,
    RIGRUN_DATA_DIR: dataDir,
  };
  try {
    const prefStore = new Store({ name: 'secure-preferences' });

    // AU-9: hand over the audit HMAC key this install ALREADY has, if any. A
    // null answer is correct and final, not a failure to paper over — the
    // server provisions its own durable key file. Nothing here mints a key.
    // An environment-supplied key still wins (advanced/CI overrides).
    if (!backendEnv.RIGRUN_AUDIT_HMAC_KEY) {
      const storedAuditKey = auditHmacKeyForBackend(prefStore);
      if (storedAuditKey) backendEnv.RIGRUN_AUDIT_HMAC_KEY = storedAuditKey;
    }

    const encrypted = prefStore.get('openrouter_api_key') as string | undefined;
    if (encrypted && safeStorage.isEncryptionAvailable()) {
      const key = safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
      if (key) {
        backendEnv.OPENROUTER_API_KEY = key;
        log.info('Passing stored OpenRouter API key to backend');
      }
    }

    // Default model: use the tag the onboarding wizard actually pulled (it
    // persists 'default_model'), so the backend never targets a model that
    // isn't on disk. Without this, a fresh install that pulled e.g. gemma3:4b
    // would still default to the hardcoded tag below and 404 on first chat.
    //
    // FINISH.md P3-162 named two halves disagreeing. There were THREE.
    //   1. onboarding.tsx writes 'default_model' —
    //   2. — which was missing from ALLOWED_PREF_KEYS, so the write threw and
    //      nothing was ever stored (fixed in ipc/preferences.ts), and
    //   3. this read called prefStore.get() RAW. Every value in that store is
    //      safeStorage ciphertext, base64-encoded — three lines above, the
    //      OpenRouter key is correctly decryptString'd. So merely fixing the
    //      allowlist would have handed the Go server a base64 blob as
    //      RIGRUN_DEFAULT_MODEL: not "no model configured" any more, but a
    //      model tag that cannot exist. Reading through readPreferenceOutcome
    //      makes the ONE read primitive the same everywhere.
    //
    // And an unreadable value is reported, not swallowed (P3-163). It is not
    // fatal — the server has its own default — but "the user picked a model and
    // we could not read it back" is a different fact from "the user picked
    // nothing", and only one of them is worth a line in the log.
    const defaultModelOutcome = readPreferenceOutcome('default_model');
    if (defaultModelOutcome.status === 'error') {
      log.error(
        'default_model is set but could not be read; the backend will start on its own '
        + `default instead of the model onboarding installed: ${defaultModelOutcome.reason}`,
      );
    } else if (defaultModelOutcome.status === 'ok') {
      const tag = defaultModelOutcome.value.trim();
      if (!backendEnv.RIGRUN_DEFAULT_MODEL && tag) {
        backendEnv.RIGRUN_DEFAULT_MODEL = tag;
        log.info(`Using onboarding-selected default model: ${tag}`);
      }
    }
  } catch (e) {
    // No stored key or decryption failed — backend starts without cloud routing
    log.warn('secure-preferences unavailable:', e);
  }

  // NO last-resort mint, deliberately. This is where crypto.randomBytes(32)
  // used to be (FINISH.md P0-68(1)). When the secure store failed to construct
  // above, the backend was handed a key that lived exactly one session, and
  // every record written under every previous key then failed its content
  // signature — `rigrun audit verify-integrity` calls that "modified or forged",
  // so the app silently arranged for its own tool to accuse the user.
  //
  // Leaving RIGRUN_AUDIT_HMAC_KEY unset is the correct answer, not a weaker
  // one: cmd/serve/audit_key.go writes a durable, owner-only key file and
  // refuses to start if it cannot. The chain is never less protected for this,
  // only owned by the server instead of the desktop.
  if (!backendEnv.RIGRUN_AUDIT_HMAC_KEY) {
    log.info(
      'AU-9: starting the backend without RIGRUN_AUDIT_HMAC_KEY; it will use, or create once, '
      + 'its own durable key file. Deliberate — see auditHmacKeyForBackend.',
    );
  }

  // Point the desktop backend at the LOCAL Ollama engine. The backend's built-in
  // default targets vLLM at :8000 (a GPU-server setup a normal user won't have),
  // so without this override a fresh install talks to a nonexistent engine and
  // can never list a model or chat. Advanced users can still override via env.
  if (!backendEnv.RIGRUN_MODEL_BACKEND) backendEnv.RIGRUN_MODEL_BACKEND = 'ollama';
  if (!backendEnv.RIGRUN_BACKEND_URL) {
    backendEnv.RIGRUN_BACKEND_URL = 'http://127.0.0.1:11434';
  } else {
    // FINISH.md P5-26(1). RIGRUN_BACKEND_URL means ONE thing now — where the
    // SERVER finds its inference engine — and this is the line where the
    // inherited value is committed to that meaning.
    //
    // It used to mean two things at once. constants.ts read the same name as
    // "where the DESKTOP finds the Go server", so exporting it to reach a
    // remote server ALSO told this child process that its model engine lived at
    // that address. The server then listed no models and every chat failed,
    // with nothing connecting the two facts. The desktop side is now
    // RIGRUN_SERVER_URL.
    //
    // Said out loud rather than silently honoured, because the failure it
    // replaces was silent, and because anyone with the old habit needs one line
    // of text to find the new name.
    log.info(
      `RIGRUN_BACKEND_URL=${backendEnv.RIGRUN_BACKEND_URL} — passing this to the server as its ` +
        'INFERENCE ENGINE address. If you meant "where the desktop finds the Go server", ' +
        'that is RIGRUN_SERVER_URL (or RIGRUN_BACKEND_PORT for just the port).',
    );
  }
  if (!backendEnv.RIGRUN_DEFAULT_MODEL) backendEnv.RIGRUN_DEFAULT_MODEL = 'gemma4:12b';


  // The agentic stack: the four endpoints a build actually runs on.
  //
  // Without these the desktop app cannot run a build AT ALL. The backend reads
  // them once at startup (RoleRegistryFromEnv), the app never set them, and the
  // two runtime setters that would have configured them from Settings —
  // SetRoleRegistry and SetArchitect — have no callers anywhere in the codebase.
  // So /orchestrator/stack answered {"ready": false} on every desktop install,
  // every build failed with "no architect model configured", and the build UI
  // showed nothing but whatever had last been run by something else.
  //
  // Environment defaults, overridable, so a machine with the models elsewhere
  // can point at them without touching this file.
  // No default host. A hardcoded address is one developer's machine, and
  // shipping it means every other install silently points at somewhere that
  // does not answer. With RIGRUN_STACK_HOST unset the backend falls back to the
  // model the user already has (RoleRegistryFromEnv), which is the only default
  // that is true on a machine we have never seen.
  const stackHost = backendEnv.RIGRUN_STACK_HOST;
  const roleDefaults: Record<string, string> = {
    RIGRUN_ROLE_CODER_URL: `${stackHost}:8087/v1`,
    RIGRUN_ROLE_CODER_MODEL: 'qwen3.8-27b',
    RIGRUN_ROLE_VERIFIER_URL: `${stackHost}:8088/v1`,
    RIGRUN_ROLE_VERIFIER_MODEL: 'muse-glimmer-30b',
    RIGRUN_ROLE_BREAKER_URL: `${stackHost}:8089/v1`,
    RIGRUN_ROLE_BREAKER_MODEL: 'gemma4-26b-a4b',
    RIGRUN_ROLE_TESTER_URL: `${stackHost}:8088/v1`,
    RIGRUN_ROLE_TESTER_MODEL: 'muse-glimmer-30b',
    RIGRUN_ARCHITECT_URL: `${stackHost}:8089`,
    RIGRUN_ARCHITECT_MODEL: 'gemma4-26b-a4b',
    RIGRUN_ARCHITECT_KEY: 'local',
  };
  if (stackHost) {
    for (const [k, v] of Object.entries(roleDefaults)) {
      if (!backendEnv[k]) backendEnv[k] = v;
    }
  }
  // Three implementations sampled per task, three independent tasks at a time.
  if (!backendEnv.RIGRUN_ORCH_CANDIDATES) backendEnv.RIGRUN_ORCH_CANDIDATES = '3';
  if (!backendEnv.RIGRUN_ORCH_WAVE_WIDTH) backendEnv.RIGRUN_ORCH_WAVE_WIDTH = '3';

  // The backend starts with authentication ON, in every build.
  //
  // FINISH.md P0-112. This line used to read
  //   const args = ['-no-auth', '-port', String(port)];
  // unconditionally, dev and packaged alike, and the comment above it said auth
  // was unnecessary because the backend binds to loopback and "no users exist
  // in the in-memory user store". Both halves of that were wrong by the time
  // anyone read them:
  //
  //   * Loopback is not the boundary that matters here. Every other process on
  //     the machine, and every other account on it, is on loopback too, and
  //     localowner.go's own header records an anonymous caller getting real
  //     chat history back.
  //   * "No users exist" is the exact problem internal/server/localowner was
  //     written to solve. Omitting -no-auth is what makes cmd/serve/main.go
  //     provision the local owner, write its credential to
  //     <dataDir>/local-credential.json, register it as an admin, and adopt
  //     every conversation saved under the pre-authentication placeholder
  //     identities. The comment predated its own fix.
  //
  // Since the Role: "admin" injection that -no-auth used to perform was
  // removed, the flag stopped being merely permissive and became actively
  // breaking: tool execution, tool approval, grant revocation, codegen, Code
  // Mode, the sandbox routes and every /v1/files route are scope-gated, and an
  // unauthenticated caller is refused by all of them.
  //
  // NO DEV/PACKAGED SPLIT, deliberately. A development build that authenticates
  // differently from the shipped one is a development build that cannot find
  // this class of defect, which is how it survived this long.
  const args = ['-port', String(port)];
  const isDev = !app.isPackaged || process.env.NODE_ENV === 'development';
  if (isDev) {
    log.info('Development mode: starting backend with authentication enabled');
    // AU-9 (P0-35). In dev the binary resolved above lives inside the source
    // checkout, and the backend now refuses to append to the real
    // ~/.rigrun/audit.log from a build in a checkout — an agent doing exactly
    // that put three forgeable records into the production audit log on
    // 2026-08-23, twice in one day.
    //
    // Dogfooding the desktop app IS the legitimate case: those records are real
    // user activity and belong in the real log. So the opt-in is set here, at
    // the one launch path where a human deliberately started the product, and
    // nowhere else. An agent running `go run ./cmd/serve` from a shell does not
    // inherit it and is still refused.
    //
    // Only when the caller has not already decided: if someone launched the app
    // with the variable already set (or deliberately cleared), that choice
    // stands.
    //
    // AND ONLY FOR A RUN THAT IS ACTUALLY THE REAL PROFILE — FINISH.md P0-72.
    //
    // The audit log deliberately does not follow RIGRUN_DATA_DIR: the Go side
    // resolves it from the HOME directory (security.DefaultAuditPath), which
    // audit_writeguard.go states outright, and which the P0-66 profile guard
    // therefore never sees. GuardDevelopmentRun is the one and only thing
    // keeping a dev build out of the production audit chain in exactly that
    // case — "data dir redirected, home left alone" — and this line used to
    // switch it off unconditionally.
    //
    // The result was the mechanism P0-72 describes. An agent told to redirect
    // RIGRUN_DATA_DIR and then launching the desktop got a backend whose chat,
    // credential and memory landed in the scratch profile while its audit
    // records were appended to Jesse's real ~/.rigrun/audit.log — with the
    // guard against precisely that disabled, by us, on the agent's behalf.
    //
    // Withholding the opt-in does not weaken the log; it makes the Go guard do
    // its job, and a blocked run FAILS TO START rather than contaminating
    // anything (cmd/serve treats a NewAuditLogger error as fatal). The way to
    // run redirected is the way the README already documents: redirect HOME and
    // USERPROFILE as well, which moves the audit log with the profile and puts
    // it outside the guard's definition of production.
    if (backendEnv.RIGRUN_ALLOW_DEV_AUDIT_WRITE === undefined) {
      if (isDataDirRedirected()) {
        log.warn(
          `AU-9 (P0-72): RIGRUN_DATA_DIR points at ${dataDir}, which is not the default `
          + 'profile, so this run is NOT being given RIGRUN_ALLOW_DEV_AUDIT_WRITE. The audit '
          + 'log does not follow RIGRUN_DATA_DIR — it resolves from HOME — so granting the '
          + "opt-in here would append this redirected run's records to the REAL "
          + '~/.rigrun/audit.log. The backend will refuse to start. To run against a scratch '
          + 'profile, redirect HOME and USERPROFILE to the same place (see README); to write '
          + 'to the real audit log deliberately, set RIGRUN_ALLOW_DEV_AUDIT_WRITE=1 yourself.',
        );
      } else {
        backendEnv.RIGRUN_ALLOW_DEV_AUDIT_WRITE = '1';
      }
    }
  } else {
    log.info('Production desktop mode: starting backend with authentication enabled');
  }

  backendEnv.RIGRUN_STOP_ON_STDIN_EOF = '1';

  backendProcess = spawn(binaryPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: false,
    windowsHide: true,
    env: backendEnv,
  });

  // Reset restart count after backend runs stably for 30 seconds
  if (stableTimer) clearTimeout(stableTimer);
  stableTimer = setTimeout(() => {
    stableTimer = null;
    if (backendProcess && !stopping) {
      restartCount = 0;
    }
  }, STABLE_THRESHOLD_MS);

  backendProcess.stdout?.on('data', (data: Buffer) => {
    const text = data.toString().trim();
    if (text) log.info(`[backend] ${text}`);
  });

  backendProcess.stderr?.on('data', (data: Buffer) => {
    const text = data.toString().trim();
    if (text) log.warn(`[backend] ${text}`);
  });

  backendProcess.on('exit', (code, signal) => {
    log.info(`Backend exited: code=${code}, signal=${signal}`);
    backendProcess = null;

    if (stableTimer) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }

    // Auto-restart on unexpected crash (not from our stopBackend call)
    if (!stopping && code !== 0 && code !== null && restartCount < MAX_RESTARTS) {
      restartCount++;
      log.warn(`Backend crashed, restarting (attempt ${restartCount}/${MAX_RESTARTS})...`);
      // P0-1762: announced HERE, at the decision, not after the new process is
      // up. The session died the moment the old process did, and the window
      // needs to stop treating the token it holds as good before the user
      // spends a message proving it is not.
      announceRestart('crash');
      restartTimer = setTimeout(() => {
        restartTimer = null;
        startBackend();
      }, RESTART_DELAY_MS);
    } else if (!stopping && code !== 0 && code !== null) {
      // Out of retries. This is also where a lost port race lands: the resolver
      // proved the port bindable, something else took it in the gap, and the Go
      // backend log.Fatalf()d on listen (go-server/cmd/serve/main.go:1065).
      // Silence here is exactly the dead-UI failure P5-24 is about, so say it.
      log.error(`Backend gave up after ${MAX_RESTARTS} restart attempts (last exit code ${code})`);

      // FINISH.md P0-1761. Before this, the sentence here was "The log has the
      // reason. Restart RigRun to try again." — homework by this repository's
      // own standard, and homework the app does not need to set for the one
      // cause it can identify without reading any log.
      //
      // A credential this app cannot parse is a credential the SERVER cannot
      // parse: `localowner.Ensure` refuses to re-mint over it (a phone may be
      // paired with the old secret) and `cmd/serve/main.go` log.Fatalf()s. That
      // is a crash loop with a known, in-app cure, and the same reader the
      // sign-in uses can name it. Restarting RigRun, which is what the old
      // sentence asked for, fixes exactly none of it.
      const credential = loadLocalCredential();
      if (!credential.ok && isReissuable(credential.reason)) {
        raiseNotice({
          level: 'error',
          title: "RigRun - this computer's credential cannot be used",
          body:
            `${describeLocalCredentialFailure(credential)}\n\n` +
            "RigRun's server will not start while that file is there, which is why it " +
            `exited ${MAX_RESTARTS + 1} times in a row. RigRun can move it aside and have a ` +
            'new one issued for you, in the app: the button on the window behind this one ' +
            'does exactly that. Restarting RigRun will not help, because the file would ' +
            'still be there.',
        });
      } else {
        raiseNotice({
          level: 'error',
          title: 'RigRun - the local server keeps stopping',
          body:
            `RigRun's server exited ${MAX_RESTARTS + 1} times in a row (last exit code ` +
            `${code}) and will not be restarted again.` +
            (resolvedPort !== null ? ` It was trying to listen on port ${resolvedPort}.` : '') +
            '\n\nThe log has the reason. Restart RigRun to try again.',
        });
      }
    }
  });

  backendProcess.on('error', (err) => {
    log.error('Failed to start backend:', err);
    backendProcess = null;
    if (stableTimer) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }
    // Attempt restart on spawn error (e.g., permission denied, corrupted binary)
    if (!stopping && restartCount < MAX_RESTARTS) {
      restartCount++;
      log.warn(`Backend spawn failed, retrying (attempt ${restartCount}/${MAX_RESTARTS})...`);
      announceRestart('spawn-error');
      restartTimer = setTimeout(() => {
        restartTimer = null;
        startBackend();
      }, RESTART_DELAY_MS);
    }
  });

  return { status: 'started', port, moved };
}

/**
 * Ask the Go backend to shut down cleanly by closing its stdin pipe, falling
 * back to stopBackend() if it does not exit within timeoutMs.
 */
export function stopBackendGracefully(timeoutMs = 20000): Promise<void> {
  stopping = true;

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (stableTimer) {
    clearTimeout(stableTimer);
    stableTimer = null;
  }

  const proc = backendProcess;
  if (!proc) return Promise.resolve();

  log.info('Requesting graceful backend shutdown via stdin EOF...');

  return new Promise<void>((resolve) => {
    let settled = false;
    const onExit = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      if (backendProcess === proc) {
        backendProcess = null;
      }
      resolve();
    };
    const fallbackTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.removeListener('exit', onExit);
      log.warn(`Backend did not exit within ${timeoutMs}ms; forcing stop.`);
      if (backendProcess === proc) {
        stopBackend();
      } else if (process.platform === 'win32' && proc.pid) {
        try {
          execFileSync('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { stdio: 'ignore' });
        } catch {
          try { proc.kill('SIGKILL'); } catch { /* already dead */ }
        }
      } else {
        try { proc.kill('SIGKILL'); } catch { /* already dead */ }
      }
      resolve();
    }, timeoutMs);

    proc.once('exit', onExit);
    try {
      proc.stdin?.end();
    } catch {
      // Ignore broken pipe; fallbackTimer or exit listener will settle.
    }
  });
}

/**
 * Stop the Go backend server.
 * Uses taskkill on Windows (synchronous) to ensure process tree is killed before returning.
 * Sends SIGTERM first on Unix, then SIGKILL after timeout.
 */
export function stopBackend(): void {
  stopping = true;

  // Cancel any pending restart or stable timer
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (stableTimer) {
    clearTimeout(stableTimer);
    stableTimer = null;
  }

  if (!backendProcess) return;

  log.info('Stopping backend...');

  const proc = backendProcess;
  backendProcess = null;

  // On Windows, kill the process tree synchronously
  if (process.platform === 'win32') {
    if (proc.pid) {
      try {
        execFileSync('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { stdio: 'ignore' });
      } catch {
        try { proc.kill('SIGKILL'); } catch { /* already dead */ }
      }
    } else {
      try { proc.kill('SIGKILL'); } catch { /* already dead */ }
    }
  } else {
    proc.kill('SIGTERM');
    // Force kill after 5 seconds if still alive
    const killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already dead
      }
    }, 5000);
    killTimer.unref(); // Don't block Electron exit
    proc.on('exit', () => clearTimeout(killTimer));
  }
}

/**
 * Check if the backend process is currently running.
 */
export function isBackendRunning(): boolean {
  return backendProcess !== null;
}
