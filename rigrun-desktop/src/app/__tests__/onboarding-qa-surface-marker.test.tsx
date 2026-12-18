// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-194, the grouped half.
//
// apps/desktop/e2e/qa-capture.spec.ts decides whether a screenshot shows the
// setup wizard or the app, and every capture in the QA matrix is filed under
// that answer. It used to decide by matching the RENDERED TEXT
// `U.S. GOVERNMENT INFORMATION SYSTEM|I ACKNOWLEDGE`, with a fallback on a
// button reading `acknowledge|get started|continue`.
//
// P0-73 put the AC-8 banner behind a build flag, so on the default build
// neither phrase exists — the primary branch was dead. And the fallback reads
// English button copy in a product that ships en/es/ar/ja/ko, so the Arabic
// wizard classified as 'neither', which is the value that makes a capture get
// filed as "the app did not render": a harness fault reported as a product
// fault.
//
// The classifier now keys on `[data-testid="onboarding-wizard"]`. That marker
// is a contract between a React component and a Playwright spec, and nothing
// in either suite would notice it being renamed away — Playwright would simply
// report 'neither' forever, which looks like a product regression. So it is
// pinned here, in the unit suite, in BOTH flag states: removing the attribute
// from src/app/onboarding.tsx fails these two cases.
//
// SAFETY: renders screen one only; `fetch` throws so a regression that starts
// probing :8787 (which may be a live backend on this workstation) fails here
// rather than reaching it.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';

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

/** The exact selector apps/desktop/e2e/qa-capture.spec.ts queries. */
const WIZARD_MARKER = '[data-testid="onboarding-wizard"]';

describe('the QA surface classifier has something build-independent to key on', () => {
  it('marks the wizard on the general-release build, which carries no banner text', async () => {
    vi.resetModules();
    const { Onboarding, HAS_DOD_CONSENT_BANNER } = await import('../onboarding');

    // The precondition that killed the old heuristic, stated rather than assumed.
    expect(HAS_DOD_CONSENT_BANNER).toBe(false);

    const { container } = render(<Onboarding onComplete={() => {}} />);
    expect(container.textContent).not.toMatch(/U\.S\. GOVERNMENT INFORMATION SYSTEM/i);
    expect(container.querySelector(WIZARD_MARKER)).not.toBeNull();
  });

  it('marks the wizard on a build that does declare a consent banner', async () => {
    vi.stubEnv('NEXT_PUBLIC_RIGRUN_CONSENT_BANNER', 'dod');
    vi.resetModules();
    const { Onboarding, HAS_DOD_CONSENT_BANNER } = await import('../onboarding');

    expect(HAS_DOD_CONSENT_BANNER).toBe(true);

    const { container } = render(<Onboarding onComplete={() => {}} />);
    expect(container.querySelector(WIZARD_MARKER)).not.toBeNull();
  });
});

describe('the classifier no longer reads copy', () => {
  it('the spec queries the marker and matches no banner phrase', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const spec = readFileSync(
      join(process.cwd(), 'apps/desktop/e2e/qa-capture.spec.ts'),
      'utf8',
    );
    // Scope to the function body: the phrases survive in its header comment,
    // which is where the explanation belongs.
    const start = spec.indexOf('async function renderedSurface');
    expect(start).toBeGreaterThan(-1);
    const body = spec.slice(start, spec.indexOf('\n}', start));

    expect(body).toContain('data-testid="onboarding-wizard"');
    expect(body).toContain('data-testid="message-textarea"');
    expect(body).not.toMatch(/GOVERNMENT INFORMATION SYSTEM|I ACKNOWLEDGE|get started/i);
  });
});
