// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BACKEND_PORT_ENV_VAR,
  DEFAULT_BACKEND_PORT,
  DEFAULT_ROLLING_ALIAS_PORT,
  parsePortOverride,
} from './backend-port';

/** The custom protocol scheme for deep links */
export const APP_PROTOCOL = 'rigrun';

/**
 * The env var naming where the DESKTOP should reach the Go server.
 *
 * It is `RIGRUN_SERVER_URL` as of FINISH.md P5-26(1). It used to be
 * `RIGRUN_BACKEND_URL`, which already meant something else.
 *
 * THE COLLISION, CONCRETELY. `RIGRUN_BACKEND_URL` is the Go server's own,
 * older, documented name for "where the SERVER finds its model engine" —
 * internal/backend/config.go reads it, docker-compose.production.yml sets it to
 * the Ollama container, and internal/orchestrator/readiness.go names it in the
 * error text an operator sees. backend-process.ts builds the child environment
 * as `{...process.env}` and then does:
 *
 *     if (!backendEnv.RIGRUN_BACKEND_URL) backendEnv.RIGRUN_BACKEND_URL = 'http://127.0.0.1:11434';
 *
 * so a developer who exported RIGRUN_BACKEND_URL to point the DESKTOP at a
 * remote server was, in the same breath, telling the spawned Go server that its
 * inference engine lives at that address. The server then lists no models and
 * every chat fails, with nothing anywhere connecting the two facts. One
 * variable, two unrelated consumers, and the second one silent.
 *
 * WHY RENAME NOW, AND WHY THIS SIDE. The previous wave documented rather than
 * changed it because renaming an environment variable is a migration. That
 * reasoning was right then and is wrong now: the desktop app is unreleased and
 * the repository is private, so there is no installed base whose scripts break
 * — the same last-free-moment argument that justified renaming the Go module
 * today. And of the two meanings, the server's is the one with the documented
 * history and the operator-facing compose files; the desktop's was the
 * interloper. So the desktop moved.
 *
 * NO FALLBACK TO THE OLD NAME, deliberately. Reading RIGRUN_BACKEND_URL "for
 * compatibility" when RIGRUN_SERVER_URL is unset would reinstate the exact
 * collision this removes. Instead backend-process.ts warns, at the point where
 * the value is actually handed to the server, that it is being used as the
 * model-engine URL and names RIGRUN_SERVER_URL if that is not what was meant.
 */
export const SERVER_URL_ENV_VAR = 'RIGRUN_SERVER_URL';

/**
 * The Go backend base URL.
 *
 * This used to be a module-level `const BACKEND_BASE_URL`, which meant the
 * backend's address was frozen at import time — so when the backend had to
 * start on a different port because 8787 was taken, nothing in the main process
 * could follow it (FINISH.md P5-24). It is now read through a function and
 * updated once, by index.ts, after startBackend() reports which port it got.
 *
 * Use RIGRUN_BACKEND_PORT to move the port; RIGRUN_SERVER_URL to move the whole
 * origin.
 *
 * THAT LAST SENTENCE WAS HALF TRUE UNTIL FINISH.md P0-1632, AND THE HALF THAT
 * WAS FALSE SENT THE APP TO SOMEBODY ELSE'S SERVER.
 * ---------------------------------------------------------------------------
 * RIGRUN_BACKEND_PORT moved the port the backend was SPAWNED on, and index.ts
 * then called setBackendBaseUrl() with the port it got. But `startBackend()`
 * returns `port: null` on `binary-missing` and on `port-unavailable`, and on
 * those two paths index.ts never calls it — so the value below stayed at the
 * literal default and the main process spent the run probing
 * `http://localhost:8787/health`. For a user who had explicitly pinned a
 * different port that is a silent fallback onto an address they told us not to
 * use; on this machine it is the owner's own live server.
 *
 * It is also what made the packaged smoke harness set RIGRUN_SERVER_URL for
 * isolation — a variable bootstrapPreferencesFromEnv() reads as configuration,
 * which is how every packaged run in this project's history completed
 * onboarding before it drew a frame. The harness stopped setting it; this is
 * the line that lets it stop.
 *
 * An UNUSABLE value keeps the default deliberately. `RIGRUN_BACKEND_PORT=
 * not-a-port` is a failure the resolver reports by name (P3-279), and
 * manufacturing an origin out of a string that is not a port would put a second
 * wrong address into the same error.
 */
const pinnedStartupPort = parsePortOverride(process.env[BACKEND_PORT_ENV_VAR]);
let resolvedBackendBaseUrl =
  process.env[SERVER_URL_ENV_VAR] ||
  `http://localhost:${typeof pinnedStartupPort === 'number' ? pinnedStartupPort : DEFAULT_BACKEND_PORT}`;

