// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Who the lock screen says you are. FINISH.md P0-162.
//
// It used to say `session?.userId ?? 'User'`, which is the server's primary
// key. Measured in the packaged app: the name read `7deefca9-...` and the
// avatar -- which takes the first letter of each word of the name -- read `7`.
//
// The username is not missing. The main process stores it under the
// allowlisted 'username' credential key on every successful sign-in, including
// the silent local-owner one, and exposes it through the existing
// `credentials.retrieve` bridge. Nothing had to be derived; something had to be
// asked for.
//
// THE RULE THIS FILE EXISTS TO HOLD: a UUID is never a name. If the username
// cannot be read, the caller gets the generic placeholder, NOT the identifier.
// A key rendered in a slot labelled for a person is a confident wrong answer;
// a placeholder is an honest one.
// ---------------------------------------------------------------------------

export interface LockedIdentity {
  /** What to print as the person's name. Never an identifier. */
  name: string;
  /** The secondary line. Empty unless the username is genuinely an address. */
  email: string;
}

/** What the lock screen shows before, or instead of, an answer. */
export const UNKNOWN_LOCKED_IDENTITY: LockedIdentity = { name: 'User', email: '' };

/** The slice of the preload bridge this needs, so a test can supply one. */
export interface CredentialReader {
  retrieve?: (key: string) => Promise<string | null>;
}

/**
 * Canonical 8-4-4-4-12 hex. Matched so that a username which somehow IS a UUID
 * -- the shape the defect actually produced -- is refused here too, rather than
 * only being refused on the path that used to read `session.userId`.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when a string is an identifier rather than something to call a person. */
export function looksLikeAnIdentifier(value: string): boolean {
  const v = value.trim();
  if (UUID.test(v)) return true;
  // A long unbroken run of hex with no word in it is a key by any other name.
  if (v.length >= 16 && /^[0-9a-f]+$/i.test(v)) return true;
  return false;
}

/**
 * Ask the desktop bridge who is signed in.
 *
 * Never throws and never rejects: this runs while the user is already locked
 * out, and a rejected promise there would replace a name with a blank screen.
 * Every failure resolves to the placeholder.
 */
export async function resolveLockedIdentity(
  credentials: CredentialReader | undefined,
): Promise<LockedIdentity> {
  if (!credentials?.retrieve) return UNKNOWN_LOCKED_IDENTITY;

  let stored: string | null;
  try {
    stored = await credentials.retrieve('username');
  } catch {
    return UNKNOWN_LOCKED_IDENTITY;
  }

  if (typeof stored !== 'string') return UNKNOWN_LOCKED_IDENTITY;
  const name = stored.trim();
  if (!name) return UNKNOWN_LOCKED_IDENTITY;
  if (looksLikeAnIdentifier(name)) return UNKNOWN_LOCKED_IDENTITY;

  return { name, email: name.includes('@') ? name : '' };
}
