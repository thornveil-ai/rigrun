// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-812 and P0-805 -- the two Capabilities findings from the
// 2026-09-15 dumb-user audit, in the tab that carries both.
//
// P0-812 -- THREE DEAD SWITCHES SHIP IN THE ON POSITION. Settings then
// Capabilities carries amber PREVIEW banners reading "Saved as a preference,
// but not yet wired to the runtime - it does not change behavior in this
// build." The audit called those banners the most honest thing in the
// repository and it is right; the defect was 25 px underneath them, where
// "AI-powered artifacts" and "Allow file content analysis" rendered as teal,
// ON toggles. A toggle in the on position states a fact, and the banner above
// it states the opposite.
//
// P0-1045 moved both defaults to `false`, which is also the only truthful
// value -- it is what the runtime does. IT SHIPPED WITHOUT A GATE, which is
// exactly the shape wave 62 measured: a remediation whose only record is a
// source comment, that a later edit can undo with nothing going red. This file
// is that gate, and it drives the real tab rather than `readStorage`.
//
// P0-805 -- THE SAME PAGE SAYS IT HAS NO MEMORY AND LISTS THREE MEMORIES.
// `MemoryProfileCard`'s empty state read "No memory saved yet", six lines above
// `MemoryFactsPanel`'s "N facts extracted from your conversations". Both are
// inside one CapSection titled Memory, so one card asserted both halves at one
// scroll position. They are genuinely different things -- the profile is what
// a person WRITES, the facts are what the app EXTRACTED -- so the fix names
// which one is empty rather than hiding either.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';

const apiFetch = vi.fn();
// P0-218: spread the real module and replace only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    getBackendUrl: () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/api/v1',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { SettingsCapabilitiesTab } from '../settings-capabilities-tab';

/**
 * The audited machine, answered honestly: three extracted facts and an empty
 * profile. That combination is P0-805's whole subject, so the fixture has to
 * produce it rather than an empty screen.
 */
function stubBackend() {
  apiFetch.mockImplementation(async (path: unknown) => {
    const url = String(path);
    if (url.startsWith('/memory?')) {
      return {
        records: [
          { id: 'f1', text: 'Prefers concise answers.', source_type: 'memory_fact', created_at: '2026-09-15T00:00:00Z' },
          { id: 'f2', text: 'Works on a Windows desktop.', source_type: 'memory_fact', created_at: '2026-09-15T00:00:00Z' },
          { id: 'f3', text: 'Uses Ollama locally.', source_type: 'memory_fact', created_at: '2026-09-15T00:00:00Z' },
        ],
        total: 3,
        offset: 0,
      };
    }
    // VoiceSettings renders `config.detected.binary_path` unconditionally, so
    // an empty object throws inside the tree and truncates everything BELOW
    // the voice section -- which is where File Analysis and the memory cards
    // live. A fixture that cannot render the component under test is a
    // fixture bug, not a finding, so the shape is complete rather than empty.
    if (url.startsWith('/voice/config')) {
      return {
        enabled: false,
        can_enable: false,
        detected: { binary_path: null, models: [] },
      };
    }
    // Everything else this tab asks for: an empty, well-formed answer.
    return {};
  });
}

beforeEach(() => {
  localStorage.clear();
  apiFetch.mockReset();
  stubBackend();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('P0-812 / PARITY 9.8 -- the tab ships no control it cannot honour', () => {
  /*
    THIS ASSERTION GOT STRONGER, and the reason is worth keeping.

    P0-812 found two inert switches shipping in the ON position and P0-1045
    moved their defaults to `false` -- truthful, because `false` is what the
    runtime did. This file was the gate on that. PARITY 9.8 then asked the
    question one level up: why is the product shipping switches it has to
    apologise for? Six PREVIEW banners covered seven controls.

    They are gone. "AI-powered artifacts" described a feature that does not
    exist; "Allow file content analysis" duplicated not attaching the file;
    the three Memory switches contradicted a working memory_status indicator
    on the same screen; the egress switch and domain allowlist described a
    security boundary that classification actually decides. The one control
    with a real runtime behind it, Response Length, was wired instead --
    max_tokens had been accepted and applied server-side the whole time.

    So the property is no longer "an inert switch is off". It is that there
    is no inert switch. An off switch still occupies the screen and still
    invites a click; the banner admitting so was the tell, and the absence of
    the banner is what this now watches.
  */
  it('carries no Preview banner, because nothing on it needs one', async () => {
    render(<SettingsCapabilitiesTab />);
    // Wait for the tab to finish its first paint, or an empty tree passes.
    await screen.findByRole('switch', { name: 'Toggle web search' });

    expect(
      document.body.textContent,
      'a PREVIEW banner is an admission that a control below it does nothing. ' +
        'Wire the control or remove it; do not ship the apology.',
    ).not.toMatch(/not yet wired/i);
    expect(screen.queryAllByRole('note')).toEqual([]);
  });

  it('no longer offers the two switches the audit photographed teal and ON', async () => {
    render(<SettingsCapabilitiesTab />);
    await screen.findByRole('switch', { name: 'Toggle web search' });

    expect(screen.queryByRole('switch', { name: 'Toggle AI-powered artifacts' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Toggle file analysis' })).toBeNull();
  });

  // The removals must not have taken the WIRED controls with them. Both of
  // these are read by the composer through lib/capability-prefs, so losing
  // one would be a silent regression dressed as a cleanup.
  it('keeps the controls that do something', async () => {
    render(<SettingsCapabilitiesTab />);
    expect(await screen.findByRole('switch', { name: 'Toggle web search' })).toBeTruthy();
    expect(await screen.findByRole('switch', { name: 'Toggle code execution' })).toBeTruthy();
    expect(await screen.findByRole('slider', { name: /max response length/i })).toBeTruthy();
  });
});

describe('P0-805 -- one page does not say it has no memory while listing memories', () => {
  it('names the profile as the empty thing, not memory', async () => {
    render(<SettingsCapabilitiesTab />);

    // The facts really are on screen: the contradiction needs both halves.
    await waitFor(() => {
      expect(screen.queryByText(/3 facts extracted from your conversations/)).not.toBeNull();
    });

    // Verbatim the sentence that stood above them. Scoped to the card's own
    // text rather than to the file, so this fails for one reason: the claim
    // being unqualified again.
    expect(screen.queryByText(/^No memory saved yet\./)).toBeNull();
    expect(screen.queryByText(/No profile saved yet\./)).not.toBeNull();
  });
});
