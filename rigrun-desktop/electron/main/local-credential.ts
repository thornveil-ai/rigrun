// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// The credential this machine's server provisioned for this machine's app.
//
// FINISH.md P0-112 / P3-160. `go-server/internal/server/localowner` writes
// `<dataDir>/local-credential.json` on every start where authentication is on,
// containing a real account with a random 32-byte password. The desktop reads
// it here and logs in through the ordinary `/v1/auth/login` endpoint, so the
// owner of the machine never sees a sign-in form for a server running on their
// own computer.
//
// WHY THIS IS A MODULE AND NOT FOUR LINES INSIDE THE IPC HANDLER. Two callers
// need the same answer and must not be able to drift: `ipc/auth.ts`, which
// signs in with it, and `index.ts`, which checks after startup that the server
// it just launched actually produced one. A second copy of the path expression
// is how P3-160 happened in the first place.
//
// NO FALLBACKS, AND NOTHING SILENT. Every way this can fail is named and
// reported. Before P0-112 a missing credential was an ordinary state — the
// desktop forced `-no-auth`, so the file was never written and the handler's
// quiet "no" was correct. It is not an ordinary state any more: the desktop
// starts its own server with authentication ON, so on a local install the file
// is either there or something is wrong, and the difference between those two
// is not something to swallow into a `catch {}`.
// ---------------------------------------------------------------------------

import { readFileSync, renameSync, rmSync } from 'node:fs';
import { DATA_DIR_ENV_VAR, dataPath } from './data-dir';
import type { LocalCredentialFailure } from '../preload/api';

/** The file `localowner.Path()` writes, relative to the data directory. */
export const LOCAL_CREDENTIAL_FILENAME = 'local-credential.json';

/** Where this install's local-owner credential lives. */
export function localCredentialPath(): string {
  return dataPath(LOCAL_CREDENTIAL_FILENAME);
}

// THE FOUR FAILURE NAMES MOVED TO electron/preload/api.ts — FINISH.md P0-1760.
//
// They were declared here, which was fine while nothing outside the main
// process needed them. `auth:login-local` has always returned one across the
// bridge; what it did not have was a DECLARATION on the bridge, so the renderer
// could not name the thing it was already being handed and collapsed all four
// into `false`. Moving the union to the IPC contract file is the same fix
// PreferenceReadOutcome and BackendReadiness already carry, and it means the
// renderer's exhaustive switch fails to compile if a fifth reason is ever
// added here.
export type { LocalCredentialFailure };

/**
 * The suffix a credential RigRun cannot use is moved aside under.
 *
 * FINISH.md P0-1761. It is RENAMED, never deleted. The file is a secret the
 * user may have copied elsewhere, and a product that silently destroys one is
 * worse than one that sets homework -- but leaving it in place is a permanent
 * first-run wall, because go-server's `localowner.Ensure` deliberately refuses
 * to re-mint over a file it cannot parse (a phone may be paired with the old
 * secret). Moving it aside satisfies both: `Ensure` sees ENOENT and issues a
 * fresh credential, and the old bytes are still on disk under a name that says
 * what happened to them.
 */
export const UNUSABLE_CREDENTIAL_SUFFIX = '.unusable';

/**
 * A JSON parse failure QUOTES THE FILE IT FAILED ON, and that file is a secret.
 *
 * FINISH.md P0-1760. Measured on this box, Node v25.1.0:
 *
 *	JSON.parse('SUPERSECRET-aA1!')
 *	  -> Unexpected token 'S', "SUPERSECRET-aA1!" is not valid JSON
 *
 * V8 echoes up to about thirty characters of the INPUT inside double quotes.
 * For `local-credential.json` that input is an admin password, and the message
 * was being written verbatim into `main.log`, into a startup dialog, and -- as
 * of this row -- across the IPC bridge into the RENDERER, which is precisely
 * the boundary P0-17 was built to keep the password behind.
 *
 * So the echo is removed at the one place the detail is produced, which fixes
 * the log, the dialog and the bridge together rather than three times.
 *
 * THE RULE IS STRUCTURAL, NOT A PHRASE MATCH. Matching V8's wording ("is not
 * valid JSON", "Unexpected token") would be a guess about an engine message
 * that has already changed shape twice; matching the QUOTE is a property of
 * how the echo is delimited, and it fails closed -- a message with no quote in
 * it has nothing quoted, and a message with an unexpected quote loses its tail
 * rather than leaking it. The position clause, which is the genuinely useful
 * part, sits BEFORE the echo in every form of the message and survives.
 */
export function redactParserEcho(message: string): string {
  const quote = message.indexOf('"');
  if (quote < 0) return message;
  const head = message.slice(0, quote).replace(/[,\s]+$/, '');
  return `${head || 'the file is not valid JSON'} (the parser quoted the file back, and the file is a secret, so the rest of its message is not repeated)`;
}

export type LocalCredentialResult =
  | { ok: true; path: string; username: string; password: string }
  | { ok: false; path: string; reason: LocalCredentialFailure; detail: string };

