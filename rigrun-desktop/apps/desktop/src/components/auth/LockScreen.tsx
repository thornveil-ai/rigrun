// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useState, useCallback, useEffect, useRef, type FormEvent } from 'react';
import type { UnlockOutcome } from '@/hooks/useAuth';

// ---------------------------------------------------------------------------
// AUTH-H02: Rate limiting constants
// ---------------------------------------------------------------------------

/** Number of failed attempts before exponential backoff kicks in. */
const BACKOFF_THRESHOLD = 3;
/** Number of failed attempts that forces a sign-out. */
const FORCE_SIGNOUT_THRESHOLD = 5;
/** Maximum backoff delay in seconds. */
const MAX_BACKOFF_SECONDS = 60;

interface LockScreenProps {
  userName: string;
  userEmail: string;
  lockedSince: Date;
  biometricAvailable: boolean;
  biometricType: 'fingerprint' | 'face' | 'iris' | 'none';
  error: string | null;
  /**
   * FINISH.md P0-162. Returns what the attempt ESTABLISHED.
   *
   * It used to return void, and the screen inferred everything from the `error`
   * prop changing. Both things it inferred were wrong:
   *
   *   - `isUnlocking` was cleared by a blind 1000ms timer, so one second after
   *     a click the screen went back to looking exactly as it had before it,
   *     while the request was still in flight. With the 15s budget this file
   *     was shipped against, that is fourteen seconds in which pressing Unlock
   *     with the correct password produces no visible effect whatsoever. That
   *     -- not a missing error banner -- is the "nothing happened" a user
   *     reports.
   *   - a failed attempt was counted by diffing the error STRING, so a slow
   *     backend counted as a wrong password, and two identical wrong passwords
   *     counted as one.
   *
   * A void return could not have fixed either. The outcome is now awaited.
   */
  onUnlock: (password: string) => void | Promise<UnlockOutcome>;
  onBiometricUnlock: () => void;
  onSignOut: () => void;
}

function formatLockedDuration(since: Date): string {
  const diff = Date.now() - since.getTime();
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    return `${hours}h ${minutes % 60}m`;
  }
  if (minutes > 0) {
    return `${minutes}m`;
  }
  return 'just now';
}

const biometricLabels: Record<string, string> = {
  fingerprint: 'Fingerprint',
  face: 'Face ID',
  iris: 'Iris',
  none: 'Biometric',
};

