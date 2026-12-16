// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Backend port resolution.
 *
 * Why this file exists (FINISH.md P5-24). The backend port used to be the
 * literal 8787 in two places in backend-process.ts: a pre-flight probe and the
 * `-port` spawn argument. There was no override and no alternative. If anything
 * else held 8787 the app called dialog.showErrorBox — which is SYNCHRONOUS and
 * blocks the main process — from inside app.whenReady(), before any window is
 * created. The startup chain never continued: no health probe, no offline mode,
 * no window. Reproduced 2026-08-24 against the installed build at
 * %LOCALAPPDATA%\Programs\RigRun with a foreign process on 8787: the log stops
 * dead at "Port 8787 is already in use — cannot start backend" and the only
 * window the process ever owns is titled "Error".
 *
 * The rule this obeys: no SILENT degradation. Moving to another port is fine;
 * moving to another port without the user being able to find out is not. Every
 * outcome below is either the port the user asked for, or an outcome the caller
 * is obliged to surface.
 *
 * Deliberately NOT an ephemeral (port 0) allocation. A port that changes on
 * every launch cannot be firewalled, bookmarked, or referenced in a support
 * question, and would silently invalidate a `backend_url` the user typed in
 * onboarding. The candidate list is small, fixed and greppable instead.
 */

import net from 'net';

/** The port the backend uses when nothing is in the way. */
export const DEFAULT_BACKEND_PORT = 8787;

/** Environment variable that pins the backend port explicitly. */
export const BACKEND_PORT_ENV_VAR = 'RIGRUN_BACKEND_PORT';

/**
 * Ports tried, in order, when the default is taken and the user has not pinned
 * one. 8788 is deliberately absent (pyros-process.ts uses it) and so is 8096
 * (Rolling Memory's default, allow-listed in window.ts CSP).
 */
export const FALLBACK_BACKEND_PORTS: readonly number[] = [
  8800, 8801, 8802, 8803, 8804, 8805, 8806, 8807, 8808, 8809,
];

export type PortResolution =
  /** Nothing was in the way; the default port is ours. */
  | { outcome: 'default'; port: number }
  /** The user pinned a port via the env var and it was free. */
  | { outcome: 'explicit'; port: number }
  /** The default was taken; we moved. The caller MUST tell the user. */
  | { outcome: 'moved'; port: number; from: number; blocked: number[] }
  /** The user pinned a port and it is taken. We do not second-guess them. */
  | { outcome: 'explicit-busy'; port: number }
  /** The env var was set to something that is not a port. */
  | { outcome: 'invalid-env'; raw: string }
  /** Every candidate was taken. */
  | { outcome: 'exhausted'; tried: number[] };

/**
 * Can we actually BIND this port on loopback?
 *
 * The predecessor of this function probed by CONNECTing and treated
 * ECONNREFUSED as "free". That answers a different question: a port can refuse
 * connections and still be unbindable (held with SO_EXCLUSIVEADDRUSE, reserved
 * by the Windows dynamic-port range, or blocked by a filter driver). Binding is
 * the only test whose success implies the backend will succeed.
 *
 * Still a TOCTOU window — something can take the port between our close() and
 * the backend's listen(). That race is handled downstream: the Go backend
 * log.Fatalf()s on bind failure (cmd/serve/main.go:1065) and the exit is
 * reported, not swallowed.
 */
export function isPortBindable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (free: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(free);
    };
    server.once('error', () => {
      finish(false);
    });
    server.once('listening', () => {
      server.close(() => finish(true));
    });
    try {
      server.listen(port, host);
    } catch {
      finish(false);
    }
  });
}

/**
 * Parse the port override. Returns null when unset/blank, the number when
 * valid, and the string 'invalid' when set to something unusable — a typo in an
 * explicit setting is an error to report, not a value to ignore.
 */
