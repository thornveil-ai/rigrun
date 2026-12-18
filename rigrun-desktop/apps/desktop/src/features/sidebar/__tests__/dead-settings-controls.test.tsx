// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-115 -- the Settings controls that did nothing and did not say so.
//
// Covered here, each driven through the real tab and the real control:
//
//   - The six built-in Connect buttons. connectorsStore has always SET an
//     `error` string for them ("<name> integration is not yet implemented") and
//     the word "error" appeared zero times in settings-connectors-tab.tsx.
//     Nothing else subscribed either, so six buttons swallowed every click.
//
//   - "Sign out everywhere" made no server call. It dispatched LOGOUT and wiped
//     local stores -- what the sidebar footer's ordinary sign-out does -- under
//     the caption "Invalidate all active sessions across devices", behind a
//     two-step confirm that made it feel consequential.
//
//   - Per-row Revoke swallowed failures in a bare `catch {}`, so a revocation
//     the server refused looked exactly like one it accepted.
//
// (The row also said Revoke targeted sessions by ARRAY INDEX. At HEAD it
// targeted `s.id`, the server's own identifier; only the silence was real.)
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const apiFetch = vi.fn();
// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    getBackendUrl: () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const logout = vi.fn();
// P0-981: the tab calls signOut, which ends the session on the SERVER, not
// `logout`, which only clears the renderer. The mock resolves as an
// acknowledged sign-out; the refusing case has its own test in
// account-tab-reads-the-server-s-fields.test.tsx.
const signOut = vi.fn(async () => ({ serverAcknowledged: true }));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ session: { userId: 'jesse', role: 'user' }, logout, signOut }),
}));

vi.mock('@/components/auth/APIKeyManager', () => ({
  APIKeyManager: () => null,
}));

import { SettingsSkillsTab } from '../settings-skills-tab';
import fs from 'node:fs';
import path from 'node:path';
import { SettingsConnectorsTab } from '../settings-connectors-tab';
import { SettingsAccountTab } from '../settings-account-tab';
import { useConnectorsStore } from '@/stores/connectorsStore';

// FINISH.md P0-980. THIS FIXTURE WAS PART OF THE DEFECT.
//
// It was written from the CLIENT's assumed shape, not from the server's
// response: `last_used` is a field GET /api/v1/auth/sessions has never
// emitted (it belongs to ApiKeyInfo), and `is_current` -- which the server
// does emit, and which decides which row says "This device" and which rows
// the Revoke button may target -- was absent entirely. So the suite agreed
// with the component about a response neither of them had read, and the
// three assertions below passed against a tab that labelled the OLDEST
// session "This device" and revoked somebody else's.
//
// These rows are now authapi.SessionResponse, field for field.
const SESSIONS = [
  {
    id: 'sess_here',
    device_id: 'dev_here',
    device_name: '',
    user_agent: 'This device',
    ip_address: 'local',
    created_at: '2026-09-18T09:00:00Z',
    last_active: '2026-09-18T10:00:00Z',
    expires_at: '2026-09-19T09:00:00Z',
    is_current: true,
  },
  {
    id: 'sess_laptop',
    device_id: 'dev_laptop',
    device_name: '',
    user_agent: 'Laptop',
    ip_address: '10.0.0.9',
    created_at: '2026-09-17T09:00:00Z',
    last_active: '2026-09-17T20:00:00Z',
    expires_at: '2026-09-18T09:00:00Z',
    is_current: false,
  },
  {
    id: 'sess_phone',
    device_id: 'dev_phone',
    device_name: '',
    user_agent: 'Phone',
    ip_address: '10.0.0.12',
    created_at: '2026-09-16T09:00:00Z',
    last_active: '2026-09-16T21:00:00Z',
    expires_at: '2026-09-17T09:00:00Z',
    is_current: false,
  },
];

beforeEach(() => {
  apiFetch.mockReset();
  logout.mockReset();
  signOut.mockClear();
  localStorage.clear();
  useConnectorsStore.setState({ error: null });
});

afterEach(() => cleanup());

