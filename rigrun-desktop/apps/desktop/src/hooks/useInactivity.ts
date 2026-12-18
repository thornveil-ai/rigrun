// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useState, useEffect, useCallback, useRef } from 'react';

interface UseInactivityReturn {
  /** Reset the inactivity timer manually. */
  resetTimer: () => void;
  /** Whether the user is currently considered idle. */
  isIdle: boolean;
}

const TRACKED_EVENTS: (keyof DocumentEventMap)[] = [
  'mousemove',
  'mousedown',
  'keydown',
  'keyup',
  'scroll',
  'touchstart',
  'touchmove',
  'wheel',
  'pointerdown',
  'pointermove',
];

/**
 * React hook for session inactivity monitoring.
 *
 * Tracks mouse, keyboard, scroll, and touch events. Calls `onInactive`
 * when no user activity is detected for `timeoutMs` milliseconds.
 *
 * @param timeoutMs - Inactivity timeout in milliseconds
 * @param onInactive - Callback invoked when the user becomes inactive
 */
export function useInactivity(
  timeoutMs: number,
  onInactive: () => void,
): UseInactivityReturn {
  const [isIdle, setIsIdle] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onInactiveRef = useRef(onInactive);

  // Keep callback ref current without re-subscribing events
  useEffect(() => {
    onInactiveRef.current = onInactive;
  }, [onInactive]);

  const resetTimer = useCallback(() => {
    setIsIdle(false);

    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }

    timerRef.current = setTimeout(() => {
      setIsIdle(true);
      onInactiveRef.current();
    }, timeoutMs);
  }, [timeoutMs]);

  // BUG FIX: Throttle the activity handler to fire at most once per 500ms.
  // Previously, every single mousemove/pointermove pixel triggered resetTimer(),
  // which calls setIsIdle(false) + clearTimeout + setTimeout. On fast mouse
  // movement this caused hundreds of state updates per second and excessive
  // timer churn. Throttling to 500ms is still responsive enough to detect
  // activity while dramatically reducing overhead.
  const throttleRef = useRef(false);

  useEffect(() => {
    // Start the timer on mount
    resetTimer();

    const handleActivity = () => {
      if (throttleRef.current) return;
      throttleRef.current = true;
      resetTimer();
      setTimeout(() => {
        throttleRef.current = false;
      }, 500);
    };

    for (const event of TRACKED_EVENTS) {
      document.addEventListener(event, handleActivity, { passive: true });
    }

    return () => {
      for (const event of TRACKED_EVENTS) {
        document.removeEventListener(event, handleActivity);
      }
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      throttleRef.current = false;
    };
  }, [resetTimer]);

  return { resetTimer, isIdle };
}

// ---------------------------------------------------------------------------
// The auto-lock SETTING — reader, writer and delay, in one module.
// ---------------------------------------------------------------------------
//
// FINISH.md P0-97. Every auto-lock choice DISABLED auto-lock.
//
// The Privacy tab's writer was `localStorage.setItem(key, JSON.stringify(v))`,
// which stores `"5"` WITH the quotes. src/app/page.tsx read the same key raw
// and did `raw === 'never'` and `parseInt(raw, 10)`. `parseInt('"5"', 10)` is
// NaN, and `'"never"' === 'never'` is false, so BOTH branches fell through to a
// 2147483647 ms delay -- 24.8 days, i.e. off. The only configuration in which
// auto-lock worked was the one where the user never opened the control: with no
// stored value the reader defaulted to 5 minutes. Selecting the value already
// shown on screen turned the feature off.
//
// The defect is not the encoding, it is that the encoding was written down in
// two places by two files that never see each other. So the contract lives
// here, next to the timer it configures, and the tab and the page both call it.
// There is no second place left to disagree with.
//
// Storage form is the bare option string ('5', 'never'). Values written by the
// old JSON writer are still accepted and rewritten in the canonical form, so an
// existing profile heals on the next read instead of silently staying off.

export type AutoLockTimeout = '1' | '5' | '15' | '30' | 'never';

