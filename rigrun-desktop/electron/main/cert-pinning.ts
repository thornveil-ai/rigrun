// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// NET-F02: Certificate pinning for backend identity verification.
//
// FINISH.md P0-95. This file used to evaluate its pin set at MODULE SCOPE:
//
//     const PINNED_FINGERPRINTS = loadPinnedFingerprints();   // <- at require
//
// `require` of the main process happens long before `app.whenReady()`, and the
// preference source it reads goes through Electron's `safeStorage`, which is
// only meaningful once the app is ready. The `cert_pins` branch therefore
// could not return a pin on any platform at any launch -- the Settings field
// that writes that preference had no reader -- while the "no pins configured"
// branch rejected every non-loopback TLS connection. Remote and Shared backend
// modes could not connect, and the field that would have fixed it was inert.
//
// The pin set is now loaded INSIDE `setupCertificatePinning()`, which asserts
// the app is ready, and is re-loaded when the preference changes so a pin
// saved in Settings takes effect without a restart.
//
// Posture, stated plainly because the previous behaviour was not what the
// comments claimed:
//
//   pins configured and readable   -> pin is ENFORCED; a mismatch is refused.
//   pins configured, NOT readable  -> FAIL LOUD, FAIL CLOSED. Remote refused.
//                                     A control that cannot read its own
//                                     configuration must never resolve to
//                                     "allow"; that is worse than no control,
//                                     because it still looks like one.
//   no pins configured at all      -> normal CA validation, warned once.
//                                     Set RIGRUN_CERT_PIN_REQUIRED=1 to make
//                                     this case refuse remote hosts instead.
//
// COVERAGE, AS A LIST OF SESSIONS. FINISH.md [[P3-2020]].
//
// The caveat here used to read: *"Main-process requests must go through
// `pinnedFetch()` to be covered."* True, and it misleads by omission, because
// a verify proc is scoped to a SESSION and not to a call style. Reading it,
// an auditor concludes the only uncovered thing is a Node `https` call. There
// are four network stacks in this main process and PINNING_SESSION below is
// installed on exactly one of them.
//
//   session.defaultSession            COVERED -- the verify proc is installed
//                                     here, at `setupCertificatePinning()`.
//                                     Reached by every renderer request and by
//                                     `pinnedFetch()` (net-fetch.ts, 6 sites,
//                                     all `getBackendBaseUrl()`).
//
//   fromPartition('rigrun-component-download')
//                                     NOT COVERED, DELIBERATELY. component-net.ts,
//                                     [[P0-2020]]. A partition session inherits
//                                     the proxy and the OS trust store and does
//                                     NOT reach the default session's verify
//                                     proc -- which is the point: the pins
//                                     describe the USER'S BACKEND, and applying
//                                     them to ollama.com or a GitHub CDN refuses
//                                     the download for every user who set one.
//                                     `installer-signature.ts` is what binds
//                                     those bytes to a vendor, not TLS.
//
//   fromPartition('electron-updater') NOT COVERED, AND NOT OUR CHOICE. The
//                                     self-updater. node_modules/electron-updater/
//                                     out/electronHttpExecutor.js:7-9,50-56
//                                     issues `net.request` on its own partition.
//                                     Proxy-aware and OS-trust-aware; outside
//                                     this verify proc. **This is the session
//                                     that replaces the application binary**, so
//                                     it is named first when anyone asks what
//                                     pinning does not reach.
//
//   Node `https` in ipc/setup.ts      NEITHER proxy- nor pin-aware. Closed by
//                                     [[P0-2020]] for the installer download;
//                                     the remaining sites are named there.
//
// If you add a session, add it here. `__tests__/p3-2020-the-pinning-caveat-
// lists-every-session.test.ts` fails when a `fromPartition` name appears in
// electron/main that this block does not mention -- a comment that nothing
// reads goes stale, and this one is a security claim.
// ---------------------------------------------------------------------------

