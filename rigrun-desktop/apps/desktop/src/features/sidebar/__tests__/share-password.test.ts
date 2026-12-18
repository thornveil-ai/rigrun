// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-108 — the password the user types has to be the password.
//
// The server bcrypts whatever arrives in `password` and later compares the
// X-Share-Password header against it, so the ONLY thing that decides whether a
// password-protected link is openable is what this function puts on the wire.
// It used to put SHA-256(SHA-256(conversationId) + password) there -- a digest
// nothing else in the product computes and nobody is ever shown -- which is why
// the typed password returned 401 and the digest returned 200. The defect lives
// on this line, so the test has to live here too: the Go handler tests cannot
// see it, because from the server's side both values are just "a password".

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createShareLink } from '../share-utils';

const CONV_ID = 'a3f1c8e2-5b7d-4e9a-8c1f-2d6b4a9e7c30';

const apiFetch = vi.hoisted(() => vi.fn());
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
    apiFetch,
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

/** The hashing that used to happen before transmission. */
async function legacyDigest(password: string, conversationId: string): Promise<string> {
  const encoder = new TextEncoder();
  const salt = await crypto.subtle.digest('SHA-256', encoder.encode(conversationId));
  const pw = encoder.encode(password);
  const combined = new Uint8Array(salt.byteLength + pw.byteLength);
  combined.set(new Uint8Array(salt), 0);
  combined.set(pw, salt.byteLength);
  const out = await crypto.subtle.digest('SHA-256', combined);
  return Array.from(new Uint8Array(out))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

describe('createShareLink password handling (P0-108)', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    apiFetch.mockResolvedValue({ id: 'x', url: 'http://127.0.0.1:8899/share/x' });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends the password exactly as the user typed it', async () => {
    const typed = 'correct horse battery staple';

    await createShareLink(CONV_ID, { expiry: '7d', password: typed, permission: 'view' });

    expect(apiFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse((apiFetch.mock.calls[0][1] as { body: string }).body);
    expect(
      body.password,
      'the server bcrypts what it receives, so anything but the typed string here is a password ' +
        'no human can enter and the link cannot be opened by anyone',
    ).toBe(typed);
  });

  it('does not send the SHA-256 digest it used to send', async () => {
    const typed = 'correct horse battery staple';
    const digest = await legacyDigest(typed, CONV_ID);

    await createShareLink(CONV_ID, { expiry: '7d', password: typed, permission: 'view' });

    const body = JSON.parse((apiFetch.mock.calls[0][1] as { body: string }).body);
    expect(body.password).not.toBe(digest);
    expect(body.password).not.toMatch(/^[0-9a-f]{64}$/);
  });

  it('omits the field entirely when no password was set', async () => {
    await createShareLink(CONV_ID, { expiry: '7d', permission: 'view' });

    const body = JSON.parse((apiFetch.mock.calls[0][1] as { body: string }).body);
    expect(body.password).toBeUndefined();
  });
});
