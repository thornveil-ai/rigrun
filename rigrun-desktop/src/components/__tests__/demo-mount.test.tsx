// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-9 — the claim, asserted by rendering instead of by a bundler.
//
// `reachability-surfaces.spec.ts` used to prove "demo-mount is not a stub
// again" by reading `window.webpackChunk_N_E` and looking for module keys
// matching /demo-(badge|welcome-modal)/. That is a webpack implementation
// detail with no compatibility promise attached: under Turbopack the global
// does not exist, the read returns nothing, and the assertion fails with the
// message "demo-badge is not in the module graph — demo-mount is a stub
// again". Which would be false. A tool that lies when its instrument breaks is
// worse than one that has no instrument, and this is the P4-2 shape — a
// server answering 200 about a file it did not have.
//
// So the claim is made here instead, where it can be made honestly.
//
// WHAT THE CLAIM ACTUALLY IS
// --------------------------
// src/components/demo-mount.tsx was once three functions returning null, with
// a comment claiming the demo build "regenerates this file". No generator
// existed; .github/workflows/deploy-demo.yml just runs `next build` with
// NEXT_PUBLIC_DEMO_MODE=true. So the published demo shipped with no badge and
// no welcome modal. The property worth protecting is not "these modules are in
// webpack's registry" — that is a proxy. It is: WITH DEMO MODE ON, THE MOUNTS
// RENDER THE DEMO CHROME; WITH IT OFF, THEY RENDER NOTHING.
//
// Both halves are checked below by rendering, which every React version
// promises and no bundler can reinterpret. A stubbed mount fails the first
// half, and demo chrome leaking into the desktop build fails the second — the
// two failures the e2e test was trying to distinguish and could not.
//
// The graph half is not lost. reachability.spec.ts already enforces it, from
// the one place where reading the dev module registry is the declared subject
// rather than a smuggled implementation detail: demo-badge.tsx and
// demo-welcome-modal.tsx live under its SUBJECT_DIR, so if a bundler ever
// eliminated them the crawl would report them unreachable and fail. That spec
// now names them explicitly so the failure cannot be silenced by adding them
// to EXPECTED_UNREACHABLE.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

// The mount reads DEMO_MODE, a compile-time constant inlined from
// NEXT_PUBLIC_DEMO_MODE. Under vitest there is no inlining step, so the module
// is mocked — the same value the demo build compiles in.
const demoMode = vi.hoisted(() => ({ value: false }));
vi.mock('@/lib/demo-mode', () => ({
  get DEMO_MODE() {
    return demoMode.value;
  },
}));

// demo-webllm talks to WebGPU, which jsdom does not have. The mounts' contract
// is what they RENDER; whether a model loads is demo-webllm's business and is
// not what P4-9 is about.
vi.mock('@/lib/demo-webllm', () => ({
  onWebLLMProgress: () => () => {},
  getWebLLMStatus: () => 'idle',
  isWebGPUSupported: () => false,
  initWebLLM: async () => {},
}));

import { DemoBadgeMount, DemoWelcomeModalMount, DemoInitMount } from '../demo-mount';

describe('demo mounts (P4-9)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    demoMode.value = false;
  });

  it('renders the demo chrome when the build sets DEMO_MODE', () => {
    demoMode.value = true;

    render(<DemoBadgeMount />);
    expect(
      screen.getByText(/SCRIPTED DEMO|LIVE AI DEMO|AI MODEL/),
      'the demo badge did not render under DEMO_MODE — demo-mount is a stub again',
    ).toBeTruthy();

    render(<DemoWelcomeModalMount />);
    // The modal waits 300ms so the app paints first.
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(
      screen.getByRole('dialog', { name: /welcome to rigrun/i }),
      'the demo welcome modal did not render under DEMO_MODE — demo-mount is a stub again',
    ).toBeTruthy();
  });

  it('renders nothing at all in a normal build', () => {
    demoMode.value = false;

    const badge = render(<DemoBadgeMount />);
    const modal = render(<DemoWelcomeModalMount />);
    const init = render(<DemoInitMount />);
    act(() => {
      vi.advanceTimersByTime(400);
    });

    // The point of repairing demo-mount was to make the published demo work
    // WITHOUT leaking demo chrome into the desktop app.
    for (const r of [badge, modal, init]) {
      expect(r.container.innerHTML, 'demo chrome leaked into a normal build').toBe('');
    }
    expect(screen.queryByText(/SCRIPTED DEMO|LIVE AI DEMO/)).toBeNull();
  });
});
