// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-73 — the OTHER direction.
//
// The sibling file proves the general release carries no U.S. Government
// consent banner. That on its own would be satisfied by deleting the banner,
// which is the wrong fix: an AC-8 system-use notification is a real
// requirement for a real deployment, and a build made for one has to be able
// to show it. What must not happen is a program-wide banner shown to everyone
// who downloads a local AI app under AGPL.
//
// So this file asserts the conditional actually has a live true branch:
// declare NEXT_PUBLIC_RIGRUN_CONSENT_BANNER=dod, re-import the module so the
// build-time constant is recomputed, and the banner and its acknowledgement
// are on screen. Without this, "conditional" would rest on a branch nothing
// ever takes -- the built-but-never-joined shape this whole wave is about.
//
// SAFETY: this file renders screen one only and issues no request of any kind;
// `fetch` is stubbed to throw regardless, so a regression that starts probing
// a port (:8787 may be a live backend on this workstation) fails here rather
// than reaching it.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      throw new Error('network blocked in tests: ' + String(input));
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  localStorage.clear();
});

describe('a build that declares a consent banner still shows one (P0-73)', () => {
  it('renders the AC-8 notice, and says why it is there', async () => {
    vi.stubEnv('NEXT_PUBLIC_RIGRUN_CONSENT_BANNER', 'dod');
    vi.resetModules();
    const { Onboarding, HAS_DOD_CONSENT_BANNER } = await import('../onboarding');

    expect(HAS_DOD_CONSENT_BANNER).toBe(true);
    render(<Onboarding onComplete={() => {}} />);

    // The heading specifically: the body paragraph repeats the phrase, and
    // getByText refuses an ambiguous match.
    expect(
      screen.getByRole('heading', { name: /U\.S\. Government Information System/i }),
    ).not.toBeNull();
    expect(screen.getByText(/civil and criminal penalties/i)).not.toBeNull();
    expect(screen.getByRole('button', { name: /I acknowledge/i })).not.toBeNull();

    // And it explains itself, so a person who meets it on a machine they own
    // knows which build they have rather than simply believing the claim.
    expect(screen.getByText(/built for a deployment that requires one/i)).not.toBeNull();
  });

  it('shows no banner for a value this build does not recognise', async () => {
    // The failure direction has to be "make no claim", never "make the
    // strongest claim". A flag nobody understood is not consent.
    vi.stubEnv('NEXT_PUBLIC_RIGRUN_CONSENT_BANNER', 'yes');
    vi.resetModules();
    const { Onboarding, HAS_DOD_CONSENT_BANNER } = await import('../onboarding');

    expect(HAS_DOD_CONSENT_BANNER).toBe(false);
    render(<Onboarding onComplete={() => {}} />);
    expect(screen.queryByText(/U\.S\. Government information system/i)).toBeNull();
    expect(screen.getByRole('button', { name: /Get started/i })).not.toBeNull();
  });
});
