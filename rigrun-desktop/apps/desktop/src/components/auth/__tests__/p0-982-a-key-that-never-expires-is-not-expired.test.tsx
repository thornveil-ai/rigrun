// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-980 / P0-982 — the API key surface
// ---------------------------------------------------------------------------
//
// Two defects met on this screen.
//
// P0-982. internal/auth/apikeys.go:51 carried
//
//     ExpiresAt time.Time `json:"expires_at,omitempty"`  // zero = never expires
//
// and `,omitempty` does not omit a struct — encoding/json has no empty value
// for one. So a key that never expires shipped
// `"expires_at":"0001-01-01T00:00:00Z"`, getKeyStatus read it as a date in the
// past, and EVERY NON-EXPIRING KEY IN THE PRODUCT WAS BADGED "expired". Its
// sibling LastUsedAt rendered "Jan 1, 1, 12:00 AM" on a key nobody had used.
// The wire shape is now `expires_at: null`.
//
// P0-980. The same endpoint marshalled auth.APIKey — the STORAGE record —
// verbatim, so `key_hash` (SHA-256 of the full credential) and `user_id` were
// in the body of an ordinary GET. Nothing noticed because the interface in this
// component never declared them: TypeScript drops an undeclared field silently.
// The assertion below is therefore about what the SERVER may send, kept here
// because this is the file that made the leak invisible.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';

const apiFetch = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    // P0-228: a mock that spreads the real module must name apiFetchRaw, or an
    // unstubbed call opens a socket from a unit test.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { APIKeyManager } from '../APIKeyManager';

/** authapi.APIKeyView as it goes out today: absence is null, never year one. */
const NEVER_EXPIRES = {
  id: 'key_never',
  name: 'CI runner',
  key_prefix: 'rr_live_',
  scopes: ['chat:read'],
  created_at: '2026-09-01T12:00:00Z',
  last_used_at: null,
  expires_at: null,
  revoked: false,
  revoked_at: null,
};

const REALLY_EXPIRED = {
  id: 'key_old',
  name: 'Old integration',
  key_prefix: 'rr_live_',
  scopes: ['chat:read'],
  created_at: '2025-01-01T12:00:00Z',
  last_used_at: '2025-02-01T12:00:00Z',
  expires_at: '2025-03-01T12:00:00Z',
  revoked: false,
  revoked_at: null,
};

function rowFor(name: string): HTMLElement {
  const cell = screen.getByText(name);
  const row = cell.closest('tr');
  if (!row) throw new Error(`no row for ${name}`);
  return row as HTMLElement;
}

beforeEach(() => {
  apiFetch.mockReset();
});
afterEach(() => cleanup());

describe('P0-982: a key with no expiry is active, not expired', () => {
  it('reads null as "never" and a real past date as expired', async () => {
    apiFetch.mockResolvedValue([NEVER_EXPIRES, REALLY_EXPIRED]);

    render(<APIKeyManager embedded />);
    await waitFor(() => expect(screen.getByText('CI runner')).toBeTruthy());

    expect(within(rowFor('CI runner')).getByText('active')).toBeTruthy();
    expect(within(rowFor('CI runner')).queryByText('expired')).toBeNull();

    // The control case: a key that really has expired still says so, so this
    // guard cannot be satisfied by never reporting expiry at all.
    expect(within(rowFor('Old integration')).getByText('expired')).toBeTruthy();
  });

  it('renders an unused key as Never rather than a year-1 date', async () => {
    apiFetch.mockResolvedValue([NEVER_EXPIRES]);

    render(<APIKeyManager embedded />);
    await waitFor(() => expect(screen.getByText('CI runner')).toBeTruthy());

    const row = rowFor('CI runner');
    expect(within(row).getByText('Never')).toBeTruthy();
    // The YEAR is the tell, and it is the only timezone-stable part of it:
    // "0001-01-01T00:00:00Z" renders as "Jan 1, 1, ..." or "Dec 31, 1, ..."
    // depending on the runner's UTC offset, but the year is always 1.
    expect(row.textContent).not.toMatch(/,\s1,/);
    expect(row.textContent).not.toContain('0001');
  });

  // The DEFECT, as an executable statement -- the same role
  // TestTheTagNeverOmitted plays on the Go side. This is the body the server
  // sent before P0-982, fed to today's component. It is still misread, and that
  // is the point: the component was never wrong about anything, so the fix had
  // to be on the wire. If a later change makes this case render "active", the
  // client has grown a heuristic for year-1 timestamps and the server-side
  // contract has stopped being the thing that is load-bearing.
  it('shows why the fix had to be server-side: the old wire shape still reads as expired', async () => {
    apiFetch.mockResolvedValue([
      { ...NEVER_EXPIRES, expires_at: '0001-01-01T00:00:00Z', last_used_at: '0001-01-01T00:00:00Z' },
    ]);

    render(<APIKeyManager embedded />);
    await waitFor(() => expect(screen.getByText('CI runner')).toBeTruthy());

    const row = rowFor('CI runner');
    expect(within(row).getByText('expired')).toBeTruthy();
    // ...and Last Used reads as a year-1 date, which is the "Jan 1, 1, 12:00 AM"
    // a user saw on a key they had never used.
    expect(row.textContent).toMatch(/,\s1,/);
  });
});
