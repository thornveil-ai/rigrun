// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

// ---------------------------------------------------------------------------
// Which kind of install this is — and therefore what an absent server MEANS.
//
// FINISH.md P0-175 / P0-171. The same observation, "nothing answered", has two
// opposite honest responses:
//
//   operator install    Someone runs a server elsewhere and this app points at
//                       it. The account is theirs, it exists, and the sign-in
//                       form is the way in. P0-71 exists because that form was
//                       once unreachable; it must stay reachable.
//   local-owner install RigRun starts a server on this computer and signs
//                       ITSELF in with a credential it provisions there. The
//                       only account is `local-owner` with a 47-character
//                       random password in local-credential.json. A sign-in
//                       form here is not a weaker answer, it is not an answer:
//                       there is nothing to type.
//
// So the mode is not cosmetic. It decides whether a credential form is the
// user's next action or a dead end.
//
// WHY THIS IS ASYNC, AND WHY IT IS NOT READ FROM localStorage.
// `backend_mode` lives in the ENCRYPTED preference store in Electron, and
// `writePreference` deliberately DELETES the `rigrun_backend_mode` localStorage
// mirror after a successful encrypted write (P3-35). A synchronous localStorage
// read therefore returns null on every Electron install — including a remote
// operator's — and null defaults to 'local'. That would have classified an
// operator install as local-owner and taken away the sign-in form P0-71 was
// filed to restore. One IPC round trip is the price of not doing that.
//
// EVERY FAILURE RESOLVES TO 'operator'. Not knowing the mode is not evidence
// that this is a local install, and the consequence of guessing wrong in that
// direction is a user who cannot sign in at all.
// ---------------------------------------------------------------------------

export type InstallModeStatus = 'resolving' | 'local-owner' | 'operator';

/** The slice of the preload preference bridge this needs, so a test can supply one. */
export interface InstallModePrefReader {
  get: (key: string) => Promise<string | null>;
}

export interface InstallModeFacts {
  status: Exclude<InstallModeStatus, 'resolving'>;
  /**
   * Local mode with `component_server_enabled` explicitly 'false': RigRun did
   * not start a server because this profile told it not to. A different
   * sentence from "it tried and failed", and a different thing to do about it.
   */
  bundledServerDisabled: boolean;
}

/** What the app assumes until the preference store has answered. */
export const UNRESOLVED_INSTALL_MODE: InstallModeFacts = {
  status: 'operator',
  bundledServerDisabled: false,
};

/**
 * Ask the preference store which kind of install this is.
 *
 * Never rejects: this runs on the path that decides what a signed-out user
 * sees, and a rejected promise there would leave them looking at nothing.
 */
export async function resolveInstallMode(
  prefs: InstallModePrefReader | undefined,
): Promise<InstallModeFacts> {
  // No bridge at all means a browser, where this app never started a server and
  // has no credential of its own. The form is the only way in.
  if (!prefs || typeof prefs.get !== 'function') return UNRESOLVED_INSTALL_MODE;

  let mode: string | null;
  try {
    mode = await prefs.get('backend_mode');
  } catch {
    return UNRESOLVED_INSTALL_MODE;
  }

  // index.ts: `const effectiveMode = backendMode || 'local'`. Absent means
  // local there, so it means local here; anything this file does not recognise
  // is treated as somebody else's server.
  const normalised = (mode ?? '').trim();
  if (normalised !== '' && normalised !== 'local') return UNRESOLVED_INSTALL_MODE;

  let serverComponent: string | null = null;
  try {
    serverComponent = await prefs.get('component_server_enabled');
  } catch {
    // Unknown. The mode is still local-owner; only the explanation is poorer.
  }

  return {
    status: 'local-owner',
    // index.ts: `!== 'false'` keeps it enabled, so only the literal 'false'
    // means switched off. Mirrored exactly rather than re-invented.
    bundledServerDisabled: serverComponent === 'false',
  };
}
