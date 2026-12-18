// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Where RigRun keeps its data — the DESKTOP's half of the answer.
//
// FINISH.md P3-160. The Go server resolves this in exactly one place,
// `go-server/internal/envutil.DataDir()`: `RIGRUN_DATA_DIR` when set, otherwise
// `~/.rigrun`. The desktop resolved it in two places with the same expression
// copied out (backend-process.ts, pyros-process.ts) and, in the one place it
// mattered most, did not resolve it at all — `ipc/auth.ts` hardcoded
// `join(homedir(), '.rigrun', 'local-credential.json')`.
//
// The consequence was not cosmetic. Once the desktop stops passing `-no-auth`
// (P0-112), the server provisions the local-owner credential into
// `envutil.DataDir()`. An install that sets `RIGRUN_DATA_DIR` therefore
// provisions a credential at a path the desktop never looks in, `loginLocal()`
// finds nothing, and the app is back to having no authority — the P0-70 failure
// mode wearing different clothes. So there is now ONE expression on this side,
// and it is written to agree with the Go one:
//
//   * The env var wins when set.
//   * Surrounding whitespace is trimmed, and a value that is nothing but
//     whitespace counts as unset — `envutil.resolveDataDir` does
//     `strings.TrimSpace`, and a compose file or shell script routinely leaves
//     a trailing space behind. Two processes disagreeing about whether " /data"
//     and "/data" are the same directory is precisely this defect.
//   * Otherwise `<home>/.rigrun`.
//
// `node:os.homedir()` rather than Electron's `app.getPath('home')` on purpose:
// this must agree with Go's `os.UserHomeDir()`, and both read the same
// environment (`USERPROFILE` on Windows, `HOME` elsewhere) before falling back
// to the OS. Staying off the `electron` module also keeps the resolver usable
// from a plain Node test and from any main-process module regardless of whether
// the app is ready.
// ---------------------------------------------------------------------------

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** The env var naming the directory every persistent store writes into. */
export const DATA_DIR_ENV_VAR = 'RIGRUN_DATA_DIR';

/**
 * The directory RigRun keeps its data in.
 *
 * Mirrors `go-server/internal/envutil.resolveDataDir()`. Read on every call,
 * not memoised: the spawned backend is handed this value in its environment, so
 * a stale capture would be a second source of truth again.
 */
export function resolveDataDir(): string {
  const configured = (process.env[DATA_DIR_ENV_VAR] ?? '').trim();
  if (configured) return configured;
  return defaultDataDir();
}

/**
 * `<home>/.rigrun` — the profile a run uses when nobody redirected it.
 *
 * This is the REAL one: the user's conversations, their credential, their
 * audit log. `resolveDataDir()` returns this when the env var is unset, so
 * there is still one expression for the default and this is it.
 */
export function defaultDataDir(): string {
  return join(homedir(), '.rigrun');
}

/**
 * Whether this run was pointed at a profile OTHER than the real one.
 *
 * FINISH.md P0-72. The Go server's audit log deliberately does NOT follow
 * `RIGRUN_DATA_DIR` — `security.DefaultAuditPath()` resolves from
 * `os.UserHomeDir()`, and `internal/security/audit_writeguard.go` documents
 * that as intentional. A development build is therefore blocked from appending
 * to the real `~/.rigrun/audit.log` unless it is handed
 * `RIGRUN_ALLOW_DEV_AUDIT_WRITE=1`, and that is the ONLY guard standing
 * between a redirected run and the production audit chain, precisely because
 * the data dir does not reach it.
 *
 * So the desktop has to know which kind of run this is before it hands that
 * opt-in over. See backend-process.ts.
 *
 * Comparison, not string equality: `resolve` normalises separators and any
 * trailing one, and Windows paths are compared case-insensitively because
 * `C:UsersJesse.rigrun` and `c:/users/jesse/.rigrun` are the same
 * directory and a case-sensitive test would call the real profile a redirect
 * and quietly withhold the opt-in from the person dogfooding the app.
 */
export function isDataDirRedirected(): boolean {
  const norm = (v: string) => {
    const r = resolve(v);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(resolveDataDir()) !== norm(defaultDataDir());
}

/** `<dataDir>/<...segments>`. */
export function dataPath(...segments: string[]): string {
  return join(resolveDataDir(), ...segments);
}