import { session, app, ipcMain } from 'electron';
import log from 'electron-log';
import { readPreferenceOutcome } from './ipc/preferences';
import { getBackendBaseUrl } from './constants';

/** Module-level flag to avoid repeated "no pins" warnings per session. */
let warnedNoPins = false;

/** Env flag parsing that matches the Go server's `envutil.Flag`. */
function envFlag(name: string): boolean {
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/**
 * When set, a production build with NO pins configured refuses remote hosts
 * rather than relying on CA validation. Off by default: an administrator who
 * hands a user a server URL does not also hand them a SHA-256 fingerprint, and
 * a product that cannot connect to the deployment mode its own onboarding
 * recommends is not shipping a security control, it is shipping an outage.
 */
function pinRequired(): boolean {
  return envFlag('RIGRUN_CERT_PIN_REQUIRED');
}

/**
 * The hostname the configured pins describe, or `null` if it cannot be read.
 *
 * FINISH.md P3-2021. `RIGRUN_CERT_PINS` and Settings -> Backend -> Advanced
 * pin ONE server: the backend this app talks to. Resolved per call rather than
 * cached, because `setBackendBaseUrl()` re-points the main process at a
 * different origin while it runs and a cached value would pin the old one.
 *
 * `null` on an unparseable origin, and `null` FAILS OPEN to CA validation
 * rather than closed. That is the correct direction here and the reason is
 * which question is being answered: this function does not decide whether a
 * connection is allowed, only whether a fingerprint belonging to some OTHER
 * host should be demanded of this one. Answering 'yes' when we do not know
 * refuses a vendor CDN over a garbled RIGRUN_SERVER_URL, which is [[P4-25]]'s
 * symptom -- a policy decision read as a network fault.
 */
function backendHostname(): string | null {
  try {
    return new URL(getBackendBaseUrl()).hostname;
  } catch {
    return null;
  }
}

export interface PinState {
  /** Fingerprints in Electron's `sha256/BASE64` form. */
  readonly pins: ReadonlySet<string>;
  /**
   * True when at least one pin source was CONFIGURED but could not be turned
   * into usable pins. Distinct from `pins.size === 0`, which means nothing was
   * configured at all. The two produce opposite decisions.
   */
  readonly loadFailed: boolean;
  /** Human-readable reasons, for logs and for the refusal message. */
  readonly failures: readonly string[];
}

const EMPTY_STATE: PinState = { pins: new Set<string>(), loadFailed: false, failures: [] };

/**
 * Live pin state. `null` until `setupCertificatePinning()` has run, which is
 * also the only state in which the verify proc does not exist yet.
 */
let pinState: PinState | null = null;

function parsePins(raw: string): string[] {
  return raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p.startsWith('sha256/'));
}

/**
 * Load pinned fingerprints from, in priority order:
 *   1. RIGRUN_CERT_PINS environment variable (CI / systemd-friendly)
 *   2. encrypted preference `cert_pins` set via Settings -> Backend
 *
 * Pins from both sources are merged so an operator can baseline via env and
 * let end-users add additional pins (e.g., for a failover cert) via the UI.
 *
 * MUST be called after `app.whenReady()`: source 2 needs `safeStorage`.
 */
