// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-162 -- the app locks itself and the right password does nothing.
//
// Measured in the packaged app by 37.5C: the correct password from
// local-credential.json was typed, Unlock was clicked, the field cleared, and
// nothing else happened. The main log said
//
//   auth:verify-password error: This operation was aborted
//
// -- the 15s AUTH_REQUEST_TIMEOUT_MS expiring against a backend whose cold bind
// has been measured at 47s and 175s (P0-161).
//
// Three separate defects live in that one sentence, and each has a case below.
//
//   (1) "NOTHING HAPPENED" IS LITERALLY TRUE FOR FOURTEEN SECONDS. The banner
//       did eventually render -- `isUnlocking` was the lie. It was cleared by a
//       blind `setTimeout(..., 1000)`, so one second after the click the screen
//       returned to its resting state while the request was still in flight.
//       A user watching a stationary screen for fourteen seconds concludes,
//       correctly, that the click did nothing.
//
//   (2) "COULD NOT CHECK" WAS COUNTED AS "WRONG PASSWORD". A timeout changed
//       the error string, the string diff counted it as a failed attempt, and
//       five of those signed the user out -- for the backend being slow.
//
//   (3) THE SAME REJECTION TWICE COUNTED ONCE. Measured before this change: 8
//       consecutive wrong passwords produced 0 backoffs and 0 forced sign-outs,
//       because every one produces the identical string and a diff sees
//       nothing. The AUTH-H02 limiter was inert against the only thing it
//       exists to stop.
//
// Every case here asserts the fix in BOTH directions, and the file carries a
// positive control: without it, a LockScreen whose unlock never succeeded would
// satisfy every refusal assertion in the file.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';

import { LockScreen } from '../LockScreen';
import type { UnlockOutcome } from '@/hooks/useAuth';

afterEach(cleanup);

/** A judged rejection: the backend looked at the password and said no. */
const WRONG: UnlockOutcome = {
  ok: false,
  judged: true,
  reason: 'incorrect-password',
  message: 'That password does not match the saved sign-in for this profile.',
};

/** Not judged: the backend never answered, so nothing was established. */
const TIMED_OUT: UnlockOutcome = {
  ok: false,
  judged: false,
  reason: 'timeout',
  message:
    'The backend did not answer within 60 seconds, so your password was never checked.',
};

function renderLock(
  onUnlock: (password: string) => void | Promise<UnlockOutcome>,
  onSignOut = vi.fn(),
) {
  render(
    <LockScreen
      userName="jesse"
      userEmail=""
      lockedSince={new Date()}
      biometricAvailable={false}
      biometricType="none"
      error={null}
      onUnlock={onUnlock}
      onBiometricUnlock={() => {}}
      onSignOut={onSignOut}
    />,
  );
  return { onSignOut };
}

/**
 * The submit button by ROLE, not by name: once the backoff arms, its label
 * changes from "Unlock" to "Locked (Ns)", and a name-based query would silently
 * start failing to find the very control the case is about.
 */
function unlockButton(): HTMLButtonElement {
  const el = document.querySelector('button[type="submit"]');
  if (!el) throw new Error('lock screen has no submit button');
  return el as HTMLButtonElement;
}

function type(password: string) {
  fireEvent.change(screen.getByLabelText('Password to unlock'), {
    target: { value: password },
  });
}

function submit(password: string) {
  type(password);
  fireEvent.click(unlockButton());
}

/** Resolves when the attempt has actually finished, however it finished. */
async function attemptSettled() {
  await waitFor(() => expect(unlockButton().textContent).not.toMatch(/Unlocking/));
}

// ---------------------------------------------------------------------------
// (1) The attempt is visible for as long as it takes.
// ---------------------------------------------------------------------------

describe('P0-162 (1): an unlock in flight does not look like an idle screen', () => {
  it('keeps saying Unlocking... until the attempt actually resolves', async () => {
    let settle: (o: UnlockOutcome) => void = () => {};
    const onUnlock = vi.fn(
      () => new Promise<UnlockOutcome>((res) => { settle = res; }),
    );
    renderLock(onUnlock);

    submit('the-real-47-character-credential');

    await waitFor(() => expect(unlockButton()).toBeDisabled());
    expect(unlockButton().textContent).toMatch(/Unlocking/);

    // The old implementation cleared this on a 1000ms timer, regardless of the
    // request. Well past that, the request is still open and the screen must
    // still say so.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(unlockButton().textContent).toMatch(/Unlocking/);

    await act(async () => {
      settle(WRONG);
      await Promise.resolve();
    });

    await attemptSettled();
  });

  it('renders the sentence the observing layer produced, in a live region', async () => {
    renderLock(async () => TIMED_OUT);
    submit('anything');

    const banner = await screen.findByTestId('lock-screen-message');
    expect(banner).toHaveTextContent(TIMED_OUT.message!);
    // A failure a screen-reader user is never told about is the same defect.
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner.dataset.judged).toBe('false');
    expect(banner.dataset.reason).toBe('timeout');
  });
});