// SUPERSEDED BY FINISH.md P0-206, AND THE REPLACEMENT IS STRICTLY STRONGER.
//
// P3-115 found six Connect buttons that swallowed every click: connectorsStore
// refused every built-in ("<name> integration is not yet implemented") and the
// tab rendered its `error` nowhere. The fix was to SAY what happened, and the
// assertion here drove `Connect GitHub` and read the alert.
//
// P0-206 removed the six buttons instead. A built-in cannot be connected in v1
// -- there is no OAuth flow, and nothing in the send path consumes connector
// data -- so the launch-correct behaviour is not to offer the start of
// something that cannot finish, and a button that exists only to refuse is the
// facade P3-115 was opened about wearing a different hat. The row now shows a
// non-interactive "Coming later" badge.
//
// Both halves of P3-115's property are still gated, and neither is weaker:
//   - the control that did nothing is GONE, asserted below and in
//     electron/main/__tests__/p0-206-oauth-is-deliberately-unreachable.test.ts;
//   - the error surface P3-115 added is still mounted and still renders a store
//     error in a role="alert", proven below through the path that can still
//     fail -- a connectors fetch the backend refuses. That path was ALWAYS the
//     one a real user hits; the built-in refusal was the one that could be
//     removed.
describe('P3-115 / P0-206: a built-in offers no control, and real errors still speak', () => {
  it('shows "Coming later" instead of a Connect button that refuses', async () => {
    // The backend has none of the built-ins, so the store merges its own list
    // in -- exactly the state a real install is in.
    apiFetch.mockResolvedValue({ connectors: [], total: 0 });

    render(<SettingsConnectorsTab />);

    await waitFor(() => expect(useConnectorsStore.getState().error).toBeNull());

    await screen.findByText('GitHub');
    expect(screen.queryByLabelText('Connect GitHub')).toBeNull();
    // Six built-ins in the list; the marketplace browser is not open.
    expect(screen.getAllByTestId('connector-coming-later')).toHaveLength(6);

    // And the tab says so in words, not only in a badge.
    expect(screen.getByRole('note').textContent).toMatch(/coming later/i);
  });

  it('and the store still refuses a built-in, so a future caller cannot flip one to connected', () => {
    // P3-115's original assertion drove this refusal THROUGH the button. The
    // button is gone, the refusal is not: it is the invariant that a built-in
    // is never marked connected while no integration exists behind it, and it
    // must not become an unreachable guard nobody proves. Asserted at the store
    // instead of at a control that no longer exists.
    useConnectorsStore.getState().reset();
    useConnectorsStore.getState().connectConnector('builtin_github');

    const state = useConnectorsStore.getState();
    expect(state.connectors.find((c) => c.id === 'builtin_github')?.status).toBe('disconnected');
    expect(state.error).toMatch(/not yet implemented/i);
    // And nothing was sent to the server on the strength of it.
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('still renders a store error in a role="alert" when a real path fails', async () => {
    apiFetch.mockRejectedValue(new Error('connectors endpoint refused'));

    render(<SettingsConnectorsTab />);

    const alert = await screen.findByTestId('connectors-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toMatch(/connectors endpoint refused/i);
  });
});

describe('P3-115 / PARITY 7.5: there is one Connectors destination', () => {
  /*
    THE ROW CLOSED BY REMOVING ITS SUBJECT, so this assertion changed shape.

    P3-115 found two destinations for one feature contradicting each other:
    Customize said "Connectors coming soon" while Settings rendered a working
    CRUD panel against a real endpoint, and whichever screen a user reached
    first decided what they believed the product could do. The fix pointed the
    loser at the winner -- a panel whose entire content was the sentence
    "Connectors are managed in Settings, under Connectors".

    That was honest and it was still a dead end. PARITY 7.5 and 7.6 folded the
    Customize overlay into the Settings dialog as a Skills tab, so Skills and
    Connectors are now two entries in one list, and the panel that existed
    only to give directions has nothing to direct anyone to.

    So the property is no longer "the pointer names the right place". It is
    that no pointer exists, because there is nowhere else to point.
  */
  it('has no panel whose content is directions to another panel', async () => {
    apiFetch.mockResolvedValue({ connectors: [], total: 0 });
    render(<SettingsSkillsTab />);
    await screen.findByTestId('settings-skills-tab');

    expect(screen.queryByTestId('customize-connectors-pointer')).toBeNull();
    expect(document.body.textContent).not.toMatch(/managed in Settings/i);
    // And never the claim that started it.
    expect(screen.queryByText(/coming soon/i)).toBeNull();
  });

  // The destination that survived is a real tab in the same dialog, declared
  // next to Skills. Read from the dialog's own tab list so that a rename or a
  // removal is caught here rather than by a user finding nothing.
  it('keeps Connectors and Skills as siblings in one list', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '..', 'settings-dialog.tsx'),
      'utf8',
    );
    expect(source).toMatch(/key: 'connectors' as const/);
    expect(source).toMatch(/key: 'skills' as const/);
  });
});

describe('P3-115: "Sign out everywhere" signs out everywhere', () => {
  function deletedSessionIds(): string[] {
    return apiFetch.mock.calls
      .filter(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')
      .map(([p]) => String(p).split('/').pop() as string);
  }

  it('revokes the other sessions on the server before signing out locally', async () => {
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/auth/sessions' && !init) return SESSIONS;
      return {};
    });

    render(<SettingsAccountTab />);
    await screen.findByText('Laptop');

    const button = screen.getByTestId('sign-out-all-button');
    fireEvent.click(button); // arm
    fireEvent.click(button); // commit

    // P0-981: signOut, because the caller's own session has to end too and
    // only the server can end it.
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
    expect(logout).not.toHaveBeenCalled();
    expect(deletedSessionIds().sort()).toEqual(['sess_laptop', 'sess_phone']);
  });

  it('does NOT sign out when a session could not be revoked, and says which', async () => {
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/auth/sessions' && !init) return SESSIONS;
      if (init?.method === 'DELETE' && path.endsWith('sess_phone')) {
        throw new Error('403 forbidden');
      }
      return {};
    });

    render(<SettingsAccountTab />);
    await screen.findByText('Phone');

    const button = screen.getByTestId('sign-out-all-button');
    fireEvent.click(button);
    fireEvent.click(button);

    const alert = await screen.findByTestId('session-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toContain('Phone');
    expect(alert.textContent).toContain('403 forbidden');

    // Signing out on a lie is the failure mode: the user would believe a
    // session was killed that is still live.
    expect(signOut).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });
});

describe('P3-115: a Revoke the server refused does not look like success', () => {
  it('names the device and the reason instead of failing silently', async () => {
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/auth/sessions' && !init) return SESSIONS;
      if (init?.method === 'DELETE') throw new Error('session already gone');
      return {};
    });

    render(<SettingsAccountTab />);
    const revoke = await screen.findByLabelText('Revoke session for Laptop');

    fireEvent.click(revoke);

    const alert = await screen.findByTestId('session-error');
    expect(alert.textContent).toContain('Laptop');
    expect(alert.textContent).toContain('session already gone');
    // And the row is still there, because the session is still there.
    expect(screen.getByText('Laptop')).toBeInTheDocument();
  });
});