export function loadPinnedFingerprints(): PinState {
  const pins = new Set<string>();
  const failures: string[] = [];

  // --- source 1: environment ------------------------------------------------
  const envRaw = process.env.RIGRUN_CERT_PINS;
  if (envRaw && envRaw.trim().length > 0) {
    const parsed = parsePins(envRaw);
    if (parsed.length > 0) {
      for (const p of parsed) pins.add(p);
      log.info(`NET-F02: Loaded ${parsed.length} certificate pin(s) from RIGRUN_CERT_PINS`);
    } else {
      const reason =
        'RIGRUN_CERT_PINS is set but contains no valid pins. ' +
        'Expected format: "sha256/BASE64_HASH,sha256/BASE64_HASH"';
      failures.push(reason);
      log.error(`NET-F02: ${reason}`);
    }
  }

  // --- source 2: encrypted preference --------------------------------------
  const outcome = readPreferenceOutcome('cert_pins');
  if (outcome.status === 'error') {
    const reason = `preferences:cert_pins could not be read -- ${outcome.reason}`;
    failures.push(reason);
    log.error(`NET-F02: ${reason}`);
  } else if (outcome.status === 'ok' && outcome.value.trim().length > 0) {
    const parsed = parsePins(outcome.value);
    if (parsed.length > 0) {
      for (const p of parsed) pins.add(p);
      log.info(`NET-F02: Loaded ${parsed.length} certificate pin(s) from preferences:cert_pins`);
    } else {
      const reason =
        'preferences:cert_pins is set but contains no valid pins. ' +
        'Expected format: "sha256/BASE64_HASH,sha256/BASE64_HASH"';
      failures.push(reason);
      log.error(`NET-F02: ${reason}`);
    }
  }

  return { pins, loadFailed: failures.length > 0, failures };
}

/**
 * Localhost hostnames that bypass certificate pinning in development mode.
 */
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Number of pins currently in force. Diagnostic; also used by tests. */
export function getLoadedPinCount(): number {
  return pinState ? pinState.pins.size : 0;
}

/** Current pin state, or null if `setupCertificatePinning()` has not run. */
export function getPinState(): PinState | null {
  return pinState;
}

/**
 * Re-read the pin sources and swap them into the live verify proc.
 * Called when the `cert_pins` preference changes, so a pin entered in Settings
 * applies without an app restart. Returns the new pin count.
 */
export function reloadCertificatePins(): number {
  pinState = loadPinnedFingerprints();
  log.info(
    `NET-F02: certificate pins reloaded (pins=${pinState.pins.size}` +
      `${pinState.loadFailed ? ', load FAILED' : ''})`,
  );
  return pinState.pins.size;
}

/** Test-only: forget loaded state so a suite can re-run setup cleanly. */
export function __resetCertificatePinningForTests(): void {
  pinState = null;
  warnedNoPins = false;
}

/**
 * Set up certificate pinning on the default Electron session.
 *
 * MUST be called after `app.whenReady()` and after any preference bootstrap,
 * because the pin set is read from encrypted preferences at this moment.
 * Calling it earlier throws rather than silently producing an empty pin set --
 * an empty set is a policy decision, not an accident, and the two must not be
 * confusable.
 */