// ---------------------------------------------------------------------------
// (2) "Could not check" is never counted, and never signs anyone out.
// ---------------------------------------------------------------------------

describe('P0-162 (2): an unanswered attempt is not a failed attempt', () => {
  it('does not sign the user out after repeated timeouts', async () => {
    const onSignOut = vi.fn();
    renderLock(async () => TIMED_OUT, onSignOut);

    for (let i = 0; i < 8; i++) {
      submit(`attempt-${i}`);
      await attemptSettled();
      await screen.findByTestId('lock-screen-message');
    }

    // Eight unanswered requests. Nothing was ever judged, so nothing counted.
    expect(onSignOut).not.toHaveBeenCalled();
    expect(screen.queryByText(/attempts? remaining/i)).toBeNull();
    expect(screen.queryByText(/Too many failed attempts/i)).toBeNull();
  });

  it('says the password was not checked, rather than that it was wrong', async () => {
    renderLock(async () => TIMED_OUT);
    submit('correct-horse-battery-staple');

    const banner = await screen.findByTestId('lock-screen-message');
    expect(banner.textContent).toMatch(/never checked/i);
    // The two sentences the old code produced here, both untrue.
    expect(banner.textContent).not.toMatch(/Incorrect password/i);
    expect(banner.textContent).not.toMatch(/This operation was aborted/i);
  });
});

// ---------------------------------------------------------------------------
// (3) A judged rejection counts every single time.
// ---------------------------------------------------------------------------

describe('P0-162 (3): the rate limiter counts rejections, not string changes', () => {
  it('backs off and then signs out on repeated identical wrong passwords', async () => {
    const onSignOut = vi.fn();
    renderLock(async () => WRONG, onSignOut);

    // Three IDENTICAL rejections. Before this change the counter moved once and
    // then never again -- measured at 8 wrong passwords for 0 backoffs and 0
    // sign-outs -- because the diff it watched never changed after the first.
    for (let i = 0; i < 3; i++) {
      submit('wrong');
      await attemptSettled();
    }

    // The third identical rejection arms the backoff.
    await screen.findByText(/Too many failed attempts/i);
    expect(screen.getByText(/attempts? remaining before forced sign-out/i)).toBeTruthy();
    expect(unlockButton()).toBeDisabled();
    expect(onSignOut).not.toHaveBeenCalled();
  });

  it('signs out at the fifth identical rejection', async () => {
    const onSignOut = vi.fn();
    // No backoff in the way: this case is about the COUNT reaching the
    // threshold, and the lockout countdown is asserted separately above.
    let attempts = 0;
    renderLock(async () => {
      attempts += 1;
      return WRONG;
    }, onSignOut);

    // The backoff arms from the third rejection on, and it is REAL: the form
    // refuses to submit while it is counting down. So the attempts are spaced
    // by waiting it out rather than by bypassing it -- 1s then 2s -- which also
    // proves the lockout actually blocks a submit rather than merely relabelling
    // the button.
    for (let i = 0; i < 5; i++) {
      await waitFor(
        () => {
          type('wrong');
          expect(unlockButton()).not.toBeDisabled();
        },
        { timeout: 10_000, interval: 100 },
      );
      fireEvent.click(unlockButton());
      await attemptSettled();
    }

    expect(attempts).toBe(5);
    await waitFor(() => expect(onSignOut).toHaveBeenCalled());
  });
});

// ---------------------------------------------------------------------------
// POSITIVE CONTROL. Required: every case above asserts a refusal, and a
// LockScreen that could never unlock would pass all of them.
// ---------------------------------------------------------------------------

describe('P0-162: positive control', () => {
  it('a correct password unlocks, shows no error and counts no attempt', async () => {
    const onSignOut = vi.fn();
    const onUnlock = vi.fn(async (): Promise<UnlockOutcome> => ({ ok: true, judged: true }));
    renderLock(onUnlock, onSignOut);

    submit('the-real-47-character-credential');

    await attemptSettled();
    expect(onUnlock).toHaveBeenCalledWith('the-real-47-character-credential');
    expect(screen.queryByTestId('lock-screen-message')).toBeNull();
    expect(onSignOut).not.toHaveBeenCalled();
  });
});