export function parsePortOverride(raw: string | undefined): number | null | 'invalid' {
  if (raw === undefined || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 'invalid';
  const n = Number(trimmed);
  // 0 would mean "ephemeral", which this resolver deliberately does not do.
  if (!Number.isInteger(n) || n < 1 || n > 65535) return 'invalid';
  return n;
}

export interface ResolveOptions {
  /** Raw value of RIGRUN_BACKEND_PORT. */
  envValue?: string;
  /** Injectable for tests. Defaults to the real bind probe. */
  isBindable?: (port: number) => Promise<boolean>;
  defaultPort?: number;
  fallbacks?: readonly number[];
}

/**
 * Decide which port the backend should listen on.
 *
 * No branch of this function returns a port silently different from what the
 * user asked for: 'moved' carries the port it moved off and every port it found
 * blocked, so the caller can say exactly what happened and why.
 */
export async function resolveBackendPort(options: ResolveOptions = {}): Promise<PortResolution> {
  const {
    envValue,
    isBindable = isPortBindable,
    defaultPort = DEFAULT_BACKEND_PORT,
    fallbacks = FALLBACK_BACKEND_PORTS,
  } = options;

  const override = parsePortOverride(envValue);
  if (override === 'invalid') {
    return { outcome: 'invalid-env', raw: (envValue ?? '').trim() };
  }

  if (override !== null) {
    // Explicit request. If it is taken we report that, we do not wander off to
    // some other port the user never named.
    return (await isBindable(override))
      ? { outcome: 'explicit', port: override }
      : { outcome: 'explicit-busy', port: override };
  }

  if (await isBindable(defaultPort)) {
    return { outcome: 'default', port: defaultPort };
  }

  const blocked: number[] = [defaultPort];
  for (const candidate of fallbacks) {
    if (await isBindable(candidate)) {
      return { outcome: 'moved', port: candidate, from: defaultPort, blocked: [...blocked] };
    }
    blocked.push(candidate);
  }

  return { outcome: 'exhausted', tried: blocked };
}

/** Human-readable one-liner for the log. Also used as the notice body. */
export function describeResolution(r: PortResolution): string {
  switch (r.outcome) {
    case 'default':
      return `Backend port ${r.port}.`;
    case 'explicit':
      return `Backend port ${r.port} (pinned by ${BACKEND_PORT_ENV_VAR}).`;
    case 'moved':
      return (
        `Port ${r.from} was already in use by another program, so RigRun's server ` +
        `started on port ${r.port} instead. Nothing is lost — the app is pointed at ` +
        `the new port. Ports checked and found busy: ${r.blocked.join(', ')}. ` +
        `To pin a specific port, set ${BACKEND_PORT_ENV_VAR}.`
      );
    case 'explicit-busy':
      return (
        `${BACKEND_PORT_ENV_VAR} is set to ${r.port} and that port is already in use. ` +
        `RigRun will not move off a port you asked for. Free port ${r.port}, or set ` +
        `${BACKEND_PORT_ENV_VAR} to a different port, then restart RigRun.`
      );
    case 'invalid-env':
      return (
        `${BACKEND_PORT_ENV_VAR} is set to "${r.raw}", which is not a port number ` +
        `(expected 1-65535). RigRun did not start its server. Fix or clear ` +
        `${BACKEND_PORT_ENV_VAR} and restart.`
      );
    case 'exhausted':
      return (
        `Every port RigRun tried is in use (${r.tried.join(', ')}). RigRun did not ` +
        `start its server. Free one of those ports, or set ${BACKEND_PORT_ENV_VAR} to ` +
        `a port that is free, then restart.`
      );
  }
}

// ---------------------------------------------------------------------------
// THE SECOND PORT (FINISH.md P3-242)
//
// The backend binds TWO listeners, not one. Besides the main port above, it
// binds the Rolling Memory compatibility alias:
//
//     SERVER_START | rolling_memory_addr=127.0.0.1:8096
//
// RIGRUN_BACKEND_PORT does not cover it, and until now nothing on this side
// resolved it either: 8096 was excluded from FALLBACK_BACKEND_PORTS (correctly —
// we must not take the alias port for the main server) and then never probed on
// its own behalf. So the alias had no 'moved' outcome, no 'busy' outcome, and no
// outcome at all. It was the one port the app could not reason about.
//
// WHY THAT IS WORSE THAN AN ORDINARY PORT CLASH, AND WHY IT DOES NOT MOVE.
// The renderer does not learn this port from the backend. It DERIVES it, by
// taking backend_url and swapping the port to 8096 (apps/desktop/src/lib/api.ts,
// ROLLING_MEMORY_DEFAULT_PORT). So if something else on the machine already
// holds 8096:
//
//   - the Go server's bind fails. It does not crash — internal/server/server.go
//     records rollingAlias.Err and logs SERVER_WARN | rolling_memory_listen_failed
//     with the remark "a client that probes it may reach a different backend";
//   - and the renderer, deriving 8096 by arithmetic, probes it anyway —
//     reaching SOMEBODY ELSE'S LISTENER.
//
// That is the actual hazard, and it is why this resolver reports rather than
// relocates. Moving the alias to a free port would be worse: the server would be
// on a port the renderer's arithmetic cannot produce, so the feature would be
// just as unavailable, minus the warning. The honest outcomes are "we got it",
// "you pinned it and we got it", and "something else has it, here is what that
// means" — the last one stated BEFORE the backend starts, rather than inferred
// afterwards from rolling_alias.bound in /health.

/** The alias port the renderer derives by arithmetic from backend_url. */
export const DEFAULT_ROLLING_ALIAS_PORT = 8096;

/** Environment variable the Go server reads for the alias port. */
export const ROLLING_ALIAS_PORT_ENV_VAR = 'RIGRUN_ROLLING_MEMORY_PORT';

/** Environment variable that disables the Go server's alias listener. */
export const ROLLING_ALIAS_DISABLE_ENV_VAR = 'RIGRUN_ROLLING_MEMORY_DISABLE';

/** Matches Go envutil.Flag("RIGRUN_ROLLING_MEMORY_DISABLE"): 1/true/yes/on. */
export function isRollingAliasDisabled(raw: string | undefined): boolean {
  if (!raw) return false;
  switch (raw.trim().toLowerCase()) {
    case '1':
    case 'true':
    case 'yes':
    case 'on':
      return true;
    default:
      return false;
  }
}

export type AliasResolution =
  /** Nothing was in the way; the alias port is ours. */
  | { outcome: 'default'; port: number }
  /** An operator pinned it via the env var and it was free. */
  | { outcome: 'explicit'; port: number }
  /** An operator pinned it and it is taken. We do not second-guess them. */
  | { outcome: 'explicit-busy'; port: number }
  /** The env var was set to something that is not a port. */
  | { outcome: 'invalid-env'; raw: string }
  /** Default alias port is held by another process. Report, do not move. */
  | { outcome: 'held-by-other'; port: number };

export interface ResolveAliasOptions {
  /** Raw value of RIGRUN_ROLLING_MEMORY_PORT. */
  envValue?: string;
  /** Injectable for tests. Defaults to the real bind probe. */
  isBindable?: (port: number) => Promise<boolean>;
  defaultPort?: number;
}

/**
 * Decide what to tell the backend about the Rolling Memory alias port, and what
 * to tell the log. Deliberately has no fallback list — see the block comment
 * above for why relocating this particular port helps nobody.
 */
export async function resolveRollingAliasPort(
  options: ResolveAliasOptions = {},
): Promise<AliasResolution> {
  const {
    envValue,
    isBindable = isPortBindable,
    defaultPort = DEFAULT_ROLLING_ALIAS_PORT,
  } = options;

  const override = parsePortOverride(envValue);
  if (override === 'invalid') {
    return { outcome: 'invalid-env', raw: (envValue ?? '').trim() };
  }

  if (override !== null) {
    return (await isBindable(override))
      ? { outcome: 'explicit', port: override }
      : { outcome: 'explicit-busy', port: override };
  }

  return (await isBindable(defaultPort))
    ? { outcome: 'default', port: defaultPort }
    : { outcome: 'held-by-other', port: defaultPort };
}

/** Human-readable one-liner for the log, matching describeResolution's tone. */
export function describeAliasResolution(r: AliasResolution): string {
  switch (r.outcome) {
    case 'default':
      return `Rolling Memory alias port ${r.port}.`;
    case 'explicit':
      return `Rolling Memory alias port ${r.port} (pinned by ${ROLLING_ALIAS_PORT_ENV_VAR}).`;
    case 'explicit-busy':
      return (
        `${ROLLING_ALIAS_PORT_ENV_VAR} is set to ${r.port} and that port is already in ` +
        `use. The Rolling Memory alias will not be served by RigRun. Free port ${r.port} ` +
        `or set ${ROLLING_ALIAS_PORT_ENV_VAR} to a free port, then restart RigRun.`
      );
    case 'invalid-env':
      return (
        `${ROLLING_ALIAS_PORT_ENV_VAR} is set to "${r.raw}", which is not a port number ` +
        `(expected 1-65535). Falling back to ${DEFAULT_ROLLING_ALIAS_PORT}.`
      );
    case 'held-by-other':
      // FINISH.md P0-2642. This used to end "Rolling Memory features will not
      // work ... Free port, or set RIGRUN_ROLLING_MEMORY_PORT, then restart",
      // and lane 67A caught it contradicting the in-app banner in one
      // screenshot of one launch. The banner was right: after
      // `rolling_memory_listen_failed` the server answered /health,
      // /api/v1/folders and /api/v1/models/local all 200. Nothing stopped
      // working, and the alarming half was the one the user had to click
      // through. The env-var remedy was also terminal homework on a first
      // screen, which this product has a standing rule against -- and
      // homework-gate passes, so this surface is outside its subject.
      //
      // The real limitation is kept because it is true and non-obvious: the
      // alias port is derived by ARITHMETIC rather than announced, so a client
      // probing it reaches whoever holds it. That is worth saying. It is not a
      // reason to tell someone their chat is broken.
      return (
        `Port ${r.port} is already in use by another program, so RigRun is serving ` +
        `main port instead. Chat, memory and search are unaffected -- both ports ` +
        `serve the same thing. The one exception is a client that reaches RigRun ` +
        `at port ${r.port} directly: RigRun's UI derives that port by arithmetic ` +
        `rather than being told, so such a client would reach whichever program ` +
        `holds it. RigRun will use port ${r.port} again next time it starts, once ` +
        `the port is free.`
      );
  }
}

/** True when the alias resolution yielded a port the backend can bind. */
export function isAliasUsable(
  r: AliasResolution,
): r is Extract<AliasResolution, { outcome: 'default' | 'explicit' }> {
  return r.outcome === 'default' || r.outcome === 'explicit';
}

/**
 * Whether an unusable alias resolution is worth a BLOCKING DIALOG, as opposed
 * to the log line and the in-app banner that every outcome already gets.
 *
 * FINISH.md P0-2642, second half. The first half of that row -- the modal
 * saying "Rolling Memory features will not work" while the banner behind it
 * said "your conversations, memory and search are unaffected" -- was fixed by
 * rewriting the sentence, and the two surfaces now agree. They agree by saying
 * the SAME THING TWICE, one of them in a window the user has to dismiss before
 * they can use the product, on their first launch.
 *
 * `held-by-other` is a degradation the product recovers from on its own: the
 * server answered /health, /api/v1/folders and /api/v1/models/local 200 through
 * the whole episode, and `rolling-memory-degraded-banner.tsx` already renders
 * `rollingMemory.aliasContendedPort` from the server's own `rolling_alias`
 * health, in the window, without interrupting anything. Nothing is lost by not
 * also stopping the app to say it.
 *
 * The other two failures are NOT that. Both mean the operator set
 * RIGRUN_ROLLING_MEMORY_PORT and their value did not take -- `explicit-busy`
 * because the port they pinned is held, `invalid-env` because what they typed
 * is not a port. The banner cannot report either, because it reads the server's
 * resolved state and knows nothing about what was asked for. A person who
 * configured something and was silently overruled has to be told.
 */
export function aliasFailureNeedsDialog(r: AliasResolution): boolean {
  if (isAliasUsable(r)) return false;
  return r.outcome !== 'held-by-other';
}

/**
 * The value that FAILED, as the caller supplied it — or null when the failure
 * was not about a value anybody chose.
 *
 * FINISH.md P3-279. The bad-port screen named `http://localhost:8787/health`
 * first, then a randomly allocated port, and never `not-a-port` — the value the
 * user had actually set. Naming a port the user did not supply, in an error
 * about a port, is worse than naming none: it sends them to check 8787, which
 * is not the problem.
 *
 * The reason it could not name it was structural rather than a wording mistake.
 * Every one of these outcomes already carries the offending value, and the only
 * thing that reached the screen was a URL rebuilt from the port the system
 * RESOLVED after the failure — i.e. the default, because a failed resolution
 * leaves the default in place. So the screen was reporting the fallback as
 * though it were the fault. This is the accessor that lets the failing value
 * travel instead.
 *
 * 'exhausted' returns the list rather than null on purpose: nobody typed those
 * ports, but they are the values that were tried and refused, and "every port
 * RigRun tried" with no ports named is the same dead end in a smaller font.
 */
export function offendingPortValue(r: PortResolution): string | null {
  switch (r.outcome) {
    case 'invalid-env':
      return r.raw;
    case 'explicit-busy':
      return String(r.port);
    case 'exhausted':
      return r.tried.join(', ');
    default:
      // 'default', 'explicit' and 'moved' are successes. 'moved' in particular
      // is NOT a failure with an offending value — the port it moved off is
      // reported by describeResolution as part of a success.
      return null;
  }
}

/** True when the resolution yielded a port we can actually start on. */
export function isUsable(r: PortResolution): r is Extract<
  PortResolution,
  { outcome: 'default' | 'explicit' | 'moved' }
> {
  return r.outcome === 'default' || r.outcome === 'explicit' || r.outcome === 'moved';
}