/** Where the desktop app should reach the Go backend right now. */
export function getBackendBaseUrl(): string {
  return resolvedBackendBaseUrl;
}

/** The address this process starts at: the environment, else the local port. */
const startupBackendBaseUrl = resolvedBackendBaseUrl;

/** Point the main process at a different backend origin (no trailing slash). */
export function setBackendBaseUrl(url: string): void {
  resolvedBackendBaseUrl = url.replace(/\/+$/, '');
}

/**
 * Go back to where this process started.
 *
 * FINISH.md P0-365. Clearing `backend_url` means "use the local backend
 * again", and without this the main process would keep probing the remote
 * address the user just deleted -- which reads as a dead server rather than as
 * a setting that was removed. The startup value is captured once, at module
 * load, so it is the environment's or the local port's and never a previously
 * typed remote.
 */
export function resetBackendBaseUrl(): void {
  resolvedBackendBaseUrl = startupBackendBaseUrl;
}

/**
 * The rolling-memory alias port the backend was actually told to use.
 *
 * FINISH.md P0-205, and it is `resolvedBackendBaseUrl` above with a different
 * number on it. `startBackend()` already resolves this properly -- it calls
 * `resolveRollingAliasPort()`, honours RIGRUN_ROLLING_MEMORY_PORT, probes the
 * port and logs a notice when a stranger holds it -- and then DROPPED the
 * answer on the floor. The one place in the main process that needed it,
 * window.ts's CSP builder, wrote `parsed.port = '8096'` instead.
 *
 * That is the shape the whole of P0-205 is about: a value the server reports
 * (GET /health `rolling_alias.port`) and this process resolves, re-derived by
 * arithmetic at the point of use. Here the failure is not a green probe but its
 * mirror image -- with the alias moved, `lib/api.ts` correctly routes chat to
 * the real port via `getRollingAliasPort()` and the CSP, still naming 8096,
 * BLOCKS it. The user gets a Content-Security-Policy violation in a console
 * they are not looking at rather than any sentence naming a port.
 *
 * Mutable for the same reason the backend base URL is: the honest value is not
 * known until the resolver has run.
 */
let resolvedRollingAliasPort = DEFAULT_ROLLING_ALIAS_PORT;

/** The alias port this process told the backend to bind, right now. */
export function getRollingAliasPort(): number {
  return resolvedRollingAliasPort;
}

/**
 * Record the alias port the resolver settled on.
 *
 * Refuses anything that is not a usable TCP port rather than storing it: a 0
 * here would serialise into an origin with no port at all -- the backend's own
 * origin wearing the alias's name -- which is exactly the silent-widening the
 * CSP exists to prevent. The Go side refuses the same value for the same
 * reason (`rollingAliasPort()` in internal/server/server.go).
 */
export function setRollingAliasPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `setRollingAliasPort: ${port} is not a TCP port (expected 1-65535). ` +
        `Refusing to widen the CSP to an origin with no port.`,
    );
  }
  resolvedRollingAliasPort = port;
}

/** The renderer dev server port */
export const DEV_SERVER_PORT = 3456;

/** Auto-update check interval (4 hours) */
export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// There is no backend health TIMEOUT any more, and that is the fix.
//
// FINISH.md P0-161. What used to be here was
//
//	/** Backend health check timeout (30s to accommodate slow laptops on first run) */
//	export const BACKEND_HEALTH_TIMEOUT_MS = 30000;
//
// and the comment was the tell. It named the case it was chosen for — a slow
// laptop on first run — and it did not cover this workstation: measured cold
// starts of 47s and 175s against a 30-second budget, a 6x miss. The reflex is to
// raise the number. That is the wrong shape of repair, twice over. It hides a
// structural cost until a machine is slow enough to expose it again, and it
// cannot be chosen correctly by anyone, because the quantity being bounded was
// the sum of a Defender scan of an unsigned 26 MB executable, a model-server
// sweep over the local network, and a Docker probe — three durations set by the
// user's machine and the user's network, not by this app.
//
// So the quantity was removed instead of retuned:
//
//  * The SERVER binds its port in the first ~120ms and answers every request
//    with the startup phase it is in (go-server internal/server/boot_gate.go).
//    "Still starting" and "never coming" stopped being the same observation.
//  * The DESKTOP watches that instead of waiting on it
//    (electron/main/backend-readiness.ts), and the window is created before the
//    watch begins, so nothing about the backend is on the path to first paint.
//  * The only deadline left is BIND_DEADLINE_MS, which bounds a port that has
//    NEVER answered — a claim that can be justified from measurement, and is,
//    where it is defined. It decides when the user is TOLD. It does not decide
//    whether the app works.
// ---------------------------------------------------------------------------
