// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-22, at the layer the user actually saw it.
//
// hooks/__tests__/memory-health-contract.test.tsx proves the hook reads the
// server's memory_status and refuses to invent one. That is the data. THIS is
// the rendering — the badge Jesse reported — and the two need separate cover,
// because the original defect was not a bad value. The value was fine. The
// badge was wired to a DIFFERENT value: an 8096 reachability probe, displayed
// as "Memory layer offline".
//
// So the case that matters is the one his machine was in: memory working,
// 8096 refused. That combination used to render the memory warning. If anyone
// re-points the badge at chatEndpointStatus, the first test here goes red.
//
// The second is the inverse, and it is the reason "just probe 8787 instead"
// was not an acceptable repair: the badge has to be able to say memory is
// down. A memory indicator that can only ever show green is as useless as one
// that only shows red, and a reachability probe of any port cannot show it,
// because memory is off on every port at once under RIGRUN_MEMORY_DISABLE.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

type MemoryStatus = 'ok' | 'unavailable' | 'not_configured' | 'unknown';

interface FakeStatus {
  connected: boolean;
  ollamaStatus: string;
  chatEndpointStatus: 'ok' | 'unreachable' | 'unknown';
  memoryStatus: MemoryStatus;
}

const status: FakeStatus = {
  connected: true,
  ollamaStatus: 'ok',
  chatEndpointStatus: 'ok',
  memoryStatus: 'ok',
};

vi.mock('@/hooks/use-backend-status', () => ({
  useBackendStatus: () => ({
    ...status,
    version: '0.2.0',
    cloudStatus: 'not_configured',
    cacheEnabled: true,
    loading: false,
  }),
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
    apiFetch: vi.fn(async () => ({ ok: true, json: async () => ({}) })),
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// sidebarStore self-registers on import, so registerStoreReset must survive
// the mock — stubbing only resetAllStores makes the store fail to load.
// P0-225. store-registry is NOT a store — three free functions and two Maps,
// so it takes the `@/lib/api` conversion rather than the store-seeding one.
// `registerStoreReset`/`registerStoreRef` are `Map.set` and safe real;
// `resetAllStores` destroys SecureStorage and purges three localStorage
// prefixes, so it is the named override — the apiFetch/apiFetchRaw rule.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

const { SidebarFooter } = await import('../sidebar-footer');

/**
 * SidebarFooter fetches the user profile on mount, so rendering it settles a
 * promise. Doing that outside act() makes every case here print a React
 * warning that has nothing to do with what it asserts.
 */
async function renderFooter() {
  await act(async () => {
    render(<SidebarFooter />);
  });
}

// The pill's colours, from sidebar-footer.tsx.
const GREEN = '#10b981';
const YELLOW = '#f59e0b';

/**
 * The colour of the status light — which is the thing the defect was about.
 * "A health light that is red on a healthy system" is a claim about COLOUR,
 * and asserting only the label misses it: an earlier version of this file
 * passed while the pill was wrongly yellow, because the label happened to
 * still be right. Read the light itself.
 */
function statusDotColour(): string {
  const dot = screen.getByTestId('sidebar-status-dot');
  return (dot as HTMLElement).style.backgroundColor;
}

/** rgb() as the DOM normalises it, so hex constants can be compared. */
function asRgb(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

/** Every rendered title/text on the status pill, joined. */
function statusText(): string {
  // The pill exposes its label as a title on both the collapsed and expanded
  // renders, so reading titles catches it either way.
  return Array.from(document.querySelectorAll('[title]'))
    .map((el) => el.getAttribute('title') ?? '')
    .concat(document.body.textContent ?? '')
    .join(' | ');
}

beforeEach(() => {
  status.connected = true;
  status.ollamaStatus = 'ok';
  status.chatEndpointStatus = 'ok';
  status.memoryStatus = 'ok';
});

afterEach(cleanup);

describe('memory badge', () => {
  it('says nothing about memory when memory works and only the 8096 probe is down', async () => {
    // Jesse's exact machine state.
    status.chatEndpointStatus = 'unreachable';
    status.memoryStatus = 'ok';

    await renderFooter();

    // The light itself. This is the assertion that fails if the badge is
    // re-pointed at the port probe — the label alone does not catch it.
    expect(statusDotColour()).toBe(asRgb(GREEN));

    const text = statusText();
    expect(text).not.toMatch(/memory/i);
    expect(text).toContain('All systems connected');
  });

  it('reports memory as unavailable when the server says so', async () => {
    // RIGRUN_MEMORY_DISABLE: 8096 still binds and answers 200, so the old
    // probe would have rendered this state GREEN.
    status.chatEndpointStatus = 'ok';
    status.memoryStatus = 'unavailable';

    await renderFooter();

    expect(statusText()).toMatch(/memory processing unavailable/i);
    expect(statusDotColour()).toBe(asRgb(YELLOW));
  });

  it('shows an unmeasured memory state as unmeasured rather than as healthy', async () => {
    status.memoryStatus = 'unknown';

    await renderFooter();

    expect(screen.getByTestId('sidebar-memory-detail').textContent ?? '').toMatch(
      /not reported by this backend/i,
    );
    // Not knowing is not a fault, so the light does not go amber for it —
    // but the tooltip above must say so rather than let green imply memory.
    expect(statusDotColour()).toBe(asRgb(GREEN));
  });

  it('does not offer to start the local engine for a memory problem', async () => {
    // The tooltip's action button starts Ollama. It was gated on the pill
    // being yellow, and a memory warning turns the pill yellow — so a memory
    // fault offered a button that could not address it.
    status.memoryStatus = 'unavailable';
    status.ollamaStatus = 'ok';

    await renderFooter();

    expect(screen.queryByRole('button', { name: /start ollama/i })).toBeNull();
  });
});