export const AUTO_LOCK_STORAGE_KEY = 'rigrun:privacy:autoLock';

export const AUTO_LOCK_DEFAULT: AutoLockTimeout = '5';

/** Long enough that the timer never fires; the app's "no auto-lock" delay. */
export const AUTO_LOCK_NEVER_MS = 2147483647;

/** The choices, and what each one means in minutes. `null` is "do not lock". */
export const AUTO_LOCK_OPTIONS: { value: AutoLockTimeout; minutes: number | null }[] = [
  { value: '1', minutes: 1 },
  { value: '5', minutes: 5 },
  { value: '15', minutes: 15 },
  { value: '30', minutes: 30 },
  { value: 'never', minutes: null },
];

function isAutoLockTimeout(v: unknown): v is AutoLockTimeout {
  return AUTO_LOCK_OPTIONS.some((o) => o.value === v);
}

/**
 * What is stored, and whether it could be read.
 *
 * `unreadable` is a distinct state on purpose. This is the privacy panel: a
 * control that cannot determine its own state has to say so rather than show
 * the default and let the user believe they are looking at their setting. The
 * `value` on that branch is what the timer will actually enforce -- the
 * default, not "off", because failing towards locking is the safe direction --
 * and the panel is expected to render `raw` so the user can see what is there.
 */
export type AutoLockSetting =
  | { status: 'stored'; value: AutoLockTimeout }
  | { status: 'unset'; value: AutoLockTimeout }
  | { status: 'unreadable'; value: AutoLockTimeout; raw: string };

export function readAutoLockSetting(): AutoLockSetting {
  if (typeof window === 'undefined') {
    return { status: 'unset', value: AUTO_LOCK_DEFAULT };
  }
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(AUTO_LOCK_STORAGE_KEY);
  } catch {
    return { status: 'unreadable', value: AUTO_LOCK_DEFAULT, raw: '<storage unavailable>' };
  }
  if (raw === null) return { status: 'unset', value: AUTO_LOCK_DEFAULT };
  if (isAutoLockTimeout(raw)) return { status: 'stored', value: raw };

  // Written by the pre-P0-97 JSON writer: '"5"', '"never"'. Accept it, then
  // rewrite it plainly so the profile stops carrying the broken encoding.
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isAutoLockTimeout(parsed)) {
      writeAutoLockSetting(parsed);
      return { status: 'stored', value: parsed };
    }
  } catch {
    // Not JSON either.
  }
  return { status: 'unreadable', value: AUTO_LOCK_DEFAULT, raw };
}

/** Persist a choice in the one form `readAutoLockSetting` accepts. */
export function writeAutoLockSetting(value: AutoLockTimeout): void {
  if (typeof window === 'undefined') return;
  if (!isAutoLockTimeout(value)) return;
  try {
    window.localStorage.setItem(AUTO_LOCK_STORAGE_KEY, value);
  } catch {
    // Storage full or unavailable. The next read reports `unreadable`/`unset`
    // and the panel says so; it does not report a setting that is not there.
  }
}

/** The inactivity delay a choice means, in milliseconds. */
export function autoLockDelayMs(value: AutoLockTimeout): number {
  const minutes = AUTO_LOCK_OPTIONS.find((o) => o.value === value)?.minutes ?? null;
  return minutes === null ? AUTO_LOCK_NEVER_MS : minutes * 60_000;
}

