// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-1640 — skipping the gate is not passing it.
//
// `isDevBrowser` sets `skipAuth`, which suppresses the sign-in FORM and obtains
// no session. Every branch that would have explained the state is guarded by
// `!skipAuth`, so the final `state === 'authenticated'` return renders for a
// renderer whose auth state is `unauthenticated`: a complete, unmarked RigRun —
// greeting, chips, composer, a model picker reading 'Auto' — while 48 console
// errors record that every API call 401ed. Nothing on screen said so, and this
// is the surface every `next dev` harness in this repository measures.
//
// THE PAIR OF FAILURES THESE HAVE TO CATCH, and they are opposite:
//
//   1. the mark disappears  -> the vacuous surface is back
//   2. the mark appears when nothing was bypassed -> a false alarm on a real
//      deployment (`auth_enabled: false`) or on a packaged app, which would
//      train people to ignore it. That is the `"Ready"` mistake (P0-1650)
//      pointed the other way.
//
// SAFETY: nothing here reaches the network. The component under test reads
// localStorage and renders; no fetch is made.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DevAuthBypassBanner, isDevBrowserBypass } from '../dev-auth-bypass-banner';

const TESTID = 'dev-auth-bypass-banner';
const TOKEN_KEY = 'rigrun_backend_bearer_token';

/** The dev-browser bypass: development build, browser, no Electron preload. */
function asDevBrowser(): void {
  vi.stubEnv('NODE_ENV', 'development');
  delete (window as unknown as Record<string, unknown>).rigrun;
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  delete (window as unknown as Record<string, unknown>).rigrun;
  window.localStorage.clear();
});

describe('the dev-browser bypass says it is a bypass', () => {
  it('marks the surface when the gate was skipped and no session exists', async () => {
    asDevBrowser();
    render(<DevAuthBypassBanner authState="unauthenticated" />);
    const banner = await screen.findByTestId(TESTID);
    expect(
      banner.textContent,
      'the dev-browser surface renders a complete RigRun with no session and ' +
        'says nothing about it — the vacuous-pass generator P0-1640 filed',
    ).toMatch(/SKIPPED/);
    // It must name the state it is describing rather than asserting one.
    expect(banner.textContent).toContain('unauthenticated');
  });

  it('says a credential is ABSENT when nothing is seeded (the raw `next dev` case)', async () => {
    asDevBrowser();
    render(<DevAuthBypassBanner authState="unauthenticated" />);
    await waitFor(() => {
      expect(screen.getByTestId(TESTID).textContent).toMatch(/401/);
    });
  });

  it('says a credential is SEEDED when the e2e helper put one there', async () => {
    asDevBrowser();
    window.localStorage.setItem(TOKEN_KEY, 'test-token');
    render(<DevAuthBypassBanner authState="unauthenticated" />);
    await waitFor(() => {
      const text = screen.getByTestId(TESTID).textContent ?? '';
      // The two cases behave completely differently and both arrive here. A
      // banner that told a token-seeded spec "every call is being refused"
      // would be its own small vacuous claim.
      expect(text).toMatch(/seeded into localStorage/);
      expect(text).not.toMatch(/401/);
    });
  });

  it('intercepts no click and shifts no layout', async () => {
    asDevBrowser();
    render(<DevAuthBypassBanner authState="unauthenticated" />);
    const banner = await screen.findByTestId(TESTID);
    // Asserted because every DOM-querying harness in this repo runs through
    // this surface; a banner that ate the first click at the top of the page
    // would turn one honest mark into a suite-wide outage.
    expect(banner.style.pointerEvents).toBe('none');
    expect(banner.style.position).toBe('fixed');
    expect(banner.querySelectorAll('button, a, input, [role="button"]')).toHaveLength(0);
  });
});

describe('it does NOT fire where nothing was bypassed', () => {
  it('is absent once a session actually exists', () => {
    asDevBrowser();
    render(<DevAuthBypassBanner authState="authenticated" />);
    expect(screen.queryByTestId(TESTID)).toBeNull();
  });

  it('is absent in the packaged app, where the Electron bridge is present', () => {
    vi.stubEnv('NODE_ENV', 'development');
    (window as unknown as Record<string, unknown>).rigrun = {};
    render(<DevAuthBypassBanner authState="unauthenticated" />);
    expect(
      screen.queryByTestId(TESTID),
      'a dev-only diagnostic is rendering in a build that has the IPC bridge',
    ).toBeNull();
  });

  it('is absent in a production build', () => {
    vi.stubEnv('NODE_ENV', 'production');
    delete (window as unknown as Record<string, unknown>).rigrun;
    render(<DevAuthBypassBanner authState="unauthenticated" />);
    expect(screen.queryByTestId(TESTID)).toBeNull();
  });

  it('the predicate itself is false outside a development browser', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(isDevBrowserBypass()).toBe(false);
    vi.stubEnv('NODE_ENV', 'development');
    expect(isDevBrowserBypass()).toBe(true);
    (window as unknown as Record<string, unknown>).rigrun = {};
    expect(isDevBrowserBypass()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ONE PREDICATE, TWO READERS
//
// The behavioural tests above prove the banner. They say nothing about whether
// page.tsx still SHOWS it, or whether somebody re-inlines the predicate beside
// the call and the two drift apart — which is this repository's dominant defect
// (two model-pull implementations, two vision tables, two error envelopes) in
// its smallest possible form. Both are structural facts about one file, so they
// are checked structurally.
// ---------------------------------------------------------------------------
describe('page.tsx uses the one predicate and renders the mark', () => {
  const PAGE = join(process.cwd(), 'src', 'app', 'page.tsx');
  const src = readFileSync(PAGE, 'utf8');

  it('read the file (a vacuous scan is worse than a failure)', () => {
    expect(src.length, `${PAGE} is empty or unreadable`).toBeGreaterThan(10_000);
    expect(src).toContain('const skipAuth =');
  });

  it('derives isDevBrowser from isDevBrowserBypass() rather than restating it', () => {
    expect(src).toMatch(/const isDevBrowser\s*=\s*isDevBrowserBypass\(\)/);
    expect(
      src.match(/!\('rigrun' in window\)/g) ?? [],
      'the dev-browser predicate has been re-inlined in page.tsx, so the branch ' +
        'that bypasses the gate and the banner that admits it can now disagree',
    ).toEqual([]);
  });

  it('renders the banner in the branch the bypass falls through to', () => {
    expect(
      src,
      'nothing marks the dev-browser surface any more; it is an unmarked RigRun again',
    ).toMatch(/<DevAuthBypassBanner\s+authState=\{state\}\s*\/>/);
    // Immediately above the shell, i.e. on the surface skipAuth produces —
    // not tucked into a branch the bypass never reaches.
    const banner = src.indexOf('<DevAuthBypassBanner');
    const shell = src.indexOf('<AuthenticatedShell />');
    expect(banner).toBeGreaterThan(-1);
    expect(shell).toBeGreaterThan(banner);
  });
});
