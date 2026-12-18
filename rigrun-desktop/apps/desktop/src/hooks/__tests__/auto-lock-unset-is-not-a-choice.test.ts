// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-162, third defect: a five-minute auto-lock nobody opted into.
//
// `readAutoLockSetting()` returns `{ status: 'unset', value: '5' }` when nothing
// is stored, and src/app/page.tsx armed the timer from `.value` -- so the app
// locked itself after five minutes on the strength of a default the user was
// never asked about.
//
// That is not a mild default on THIS product. The desktop signs itself in as
// the machine owner using a credential the server generates on first run
// (auth:login-local); the password is a 47-character random string in
// local-credential.json, and a user who has never opened that file has never
// seen it. So the lock demanded a password the user did not have -- and 37.5C
// measured that even the correct one did not get back in.
//
// THE DECISION: an un-chosen setting arms nothing. Every explicit choice is
// unchanged and takes effect exactly as before, so AC-11 is available to anyone
// who wants it; it is simply no longer applied on the strength of a default.
//
// `unreadable` is deliberately on the other side of the line, and the case
// below pins that too: there the user DID choose something and this code merely
// cannot read it back, so failing towards locking is the safe direction.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach } from 'vitest';
import {
  AUTO_LOCK_NEVER_MS,
  AUTO_LOCK_STORAGE_KEY,
  armedAutoLockDelayMs,
  autoLockDelayMs,
  readAutoLockSetting,
} from '../useInactivity';

beforeEach(() => {
  localStorage.clear();
});

describe('P0-162: an auto-lock nobody chose is not armed', () => {
  it('arms nothing when nothing was ever stored', () => {
    const setting = readAutoLockSetting();
    expect(setting.status).toBe('unset');

    expect(armedAutoLockDelayMs(setting)).toBe(AUTO_LOCK_NEVER_MS);

    // And the value it would have armed is still exactly five minutes -- the
    // defect was never the number, it was applying it without being asked.
    expect(autoLockDelayMs(setting.value)).toBe(5 * 60_000);
  });

  it('POSITIVE CONTROL: every explicit choice still arms exactly what it says', () => {
    for (const [stored, expected] of [
      ['1', 60_000],
      ['5', 5 * 60_000],
      ['15', 15 * 60_000],
      ['30', 30 * 60_000],
      ['never', AUTO_LOCK_NEVER_MS],
    ] as const) {
      localStorage.setItem(AUTO_LOCK_STORAGE_KEY, stored);
      const setting = readAutoLockSetting();
      expect(setting.status).toBe('stored');
      expect(armedAutoLockDelayMs(setting)).toBe(expected);
    }
  });

  it('still arms the default when a choice EXISTS but cannot be read', () => {
    localStorage.setItem(AUTO_LOCK_STORAGE_KEY, 'forty-two');
    const setting = readAutoLockSetting();
    expect(setting.status).toBe('unreadable');

    // Not AUTO_LOCK_NEVER_MS: the user asked for a lock, and the safe direction
    // when the request cannot be read is to honour the default rather than to
    // silently switch a security control off.
    expect(armedAutoLockDelayMs(setting)).toBe(5 * 60_000);
  });
});