export function LockScreen({
  userName,
  userEmail,
  lockedSince,
  biometricAvailable,
  biometricType,
  error,
  onUnlock,
  onBiometricUnlock,
  onSignOut,
}: LockScreenProps) {
  const [password, setPassword] = useState('');
  const [isUnlocking, setIsUnlocking] = useState(false);
  const [durationText, setDurationText] = useState(
    formatLockedDuration(lockedSince),
  );
  /**
   * P0-162: the last thing the unlock path actually reported, and the only
   * source of the banner below. Held here rather than read off the `error`
   * prop so the screen shows the message that belongs to THIS attempt.
   */
  const [outcome, setOutcome] = useState<UnlockOutcome | null>(null);
  /** Guards setState after unmount now that the await is real. */
  const mountedRef = useRef(true);

  // AUTH-H02: Rate limiting state
  const [failedAttempts, setFailedAttempts] = useState(0);
  const [lockoutUntil, setLockoutUntil] = useState<number>(0);
  const [lockoutRemaining, setLockoutRemaining] = useState(0);

  // Hover states
  const [unlockBtnHover, setUnlockBtnHover] = useState(false);
  const [biometricBtnHover, setBiometricBtnHover] = useState(false);
  const [signOutHover, setSignOutHover] = useState(false);

  // Update locked duration display every minute
  useEffect(() => {
    const interval = setInterval(() => {
      setDurationText(formatLockedDuration(lockedSince));
    }, 60000);
    return () => clearInterval(interval);
  }, [lockedSince]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /**
   * AUTH-H02, rebuilt on the outcome. FINISH.md P0-162.
   *
   * The old version was an effect that watched the `error` PROP and counted a
   * failed attempt whenever the string changed. Measured, with 8 consecutive
   * wrong passwords: 0 backoffs and 0 forced sign-outs, because every wrong
   * password produces the identical sentence and a string that does not change
   * looks like nothing happening. The limiter was inert against precisely the
   * thing it was written for.
   *
   * The other half was worse in the other direction: a backend that timed out
   * DID change the string, so "I could not check" counted as "you got it
   * wrong", and five of those signed the user out of the app.
   *
   * Both disappear when the counter is driven by a judgement instead of by a
   * diff. `judged === false` never counts, however many times it happens.
   */
  const recordJudgedFailure = useCallback(() => {
    setFailedAttempts((prev) => {
      const next = prev + 1;
      if (next >= FORCE_SIGNOUT_THRESHOLD) {
        return next;
      }
      if (next >= BACKOFF_THRESHOLD) {
        const backoffExponent = next - BACKOFF_THRESHOLD;
        const delaySec = Math.min(
          Math.pow(2, backoffExponent),
          MAX_BACKOFF_SECONDS,
        );
        setLockoutUntil(Date.now() + delaySec * 1000);
      }
      return next;
    });
  }, []);

  // The forced sign-out is a side effect, so it runs in an effect rather than
  // inside the setState updater it used to live in -- React may invoke an
  // updater more than once, and signing a user out twice is not idempotent in a
  // UI that unmounts on the first one.
  useEffect(() => {
    if (failedAttempts >= FORCE_SIGNOUT_THRESHOLD) {
      onSignOut();
    }
  }, [failedAttempts, onSignOut]);

  // AUTH-H02: Countdown timer for lockout
  useEffect(() => {
    if (lockoutUntil <= 0) return;

    const tick = () => {
      const remaining = Math.max(0, Math.ceil((lockoutUntil - Date.now()) / 1000));
      setLockoutRemaining(remaining);
      if (remaining <= 0) {
        setLockoutUntil(0);
      }
    };

    tick();
    const interval = setInterval(tick, 500);
    return () => clearInterval(interval);
  }, [lockoutUntil]);

  const isLockedOut = lockoutRemaining > 0;

  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (!password.trim() || isUnlocking || isLockedOut) return;
      setIsUnlocking(true);
      setOutcome(null);

      // P0-162: awaited. The button stays "Unlocking..." for as long as the
      // attempt actually takes, instead of for one second regardless.
      const pending = onUnlock(password);
      // Clear password from local state immediately after passing to handler
      setPassword('');

      let result: UnlockOutcome | null = null;
      try {
        result = (await pending) ?? null;
      } finally {
        if (mountedRef.current) setIsUnlocking(false);
      }

      if (!mountedRef.current || !result) return;
      setOutcome(result);
      // Only a JUDGED rejection is an attempt. See recordJudgedFailure.
      if (!result.ok && result.judged) recordJudgedFailure();
    },
    [password, isUnlocking, isLockedOut, onUnlock, recordJudgedFailure],
  );

  // Generate initials for avatar (guard against empty name segments)
  const initials = (userName || '')
    .split(' ')
    .filter((n) => n.length > 0)
    .map((n) => n[0])
    .join('')
    .toUpperCase()
    .slice(0, 2) || '?';

  const remainingAttempts = FORCE_SIGNOUT_THRESHOLD - failedAttempts;

  /**
   * P0-162: the sentence comes from whichever layer OBSERVED the failure -- the
   * main process for a transport or backend result, the hook for a missing
   * bridge -- and is rendered verbatim. This component does not compose an
   * explanation of its own, because it is the one layer that saw nothing.
   */
  const banner = outcome && !outcome.ok ? (outcome.message ?? error) : error;

  return (
    <div className="flex min-h-screen items-center justify-center px-4" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
      <div className="w-full max-w-sm text-center">
        {/* User avatar */}
        <div
          className="mx-auto mb-4 flex h-20 w-20 items-center justify-center rounded-full text-2xl font-bold"
          style={{ backgroundColor: 'var(--c-bg-secondary)', color: 'var(--c-text-primary)' }}
        >
          {initials}
        </div>

        <h1 className="mb-1 text-xl font-semibold" style={{ color: 'var(--c-text-primary)' }}>{userName}</h1>
        <p className="mb-1 text-sm" style={{ color: 'var(--c-text-secondary)' }}>{userEmail}</p>
        <p className="mb-6 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          Locked {durationText} ago
        </p>

        {banner && (
          <div
            data-testid="lock-screen-message"
            data-judged={outcome && !outcome.ok ? String(outcome.judged) : undefined}
            data-reason={outcome && !outcome.ok ? outcome.reason : undefined}
            role="alert"
            aria-live="assertive"
            className="mb-4 rounded-md px-4 py-3 text-sm"
            style={{
              border: '1px solid rgba(239, 68, 68, 0.3)',
              backgroundColor: 'rgba(239, 68, 68, 0.1)',
              color: 'var(--c-danger)',
            }}
          >
            {banner}
          </div>
        )}

        {/* AUTH-H02: Show remaining attempts warning */}
        {failedAttempts >= BACKOFF_THRESHOLD && remainingAttempts > 0 && (
          <div className="mb-4 rounded-md border border-security-consentAmber/30 bg-security-consentAmber/10 px-4 py-3 text-sm text-security-consentAmberDark">
            {remainingAttempts} attempt{remainingAttempts !== 1 ? 's' : ''} remaining before forced sign-out
          </div>
        )}

        {/* AUTH-H02: Show lockout countdown */}
        {isLockedOut && (
          <div
            className="mb-4 rounded-md px-4 py-3 text-sm"
            style={{
              border: '1px solid rgba(239, 68, 68, 0.3)',
              backgroundColor: 'rgba(239, 68, 68, 0.1)',
              color: 'var(--c-danger)',
            }}
          >
            Too many failed attempts. Try again in {lockoutRemaining}s.
          </div>
        )}

        <form onSubmit={handleSubmit} className="mb-4 space-y-3">
          <label htmlFor="lock-screen-password" className="sr-only">Password</label>
          <input
            id="lock-screen-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter password to unlock"
            className="w-full rounded-md px-4 py-2.5 text-center outline-none"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-secondary)',
              color: 'var(--c-text-primary)',
            }}
            autoFocus
            disabled={isUnlocking || isLockedOut}
            aria-label="Password to unlock"
          />
          <button
            type="submit"
            disabled={!password.trim() || isUnlocking || isLockedOut}
            onMouseEnter={() => setUnlockBtnHover(true)}
            onMouseLeave={() => setUnlockBtnHover(false)}
            className="w-full rounded-md px-4 py-2.5 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              backgroundColor: unlockBtnHover ? 'var(--c-accent-hover)' : 'var(--c-accent)',
              color: 'var(--c-bg-primary)',
            }}
          >
            {isLockedOut
              ? `Locked (${lockoutRemaining}s)`
              : isUnlocking
                ? 'Unlocking...'
                : 'Unlock'}
          </button>
        </form>

        {biometricAvailable && biometricType !== 'none' && (
          <button
            type="button"
            onClick={onBiometricUnlock}
            disabled={isLockedOut}
            onMouseEnter={() => setBiometricBtnHover(true)}
            onMouseLeave={() => setBiometricBtnHover(false)}
            className="mb-4 w-full rounded-md px-4 py-2.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              border: '1px solid var(--c-border)',
              color: 'var(--c-text-primary)',
              backgroundColor: biometricBtnHover ? 'var(--c-bg-secondary)' : undefined,
            }}
          >
            Unlock with {biometricLabels[biometricType]}
          </button>
        )}

        <button
          type="button"
          onClick={onSignOut}
          onMouseEnter={() => setSignOutHover(true)}
          onMouseLeave={() => setSignOutHover(false)}
          className="text-sm transition-colors duration-150"
          style={{
            color: signOutHover ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
            textDecoration: signOutHover ? 'underline' : undefined,
          }}
        >
          Sign out
        </button>
      </div>
    </div>
  );
}
