// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-980 / P0-981 / P0-982 — A CLIENT READING FIELDS THAT DO NOT EXIST
// ---------------------------------------------------------------------------
//
// Three defects, one shape: a TypeScript interface naming a field the Go
// handler does not emit, or reading a field whose Go tag made it lie. Neither
// side can see it. The client casts the response (`apiFetch<T>` is an
// assertion, not a parse), so an absent field is `undefined` rather than an
// error; the server has no idea what its callers read.
//
//   P0-980  settings-account-tab read `last_used` and `i === 0`. The server
//           emits `last_active` and `is_current`, and GetUserSessions returns
//           INSERTION ORDER, so index 0 is the OLDEST session. Every control on
//           the panel pointed at the wrong row.
//   P0-981  POST /v1/auth/logout had zero callers in the desktop; sign-out was
//           local-only, so the refresh token and the session record survived it.
//   P0-982  `,omitempty` on a non-pointer time.Time never omits, so a key that
//           never expires shipped "0001-01-01T00:00:00Z" and rendered EXPIRED.
//
// Each case below fails on the pre-fix source. See the falsification section of
// the lane report for the verbatim revert of each one.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';

const apiFetch = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    getBackendUrl: () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/api/v1',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const signOut = vi.fn(async () => ({ serverAcknowledged: true }));
const logout = vi.fn();
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ session: { userId: 'jesse', role: 'user' }, logout, signOut }),
}));

vi.mock('@/components/auth/APIKeyManager', () => ({
  APIKeyManager: () => null,
}));

import { SettingsAccountTab } from '../settings-account-tab';

/**
 * authapi.SessionResponse, field for field, in the order the store returns
 * them: INSERTION order, oldest first. `sess_now` is the session this client
 * is using, and it is LAST — which is the whole point. Under `i === 0` the
 * panel called `sess_ancient` "This device".
 */
const SESSIONS = [
  {
    id: 'sess_ancient',
    device_id: 'dev_a',
    device_name: '',
    user_agent: 'Old laptop',
    ip_address: '10.0.0.9',
    created_at: '2026-01-02T09:00:00Z',
    last_active: '2026-01-02T10:30:00Z',
    expires_at: '2026-01-03T09:00:00Z',
    is_current: false,
  },
  {
    id: 'sess_phone',
    device_id: 'dev_b',
    device_name: '',
    user_agent: 'Phone',
    ip_address: '10.0.0.12',
    created_at: '2026-05-02T09:00:00Z',
    last_active: '2026-05-02T11:00:00Z',
    expires_at: '2026-05-03T09:00:00Z',
    is_current: false,
  },
  {
    id: 'sess_now',
    device_id: 'dev_c',
    device_name: '',
    user_agent: 'This browser',
    ip_address: '127.0.0.1',
    created_at: '2026-09-18T09:00:00Z',
    last_active: '2026-09-18T10:00:00Z',
    expires_at: '2026-09-19T09:00:00Z',
    is_current: true,
  },
];

function sessionsOnly() {
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/auth/sessions' && !init) return SESSIONS;
    return {};
  });
}

/** The row element for a device, found by its user-agent cell. */
function rowFor(device: string): HTMLElement {
  const cell = screen.getByText(device);
  const row = cell.parentElement;
  if (!row) throw new Error(`no row for ${device}`);
  return row;
}

beforeEach(() => {
  apiFetch.mockReset();
  signOut.mockClear();
  logout.mockReset();
  localStorage.clear();
});

afterEach(() => cleanup());