/**
 * The delay to ARM for a setting, which is not the same question as what a
 * chosen value means.
 *
 * FINISH.md P0-162 -- the product decision, written down where it is enforced.
 *
 * `status: 'unset'` is the app's own record that NOBODY CHOSE. Arming five
 * minutes off the back of it made an un-chosen default into an enforced one,
 * and on this product that is not a mild default:
 *
 *   - the app signs itself in as the machine owner using a credential the
 *     server generates (electron/main/ipc/auth.ts, auth:login-local). The
 *     password is a 47-character random string in local-credential.json,
 *     and a user who has never opened that file has never seen it;
 *   - so the lock screen demands a password the user does not know, five
 *     minutes into a local-first desktop app they never asked to lock;
 *   - and it was measured, in the packaged app, that even the CORRECT password
 *     did not get back in.
 *
 * A lock whose key the user has never been shown is not a session lock, it is
 * a lockout. AC-11 is preserved exactly for anyone who asks for it -- every
 * explicit choice arms exactly what it says, unchanged -- but it is no longer
 * applied on the strength of a default nobody was asked about.
 *
 * `unreadable` DOES arm. There the user did choose something; this code just
 * cannot read it back, and failing towards locking is the safe direction when
 * a choice is known to exist. That asymmetry is the whole point of the status
 * field, and collapsing it back to `.value` is what this function exists to
 * prevent.
 *
 * NOTE for the reader comparing this with P0-97's test: `autoLockDelayMs` above
 * is unchanged and still answers "what does '5' mean". This answers the other
 * question, and only `src/app/page.tsx` -- the one caller that arms the timer
 * -- asks it.
 */
export function armedAutoLockDelayMs(setting: AutoLockSetting): number {
  if (setting.status === 'unset') return AUTO_LOCK_NEVER_MS;
  return autoLockDelayMs(setting.value);
}

// ---------------------------------------------------------------------------
// Whether auto-lock can be armed for THIS session at all — FINISH.md P0-177.
// ---------------------------------------------------------------------------
//
// 38C stopped arming auto-lock for a machine-credential session, and the
// reasoning is in `armedAutoLockDelayMs` above and at src/app/page.tsx's
// `useInactivity` call: the app signs ITSELF in as `local-owner` with a
// 47-character random password out of local-credential.json, so the lock
// screen has no input any human could satisfy. That fix was right and it is
// not changed here.
//
// What it left behind is P0-177. Settings -> Privacy still drew the timeout
// select, still accepted a choice, and still wrote it to localStorage — where
// nothing would ever read it, because the timer for this session is pinned to
// AUTO_LOCK_NEVER_MS regardless. An inert control reads as a capability. A
// person in a sensitive environment could set "1 minute", see the value stick
// across a reload, and believe their workstation locks itself.
//
// So the panel needs the same fact the page has, and the fact needs one
// definition. `src/app/page.tsx` knows it as `sessionIsLocalOwner`, React
// state set when the silent sign-in succeeds — private to that component and
// unreachable from a settings tab three trees away. The durable form of the
// same fact is the username the main process stored for the session that is
// currently signed in (electron/main/ipc/auth.ts `storeEncrypted('username',
// email)`, written on EVERY successful login including the silent one). That
// is what this reads.
//
// FAILURE RESOLVES TO 'available', deliberately, and it is the direction that
// matches the page. No bridge (a browser build), a refused read, or a stored
// name that is not the machine account all leave `sessionIsLocalOwner` false
// there and therefore leave the timer armed. A panel that announced
// "unavailable" in those cases would be the same defect pointed the other way:
// telling someone a working control is dead.

/**
 * The account the server provisions and the app signs itself in as.
 * go-server/internal/server/localowner/localowner.go `const Username`.
 */
export const MACHINE_CREDENTIAL_USERNAME = 'local-owner';

/**
 * 'available'          — a choice here arms the timer.
 * 'machine-credential' — this session was established with the machine
 *                        credential, so nothing arms and the control must say
 *                        so.
 */
export type AutoLockAvailability = 'available' | 'machine-credential';

/** The slice of the preload credential bridge this needs, so a test can supply one. */
export interface AutoLockCredentialReader {
  retrieve?: (key: string) => Promise<string | null>;
}

/** Ask who is signed in, and answer whether auto-lock can apply to them. */
export async function resolveAutoLockAvailability(
  credentials: AutoLockCredentialReader | undefined,
): Promise<AutoLockAvailability> {
  if (!credentials || typeof credentials.retrieve !== 'function') return 'available';
  let username: string | null;
  try {
    username = await credentials.retrieve('username');
  } catch {
    return 'available';
  }
  if (typeof username !== 'string') return 'available';
  return username.trim() === MACHINE_CREDENTIAL_USERNAME ? 'machine-credential' : 'available';
}
