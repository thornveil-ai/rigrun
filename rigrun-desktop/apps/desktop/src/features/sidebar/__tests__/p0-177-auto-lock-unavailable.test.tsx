// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-177 — the Privacy tab kept offering a control that had been
// disconnected, and accepted values it ignored.
//
// WHAT HAPPENED
// -------------
// 38C (P0-171) stopped arming auto-lock for a machine-credential session, and
// was right to: RigRun signs itself in as `local-owner` with a 47-character
// random password from local-credential.json, so the lock screen asks for
// something the user has never seen and the only other exit landed on the same
// form. src/app/page.tsx therefore pins the delay to AUTO_LOCK_NEVER_MS for
// that session.
//
// Settings → Privacy → Auto-lock was not told. It still rendered the select,
// still wrote the choice to localStorage, and the write still succeeded — so a
// person in a sensitive environment could choose "1 minute", reload, see it
// still selected, and reasonably conclude their workstation locks itself. It
// never would. page.tsx's own comment carried the owed follow-up: "still
// offers the control on a local install, where it now has no effect ... it
// needs to say why the control is unavailable here."
//
// An inert control reads as a capability. These cases assert the three parts
// that make it stop reading as one: it is disabled, it explains WHY, and it is
// still fully live everywhere the timer really arms.
//
// SAFETY: no network of any kind. The credential bridge is a stub.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { SettingsPrivacyTab } from '../settings-privacy-tab';
import {
  AUTO_LOCK_STORAGE_KEY,
  MACHINE_CREDENTIAL_USERNAME,
  resolveAutoLockAvailability,
} from '@/hooks/useInactivity';

/** A desktop shell whose signed-in session belongs to `username`. */
function installCredentialBridge(username: string | null, opts: { throws?: boolean } = {}) {
  (window as unknown as Record<string, unknown>).rigrun = {
    credentials: {
      retrieve: async (key: string) => {
        if (opts.throws) throw new Error('keychain locked');
        return key === 'username' ? username : null;
      },
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  // The tab reads it; :8787 must never be touched from here.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error('network blocked in tests: ' + url);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  localStorage.clear();
});

describe('the auto-lock control reports its own availability (P0-177)', () => {
  it('is disabled when the session signs in with the machine credential', async () => {
    installCredentialBridge(MACHINE_CREDENTIAL_USERNAME);
    render(<SettingsPrivacyTab />);

    const select = await screen.findByTestId('auto-lock-select');
    // It used to be enabled and to accept a value nothing would read.
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(true));
  }, 30_000);

  it('says WHY, naming the credential and the lock screen it would produce', async () => {
    installCredentialBridge(MACHINE_CREDENTIAL_USERNAME);
    render(<SettingsPrivacyTab />);

    const note = await screen.findByTestId('auto-lock-unavailable');
    const text = (note.textContent ?? '').replace(/\s+/g, ' ');
    // "Unavailable" alone is the same dead end: the reader cannot tell a bug
    // from a refusal, nor whether anything they do would change it.
    expect(text).toMatch(/would do nothing/i);
    expect(text).toMatch(/47-character random password/i);
    expect(text).toMatch(/password you chose/i);
    // And the select points at it, so a screen reader gets the reason too.
    const select = await screen.findByTestId('auto-lock-select');
    expect(select.getAttribute('aria-describedby')).toBe('auto-lock-unavailable');
  }, 30_000);

  it('stays live for a password-backed session on the same machine', async () => {
    // An operator sign-in on a local install. The timer DOES arm here, so the
    // control must not claim otherwise — the mirror image of the defect.
    installCredentialBridge('jesse@example.com');
    render(<SettingsPrivacyTab />);

    const select = await screen.findByTestId('auto-lock-select');
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(false));
    expect(screen.queryByTestId('auto-lock-unavailable')).toBeNull();
  }, 30_000);

  it('stays live in a browser build, which has no bridge to ask', async () => {
    render(<SettingsPrivacyTab />);
    const select = await screen.findByTestId('auto-lock-select');
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(false));
    expect(screen.queryByTestId('auto-lock-unavailable')).toBeNull();
  }, 30_000);

  it('does not draw the not-armed note under the unavailable one', async () => {
    // With nothing stored, `status` is 'unset' and the panel normally explains
    // that no timeout is in force. Stacking that under "this does nothing" is
    // two answers to one question.
    installCredentialBridge(MACHINE_CREDENTIAL_USERNAME);
    render(<SettingsPrivacyTab />);

    await screen.findByTestId('auto-lock-unavailable');
    expect(screen.queryByTestId('auto-lock-not-armed')).toBeNull();
  }, 30_000);

  it('leaves a previously stored choice alone rather than rewriting it', async () => {
    // The control is unavailable, not reset. An operator sign-in later in the
    // same profile should find their setting where they left it.
    localStorage.setItem(AUTO_LOCK_STORAGE_KEY, '15');
    installCredentialBridge(MACHINE_CREDENTIAL_USERNAME);
    render(<SettingsPrivacyTab />);

    await screen.findByTestId('auto-lock-unavailable');
    expect(localStorage.getItem(AUTO_LOCK_STORAGE_KEY)).toBe('15');
  }, 30_000);
});

describe('resolveAutoLockAvailability fails towards the working answer (P0-177)', () => {
  it('answers machine-credential only for the machine account', async () => {
    expect(
      await resolveAutoLockAvailability({ retrieve: async () => MACHINE_CREDENTIAL_USERNAME }),
    ).toBe('machine-credential');
    expect(await resolveAutoLockAvailability({ retrieve: async () => '  local-owner  ' })).toBe(
      'machine-credential',
    );
  });

  it('answers available when it cannot find out', async () => {
    // Every one of these leaves `sessionIsLocalOwner` false in page.tsx, so the
    // timer really does arm. Announcing "unavailable" here would be the same
    // defect pointed the other way.
    expect(await resolveAutoLockAvailability(undefined)).toBe('available');
    expect(await resolveAutoLockAvailability({})).toBe('available');
    expect(await resolveAutoLockAvailability({ retrieve: async () => null })).toBe('available');
    expect(
      await resolveAutoLockAvailability({
        retrieve: async () => { throw new Error('keychain locked'); },
      }),
    ).toBe('available');
  });
});
