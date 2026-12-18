// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

// ---------------------------------------------------------------------------
// "THIS OWNER SIGNED OUT DELIBERATELY" — the one fact that has to outlive the
// renderer.
//
// FINISH.md P0-1200. The guard against re-running the silent local-owner
// sign-in was `localOwnerSignedIn`, a `useRef` in page.tsx. A ref lives in the
// React instance, so a reload, a navigation or a process restart reset it and
// the automatic sign-in fired again: the wave-57 packaged lane reloaded the
// signed-out screen and landed at the chat composer, and killing and relaunching
// the installed app did the same. The file's own comment stated the property —
// "The automatic path must not run again after a success" — that the code could
// not hold.
//
// WHAT IS STORED, AND WHY IT IS NOT "no session exists".
// ------------------------------------------------------
// Those are different facts and only one of them may survive a restart:
//
//	no session exists        Ordinary. A fresh machine, an expired session, a
//	                         401 force-logout. RigRun signing itself in with the
//	                         credential it provisioned on this computer is the
//	                         FEATURE — it is why there is no password to type.
//	                         Nothing here records it.
//	the owner signed out     A person chose it. It must last until a person
//	                         chooses otherwise, because that is what the screen
//	                         they land on promises: "Sign back in whenever you
//	                         are ready", beside a button that does it.
//
// Storing the first would suppress auto-sign-in forever on any machine that had
// ever been signed out of, which is a worse defect than the one being fixed.
// So the writer is `useAuth.signOut` — the DELIBERATE sign-out, which P0-981
// split from `logout` precisely because `logout` is also the 401 force-logout
// handler — and nothing else writes it.
//
// WHAT CLEARS IT: a deliberate sign-in, and only that.
// ---------------------------------------------------
// `useAuth.login` (the operator form) and `useAuth.loginLocal` (which the
// automatic path is suppressed from reaching while the record stands, so any
// success is a press of "Sign back in on this computer") both clear it on
// success. A signed-in owner has, by definition, stopped being a signed-out
// one, and leaving the record behind would mean the machine never signed itself
// in again.
//
// Nothing else clears it. In particular a session EXPIRING does not: the user
// did not ask for that and it says nothing about their last deliberate choice.
//
// WHERE IT LIVES. The encrypted preference store, over the same bridge
// `install-mode.ts` reads `backend_mode` from — the app's durable store, and the
// only one that survives a process restart. Not localStorage: `writePreference`
// DELETES its localStorage mirror after a successful encrypted write (P3-35),
// so a mirror here would be a second copy that is wrong half the time.
// ---------------------------------------------------------------------------

/** The preference key. Exported so a test names the same string the code does. */
export const LOCAL_OWNER_SIGNED_OUT_KEY = 'local_owner_signed_out';

/** The only value ever written. Read is an equality test, not a truthiness test. */
const SIGNED_OUT_VALUE = 'true';

/**
 * What the durable store says about the last deliberate choice.
 *
 * Three states and not two. `unreadable` is its own answer because
 * `preferences:get` REJECTS when a value is set but cannot be decrypted —
 * a locked keychain, a profile copied between machines, a read before the app
 * was ready — and P3-163 is the item about that arriving disguised as
 * "unconfigured". Collapsing it into `not-signed-out` here would silently undo
 * a sign-out on exactly the profiles least able to notice.
 */
export type DeliberateSignOut = 'signed-out' | 'not-signed-out' | 'unreadable';

/** The slice of the preload preference bridge this needs, so a test can supply one. */
export interface SignOutPrefStore {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
  delete: (key: string) => Promise<void>;
}

/** The bridge, or undefined when this build has none (a browser). */
export function signOutPrefStore(): SignOutPrefStore | undefined {
  if (typeof window === 'undefined') return undefined;
  const prefs = (window as unknown as { rigrun?: { preferences?: Partial<SignOutPrefStore> } })
    .rigrun?.preferences;
  if (!prefs) return undefined;
  if (
    typeof prefs.get !== 'function' ||
    typeof prefs.set !== 'function' ||
    typeof prefs.delete !== 'function'
  ) {
    return undefined;
  }
  return prefs as SignOutPrefStore;
}

/**
 * Read the record. Never rejects: this runs on the path that decides what a
 * signed-out user sees, and a rejected promise there leaves them looking at
 * nothing.
 *
 * NO BRIDGE IS `not-signed-out`, and that is a statement about this build
 * rather than a fallback. `auth.loginLocal` and `preferences` are halves of the
 * SAME preload bridge: a build without one has neither, so there is no
 * automatic local-owner sign-in for a record to suppress. `resolveInstallMode`
 * reaches the same conclusion from the same absence — no bridge means operator
 * mode, and the gate screen this record feeds is never rendered at all.
 *
 * THE CATCH IS A BRANCH, NOT A SWALLOW. P3-163 forbids a catch that produces
 * the same answer as "absent". This one produces `unreadable`, which the caller
 * acts on differently from both other states.
 */
export async function readDeliberateSignOut(
  prefs: SignOutPrefStore | undefined = signOutPrefStore(),
): Promise<DeliberateSignOut> {
  if (!prefs) return 'not-signed-out';
  let value: string | null;
  try {
    value = await prefs.get(LOCAL_OWNER_SIGNED_OUT_KEY);
  } catch {
    return 'unreadable';
  }
  return value === SIGNED_OUT_VALUE ? 'signed-out' : 'not-signed-out';
}

/**
 * Record that the owner signed out deliberately. Resolves to whether the record
 * will actually survive a restart.
 *
 * REPORTED, NOT ASSUMED. A failed write means this sign-out lasts only as long
 * as the window — the exact defect P0-1200 is — and a caller that cannot tell
 * is a caller that will claim otherwise. `useAuth.signOut` carries it out on
 * `SignOutOutcome` beside `serverAcknowledged`, for the same reason that field
 * exists.
 */
export async function rememberDeliberateSignOut(
  prefs: SignOutPrefStore | undefined = signOutPrefStore(),
): Promise<boolean> {
  if (!prefs) return false;
  try {
    await prefs.set(LOCAL_OWNER_SIGNED_OUT_KEY, SIGNED_OUT_VALUE);
    return true;
  } catch {
    return false;
  }
}

/**
 * Forget it, because the owner has signed back in. Resolves to whether the
 * record is known to be gone.
 *
 * `false` here is the direction that strands a user: a record that outlives the
 * sign-in contradicting it makes a machine that never signs itself in again.
 * The caller logs it rather than reporting it, because unlike a failed WRITE it
 * does not change what the user is looking at right now — they are signed in.
 *
 * NO BRIDGE IS `true`, and this is the one place the two functions are NOT
 * symmetric. The post-condition being reported is "no record stands", and with
 * no durable store there is none and never was. `rememberDeliberateSignOut`
 * reports the opposite post-condition — "a record now stands" — which is false
 * in the same situation. Collapsing either into the other would make a browser
 * build log a failure on every sign-in for a record it cannot have.
 */
export async function clearDeliberateSignOut(
  prefs: SignOutPrefStore | undefined = signOutPrefStore(),
): Promise<boolean> {
  if (!prefs) return true;
  try {
    await prefs.delete(LOCAL_OWNER_SIGNED_OUT_KEY);
    return true;
  } catch {
    return false;
  }
}
