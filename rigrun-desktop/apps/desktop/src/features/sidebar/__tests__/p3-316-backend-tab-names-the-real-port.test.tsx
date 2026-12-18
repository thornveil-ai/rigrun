// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-316(3) — the Backend tab asserted a port the app was not using.
//
// WHAT WAS MEASURED
// -----------------
// The Backend settings tab said `localhost:8787` in prose while the packaged
// app was serving on a different port.
//
// WHY IT WAS WRONG, NOT MERELY STALE
// ----------------------------------
// The port is not a constant and has not been one since P5-24.
// electron/main/backend-port.ts moves the backend to 8800-8809 when 8787 is
// taken, on the stated rule that "moving to another port is fine; moving to
// another port without the user being able to find out is not", and
// electron/main/index.ts then rewrites the `backend_url` preference to the port
// the server actually got. So the app already knew. The one screen whose job is
// to tell you where your backend is was the screen that did not ask — it had
// the address typed into it three times: the Local radio's description, the URL
// placeholder, and the default written when you pick Local.
//
// This is the same hardcoded assumption P0-189 removed from the Go server,
// surviving in copy. Copy is where it does the most damage, because a user
// reading "localhost:8787" on the settings screen has no reason to doubt it and
// every reason to go and debug the wrong port.
//
// FALSIFICATION: put the literal `'http://localhost:8787'` back into
// `defaultUrlForMode`, the radio hint or the placeholder, and the matching
// assertion below fails on the 8787 it finds.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

/** What the preference store answers this test. Keyed by preference name. */
let prefs: Record<string, string | null> = {};

vi.mock('@/lib/preference-store', () => ({
  readPreference: vi.fn(async (key: string) => prefs[key] ?? null),
  writePreference: vi.fn(async () => {}),
  deletePreference: vi.fn(async () => {}),
  isElectronAvailable: () => true,
  SecretStorageUnavailableError: class extends Error {},
  SECRET_STORAGE_REFUSAL_REMEDY: 'remedy',
}));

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
    refreshBackendUrlCache: vi.fn(async () => {}),
    DEFAULT_BACKEND_URL: 'http://localhost:8787',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetch: vi.fn(async () => {
      throw new Error('P0-218: apiFetch reached the network in a test that never stubbed it');
    }),
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { SettingsBackendTab } from '../settings-backend-tab';

const wire: string[] = [];

beforeEach(() => {
  prefs = {};
  wire.length = 0;
  // SAFETY: a live backend may be listening on :8787. Record and refuse.
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL): never => {
      wire.push(String(input instanceof Request ? input.url : input));
      throw new Error('NETWORK BLOCKED IN TEST');
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** The Local-mode radio's description line. */
async function localModeHint(): Promise<string> {
  const label = await screen.findByText('Local');
  const hint = label.parentElement?.querySelector('span:last-of-type');
  return hint?.textContent ?? '';
}

describe('P3-316: the Backend tab names the port the backend actually got', () => {
  it('reads the moved port out of backend_url instead of asserting 8787', async () => {
    // What electron/main/index.ts writes when startBackend() had to move.
    prefs = { backend_mode: 'local', backend_url: 'http://localhost:8802' };

    render(<SettingsBackendTab />);

    await waitFor(async () => {
      expect(await localModeHint()).toContain('localhost:8802');
    });

    const hint = await localModeHint();
    // FALSIFICATION: restore the literal and this finds 8787.
    expect(hint).not.toContain('8787');

    // The URL field's placeholder is the same claim in a second place.
    const input = screen.getByPlaceholderText(/localhost:8802/);
    expect(input).toBeInTheDocument();

    expect(wire).toEqual([]);
  });

  it('falls back to the default only while nothing has been resolved', async () => {
    // A fresh profile: no preference written yet, so the default port is the
    // honest answer and naming it is not the defect.
    prefs = {};
    render(<SettingsBackendTab />);
    await waitFor(async () => {
      expect(await localModeHint()).toContain('localhost:8787');
    });
  });

  it('does NOT describe Local mode with a remote server’s address', async () => {
    // `backend_url` is shared by all three modes. In remote mode it holds
    // somebody else's server, and using it to describe Local would be a worse
    // lie than the literal it replaced.
    prefs = { backend_mode: 'remote', backend_url: 'https://rigrun.example.com:4443' };

    render(<SettingsBackendTab />);
    await waitFor(async () => {
      expect(await localModeHint()).toContain('localhost');
    });
    const hint = await localModeHint();
    expect(hint).not.toContain('rigrun.example.com');
  });

  it('the Backend tab describes this build', async () => {
    prefs = {};
    render(<SettingsBackendTab />);
    await waitFor(async () => {
      expect(await localModeHint()).toContain('localhost:8787');
    });

    expect(screen.queryByText(/All three components ship/)).toBeNull();
    expect(screen.queryByText(/RIGRUN_UPDATER_DISABLED/)).toBeNull();
    expect(screen.queryByText(/never\s+runs out/)).toBeNull();
    expect(screen.queryByText('Agent Runtime')).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Conversation Memory' })).toBeInTheDocument();
  });
});