export function setupCertificatePinning(): void {
  // `app.isReady` is absent in some minimal test doubles; treat a missing
  // function as "cannot verify" rather than as "ready".
  if (typeof app.isReady === 'function' && !app.isReady()) {
    throw new Error(
      'NET-F02: setupCertificatePinning() was called before app.whenReady(). ' +
        'Pins are read from encrypted preferences, which are unavailable until ' +
        'the app is ready -- loading them here would silently produce zero pins.',
    );
  }

  const isDev = !app.isPackaged;
  pinState = loadPinnedFingerprints();

  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    const { hostname, certificate, verificationResult, errorCode } = request;
    const isLocalhost = LOCALHOST_HOSTS.has(hostname);
    const state = pinState ?? EMPTY_STATE;

    // In development, allow localhost without pinning
    if (isDev && isLocalhost) {
      // Accept the certificate (bypass pinning for local dev)
      callback(0); // 0 = OK
      return;
    }

    // First, check that the OS/Chromium CA validation passed
    if (verificationResult !== 'net::OK' || errorCode !== 0) {
      log.warn(
        `Certificate verification failed for ${hostname}: ` +
        `result=${verificationResult}, code=${errorCode}`
      );
      // Reject: CA validation failed
      callback(-2); // -2 = FAILED
      return;
    }

    // A configured-but-unreadable pin source is the one case that must never
    // resolve to "allow": we do not know what the operator pinned, so we
    // cannot claim the peer matches it.
    if (!isDev && state.loadFailed) {
      log.error(
        `NET-F02: Certificate pinning is MISCONFIGURED and refused ${hostname}. ` +
          state.failures.join(' | '),
      );
      callback(-2); // -2 = FAILED
      return;
    }

    // A LOOPBACK peer is not the host these pins describe -- FINISH.md P4-25.
    //
    // RIGRUN_CERT_PINS and Settings -> Backend -> Advanced pin the REMOTE
    // backend. Nothing about that fingerprint says anything about a process
    // listening on this machine, so matching a loopback certificate against
    // it is a category error, and it is one that FAILS CLOSED in the most
    // confusing possible way: the verify proc returns -2, which surfaces to
    // the user as the local backend being unreachable. They would read a
    // policy decision as a network fault and go looking at ports.
    //
    // Harmless at the time of writing because the local backend speaks plain
    // HTTP and this proc never runs for it. It is fixed now rather than when
    // a local-TLS mode arrives, because when it arrives the symptom will be
    // "the backend stopped working" and nobody will be reading cert-pinning
    // code.
    //
    // This is a NARROWING of pin scope, not of validation. Everything above
    // still applies to loopback: CA validation must have passed (a
    // self-signed local certificate is still rejected by the net::OK check
    // above -- a local-TLS mode has to solve that separately), and a
    // misconfigured pin source still refuses. The dev branch at the top of
    // this proc, and the pinRequired() branch below, both already treat
    // localhost as its own case; this makes the third branch agree with them
    // instead of being the one that does not.
    if (!isDev && isLocalhost && state.pins.size > 0) {
      log.debug(
        `NET-F02: ${hostname} is loopback; remote-host pins are not applied to it. ` +
          `CA validation has already passed for this connection.`,
      );
    }

    // In production with pinned fingerprints, verify the pin AGAINST THE HOST
    // THE PINS DESCRIBE -- FINISH.md P3-2021.
    //
    // This branch used to read `!isDev && !isLocalhost && pins.size > 0` and
    // nothing else, so one server's fingerprint was demanded of every remote
    // host Chromium's default session reaches. Measured with a recording
    // verify proc, a single component download asks about `ollama.com`,
    // `github.com` and `release-assets.githubusercontent.com` -- none of which
    // the operator pinned, none of which they could pin, and all of which
    // would have been refused the moment anything third-party moved onto this
    // session.
    //
    // It is the SAME category error the loopback branch above was written to
    // fix ([[P4-25]]), with the sign flipped: there, a pin for a remote server
    // was being asked of a local process; here, of an unrelated vendor. And it
    // is why the obvious fix for [[P0-1647]] -- "route the installer download
    // through pinnedFetch, it is the house style" -- was wrong: it would have
    // made this live for exactly the enterprise user the pins are for.
    //
    // OUT OF SCOPE HERE, said rather than implied: `RIGRUN_CERT_PIN_REQUIRED`
    // below still refuses EVERY remote host when no pins are configured. That
    // is a deliberate high-assurance posture about egress rather than a claim
    // about one server's identity, so narrowing it is a separate decision.
    const pinnedHost = backendHostname();
    const hostIsPinned = pinnedHost !== null && hostname === pinnedHost;

    if (!isDev && !isLocalhost && state.pins.size > 0 && !hostIsPinned) {
      log.debug(
        `NET-F02: ${hostname} is not the pinned backend` +
          `${pinnedHost ? ` (${pinnedHost})` : ''}; backend pins are not applied to it. ` +
          `CA validation has already passed for this connection.`,
      );
    }

    if (!isDev && !isLocalhost && state.pins.size > 0 && hostIsPinned) {
      const certFingerprint = certificate.fingerprint;

      if (!certFingerprint || !state.pins.has(certFingerprint)) {
        log.error(
          `Certificate pinning FAILED for ${hostname}. ` +
          `Fingerprint "${certFingerprint}" does not match any pinned value.`
        );
        // Reject: fingerprint mismatch
        callback(-2); // -2 = FAILED
        return;
      }

      log.debug(`Certificate pinning OK for ${hostname}`);
    }

    // In production with no fingerprints configured at all:
    //   RIGRUN_CERT_PIN_REQUIRED=1 -> refuse remote hosts (high-assurance).
    //   otherwise                  -> CA validation is the control, warned once.
    if (!isDev && state.pins.size === 0) {
      if (!isLocalhost && pinRequired()) {
        log.error(
          `NET-F02: RIGRUN_CERT_PIN_REQUIRED is set and no pins are configured; ` +
            `refusing remote connection to ${hostname}.`,
        );
        callback(-2); // -2 = FAILED
        return;
      }

      // Only warn once per session to avoid log spam
      if (!warnedNoPins) {
        log.warn(
          'NET-F02: No certificate fingerprints are pinned. ' +
          'Connections are accepted on CA trust alone. ' +
          'Set RIGRUN_CERT_PINS (or Settings -> Backend -> Advanced) to pin.'
        );
        warnedNoPins = true;
      }
    }

    // Accept: CA validation passed (and pin matched if configured)
    callback(0); // 0 = OK
  });

  // A pin saved in Settings must reach this verify proc without a restart.
  // preferences.ts emits this on both set and delete.
  ipcMain.removeAllListeners('rigrun:cert-pins-changed');
  ipcMain.on('rigrun:cert-pins-changed', () => {
    reloadCertificatePins();
  });

  // FINISH.md P3-242. This was one log.info that read like a control being
  // switched on:
  //
  //     Certificate pinning initialized
  //     (mode=production, pins=0, loadFailed=false, pinRequired=false)
  //
  // Every field in it was accurate and the line as a whole was misleading. In
  // production with pins=0 and pinRequired=false, NOTHING is pinned: every TLS
  // connection is accepted on CA trust alone, which is precisely the posture of
  // not calling this function at all. "initialized" was true of the code and
  // false of the control.
  //
  // That is the worst failure mode available to a security log. An absent
  // control leaves a gap; an inert control that logs like an active one converts
  // the gap into a false assurance — and this line is exactly what somebody
  // auditing "is pinning on?" would grep for, find, and tick off.
  //
  // So the message now states the POSTURE rather than the fact that a function
  // ran, and its level matches: info only when pins are actually enforced.
  // The structured detail is kept on every branch, because it was genuinely
  // useful for debugging; it is just no longer the whole message.
  const detail =
    `mode=${isDev ? 'development' : 'production'}, ` +
    `pins=${pinState.pins.size}, ` +
    `loadFailed=${pinState.loadFailed}, ` +
    `pinRequired=${pinRequired()}`;

  if (pinState.loadFailed) {
    log.error(
      `NET-F02: certificate pin configuration FAILED TO LOAD, so no pins are in ` +
      `effect and TLS falls back to CA trust alone. (${detail})`
    );
  } else if (pinState.pins.size > 0) {
    log.info(
      `Certificate pinning ACTIVE: ${pinState.pins.size} pin(s) enforced. (${detail})`
    );
  } else if (pinRequired()) {
    log.warn(
      `Certificate pinning NOT ACTIVE: no pins are configured, but ` +
      `RIGRUN_CERT_PIN_REQUIRED is set, so remote connections will be REFUSED ` +
      `rather than accepted unpinned. (${detail})`
    );
  } else {
    log.warn(
      `Certificate pinning NOT ACTIVE: no pins are configured, so TLS is validated ` +
      `by CA trust alone — the same posture as no pinning at all. Set ` +
      `RIGRUN_CERT_PINS (or Settings -> Backend -> Advanced) to enable it. (${detail})`
    );
  }
}