/**
 * Read the local-owner credential.
 *
 * Never throws and never guesses: every outcome is a value the caller can
 * report verbatim, including the path it looked in, because "we looked in the
 * wrong place" is the failure this whole module exists to make impossible to
 * mistake for "there is nothing to find".
 */
export function loadLocalCredential(): LocalCredentialResult {
  const path = localCredentialPath();

  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, path, reason: code === 'ENOENT' ? 'missing' : 'unreadable', detail };
  }

  let parsed: { username?: unknown; password?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch (err) {
    return {
      ok: false,
      path,
      reason: 'malformed',
      detail: redactParserEcho(err instanceof Error ? err.message : String(err)),
    };
  }

  if (typeof parsed?.username !== 'string' || typeof parsed?.password !== 'string' ||
      parsed.username === '' || parsed.password === '') {
    return {
      ok: false,
      path,
      reason: 'incomplete',
      detail: 'the file parsed but does not contain both a username and a password',
    };
  }

  return { ok: true, path, username: parsed.username, password: parsed.password };
}

/**
 * One sentence a human can act on, naming the path and — when it is in play —
 * the environment variable that chose it.
 *
 * `RIGRUN_DATA_DIR` is named only when it is actually set, because on a normal
 * install it is not, and telling someone about a variable they never touched
 * sends them looking in the wrong direction.
 */
export function describeLocalCredentialFailure(result: {
  path: string;
  reason: LocalCredentialFailure;
  detail: string;
}): string {
  const configured = (process.env[DATA_DIR_ENV_VAR] ?? '').trim();
  const where = configured
    ? `${result.path} (chosen by ${DATA_DIR_ENV_VAR}=${configured})`
    : result.path;

  switch (result.reason) {
    case 'missing':
      return `RigRun could not sign in to its own server: no local credential at ${where}.`;
    case 'unreadable':
      return `RigRun could not read the local credential at ${where}: ${result.detail}`;
    case 'malformed':
      return `The local credential at ${where} is not valid JSON: ${result.detail}. Delete it and restart RigRun to have a new one issued.`;
    case 'incomplete':
      return `The local credential at ${where} is incomplete: ${result.detail}. Delete it and restart RigRun to have a new one issued.`;
  }
}

/**
 * Whether re-issuing is the cure for this failure, or merely a way to destroy
 * something that was not the problem. FINISH.md P0-1761.
 *
 * TRUE for `malformed` and `incomplete` ONLY, and the two exclusions are the
 * whole of the judgement:
 *
 *   `missing`     there is nothing to move aside. The server provisions one on
 *                 its next start, so the cure is waiting, not a button.
 *   `unreadable`  the file may be perfectly valid and merely locked or
 *                 permission-denied -- the read failed, so NOTHING is known
 *                 about its contents. Quarantining on this reason would move a
 *                 good credential aside on the strength of a transient error,
 *                 and go-server's own comment says why that is expensive: a
 *                 phone already paired with that secret loses its pairing with
 *                 no explanation. The rename would very likely fail for the
 *                 same reason the read did anyway.
 *
 * The two that ARE true are exactly the two `localowner.load()` rejects: JSON
 * that will not unmarshal, and a record with no username or password. In both
 * the file has been READ and is known to be unusable by anything.
 */
export function isReissuable(reason: LocalCredentialFailure): boolean {
  return reason === 'malformed' || reason === 'incomplete';
}

/** Where a quarantined credential is moved to. */
export function quarantinePath(): string {
  return localCredentialPath() + UNUSABLE_CREDENTIAL_SUFFIX;
}

export type QuarantineResult =
  | { ok: true; quarantinedTo: string }
  | { ok: false; error: string };

/**
 * Move an unusable credential aside so the server can issue a new one.
 *
 * FAIL-CLOSED ON ITS OWN PRECONDITION. It re-reads the file itself rather than
 * trusting the caller's classification, because the caller's read may be
 * seconds old and the server may have written a good credential in between --
 * and the cost of being wrong here is destroying a working pairing. A file that
 * now reads fine is left exactly where it is and the caller is told so.
 */
export function quarantineUnusableCredential(): QuarantineResult {
  const path = localCredentialPath();
  const current = loadLocalCredential();

  if (current.ok) {
    return {
      ok: false,
      error:
        `The credential at ${path} reads correctly now, so it was left alone. ` +
        'RigRun does not move aside a credential it can use: a phone paired with ' +
        'it would lose its pairing for nothing.',
    };
  }

  if (!isReissuable(current.reason)) {
    return {
      ok: false,
      error:
        `The credential at ${path} cannot be re-issued from here (${current.reason}): ` +
        describeLocalCredentialFailure(current),
    };
  }

  const target = quarantinePath();
  try {
    // A previous quarantine may already be sitting there. rmSync with force
    // tolerates its absence, which is the ordinary case.
    rmSync(target, { force: true });
    renameSync(path, target);
  } catch (err) {
    return {
      ok: false,
      error:
        `Could not move ${path} aside: ` +
        (err instanceof Error ? err.message : String(err)),
    };
  }

  return { ok: true, quarantinedTo: target };
}