describe('P0-980: "This device" is the session the SERVER says is current', () => {
  it('marks the current session by is_current, not by array position', async () => {
    sessionsOnly();
    render(<SettingsAccountTab />);
    await screen.findByText('This browser');

    // The current session offers no Revoke, and is the only one that does not.
    expect(within(rowFor('This browser')).getByText('Current')).toBeTruthy();
    expect(within(rowFor('This browser')).queryByRole('button', { name: /Revoke/i })).toBeNull();

    // The OLDEST session — index 0, what the old code called "This device" —
    // is revocable like any other other-device session.
    expect(within(rowFor('Old laptop')).queryByText('Current')).toBeNull();
    expect(screen.getByLabelText('Revoke session for Old laptop')).toBeTruthy();
  });

  it('renders Last Active from last_active instead of the word Unknown', async () => {
    sessionsOnly();
    render(<SettingsAccountTab />);
    await screen.findByText('This browser');

    // `last_used` is not a field this endpoint emits, so every row read
    // `undefined` and printed "Unknown" — on all three rows, always.
    const rendered = new Date('2026-09-18T10:00:00Z').toLocaleString();
    expect(within(rowFor('This browser')).getByText(rendered)).toBeTruthy();
    expect(screen.queryByText('Unknown')).toBeNull();
  });
});

describe('P0-980: Revoke terminates the session in the row it is on', () => {
  it('sends the id of the row that was clicked', async () => {
    sessionsOnly();
    render(<SettingsAccountTab />);
    await screen.findByText('Phone');

    fireEvent.click(screen.getByLabelText('Revoke session for Phone'));

    await waitFor(() => {
      const deletes = apiFetch.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
      );
      expect(deletes.map(([p]) => String(p))).toEqual(['/auth/sessions/sess_phone']);
    });
  });
});

describe('P0-980/P0-981: "Sign out everywhere" signs out everywhere', () => {
  it('revokes exactly the other sessions, then ends this one on the server', async () => {
    sessionsOnly();
    render(<SettingsAccountTab />);
    await screen.findByText('Phone');

    const button = screen.getByTestId('sign-out-all-button');
    fireEvent.click(button); // arm
    fireEvent.click(button); // commit

    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));

    const deleted = apiFetch.mock.calls
      .filter(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')
      .map(([p]) => String(p).split('/').pop())
      .sort();

    // The two other devices, and NOT the current one. Under `i === 0` this was
    // exactly inverted: sess_now was included (the server refuses it with 403
    // urn:rigrun:error:session:self_terminate, so the whole control reported
    // failure) and sess_ancient was skipped and stayed live.
    expect(deleted).toEqual(['sess_ancient', 'sess_phone']);
    expect(deleted).not.toContain('sess_now');

    // No local-only sign-out. `logout` is the 401 force path; a user-initiated
    // sign-out has a live credential and must spend it.
    expect(logout).not.toHaveBeenCalled();
  });

  it('says so when the server did not confirm that this session ended', async () => {
    sessionsOnly();
    signOut.mockResolvedValueOnce({
      serverAcknowledged: false,
      error: 'backend unreachable',
    } as never);

    render(<SettingsAccountTab />);
    await screen.findByText('Phone');

    const button = screen.getByTestId('sign-out-all-button');
    fireEvent.click(button);
    fireEvent.click(button);

    const alert = await screen.findByTestId('session-error');
    expect(alert.textContent).toContain('backend unreachable');
  });
});

describe('P0-980: an unanswerable question is not answered', () => {
  it('reports a failed session fetch instead of showing a fabricated local row', async () => {
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/auth/sessions' && !init) throw new Error('backend refused');
      return {};
    });

    render(<SettingsAccountTab />);

    const err = await screen.findByTestId('sessions-load-error');
    expect(err.textContent).toContain('backend refused');

    // The old initial state was a hand-written row reading
    // "This device / Local / Now / Current", deliberately KEPT on error — a
    // confident, fabricated "nothing else is signed in".
    expect(screen.queryByText('This device')).toBeNull();
    expect(screen.queryByText('Now')).toBeNull();
  });

  it('refuses to sign out everywhere when the list was never read', async () => {
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/auth/sessions' && !init) throw new Error('backend refused');
      return {};
    });

    render(<SettingsAccountTab />);
    await screen.findByTestId('sessions-load-error');

    const button = screen.getByTestId('sign-out-all-button');
    fireEvent.click(button);
    fireEvent.click(button);

    await screen.findByTestId('session-error');
    expect(signOut).not.toHaveBeenCalled();
    const deletes = apiFetch.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
    );
    expect(deletes).toHaveLength(0);
  });
});
