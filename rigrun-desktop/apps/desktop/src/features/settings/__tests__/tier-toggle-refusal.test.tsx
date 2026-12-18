// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-167 -- air-gapped mode plus Local switched off left NO usable
// tier at all.
//
// Reachable BECAUSE P3-78 was fixed: Local used to be greyed out under
// air-gapped mode, so the state was unreachable by accident rather than
// prevented by design. 32F deliberately did not force Local back on, because a
// control that silently changes a setting it does not name is the P0-105
// failure mode it had just removed. The decision taken here is to REFUSE, with
// the reason said out loud -- see the comment on TierTogglesCard's handleToggle.
//
// Driven through the real panel: the real switch is clicked and the assertion
// is on the PUT body that leaves the component, so "refused" means the config
// did not move, not merely that a message appeared.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';

const apiFetch = vi.fn();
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
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    getBackendUrl: () => 'http://localhost:8787',
    getApiBaseLive: () => 'http://localhost:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { RoutingSettings } from '../routing-settings';

const ALL_TIERS = ['Cache', 'Local', 'Auto', 'Cloud', 'Haiku', 'Sonnet', 'Opus', 'GPT-4o'];

function configWith(enabled: string[], paranoid: boolean) {
  return {
    slider_position: 0.5,
    enabled_tiers: enabled,
    daily_budget_cents: 0,
    daily_spent_cents: 0,
    session_budget_cents: 0,
    session_spent_cents: 0,
    budget_enforced: true,
    paranoid_mode: paranoid,
  };
}

/** Every PUT the panel sent to /routing/config. */
function putBodies(): Record<string, unknown>[] {
  return apiFetch.mock.calls
    .filter(
      ([p, init]) =>
        p === '/routing/config' && (init as RequestInit | undefined)?.method === 'PUT',
    )
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
}

function mountWith(enabled: string[], paranoid: boolean) {
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/routing/config' && (!init || init.method === 'GET')) {
      return configWith(enabled, paranoid);
    }
    if (path === '/routing/config') return {};
    if (path === '/routing/health') return [];
    return {};
  });
  return render(<RoutingSettings />);
}

beforeEach(() => apiFetch.mockReset());
afterEach(() => cleanup());

describe('P3-167: air-gapped mode cannot be configured into having no usable tier', () => {
  it('refuses to switch Local off while air-gapped, and says why', async () => {
    mountWith(ALL_TIERS, true);

    const localSwitch = await screen.findByRole('switch', { name: /Local/i });
    await waitFor(() => expect(localSwitch).toHaveAttribute('aria-checked', 'true'));

    fireEvent.click(localSwitch);

    const refusal = await screen.findByTestId('tier-toggle-refused');
    expect(refusal).toHaveAttribute('role', 'alert');
    expect(refusal.textContent).toMatch(/air-gapped/i);

    // The setting did not move, and nothing was saved.
    expect(localSwitch).toHaveAttribute('aria-checked', 'true');
    expect(putBodies()).toEqual([]);
  });

  it('the refusal is a refusal, not a disabled control', async () => {
    // 32F disables the tiers air-gapped mode OVERRIDES, because there the
    // setting and the effective value differ and that is a state to announce.
    // This one is different: the setting does not change, and a refusal nobody
    // can trigger is a refusal nobody reads. So Local stays clickable.
    mountWith(ALL_TIERS, true);

    const localSwitch = await screen.findByRole('switch', { name: /Local/i });
    expect(localSwitch).not.toBeDisabled();

    const opus = await screen.findByRole('switch', { name: /Opus/i });
    expect(opus).toBeDisabled();
  });

  it('Local can still be switched off when other tiers remain usable', async () => {
    mountWith(ALL_TIERS, false);

    const localSwitch = await screen.findByRole('switch', { name: /Local/i });
    await waitFor(() => expect(localSwitch).toHaveAttribute('aria-checked', 'true'));

    fireEvent.click(localSwitch);

    await waitFor(() => expect(putBodies().length).toBeGreaterThan(0));
    expect(putBodies()[putBodies().length - 1].enabled_tiers).not.toContain('Local');
    expect(screen.queryByTestId('tier-toggle-refused')).toBeNull();
  });

  it('does not refuse when only the UNRENDERED tiers are left', async () => {
    // Cache and Cloud are real tiers this panel draws no switch for. A profile
    // down to ['Cache','Cloud'] still has something that can answer, so
    // switching the last RENDERED tier off is legitimate and must go through.
    // Counting them as absent would have refused a configuration that works --
    // and would have broken the P1-33 case that asserts exactly this save.
    mountWith(['Cache', 'Local', 'Cloud'], false);

    const localSwitch = await screen.findByRole('switch', { name: /Local/i });
    await waitFor(() => expect(localSwitch).toHaveAttribute('aria-checked', 'true'));

    fireEvent.click(localSwitch);

    await waitFor(() => expect(putBodies().length).toBeGreaterThan(0));
    expect((putBodies()[putBodies().length - 1].enabled_tiers as string[]).slice().sort())
      .toEqual(['Cache', 'Cloud']);
    expect(screen.queryByTestId('tier-toggle-refused')).toBeNull();
  });

  it('refuses to switch off the last tier even without air-gapped mode', async () => {
    // enabled_tiers holds no unrendered tier either, so this really is the last
    // thing that can answer.
    mountWith(['Local'], false);

    const localSwitch = await screen.findByRole('switch', { name: /Local/i });
    await waitFor(() => expect(localSwitch).toHaveAttribute('aria-checked', 'true'));

    fireEvent.click(localSwitch);

    const refusal = await screen.findByTestId('tier-toggle-refused');
    expect(refusal.textContent).toMatch(/at least one routing tier/i);
    expect(putBodies()).toEqual([]);
  });

  it('a toggle that leaves a usable tier still saves', async () => {
    mountWith(ALL_TIERS, false);

    const opus = await screen.findByRole('switch', { name: /Opus/i });
    await waitFor(() => expect(opus).toHaveAttribute('aria-checked', 'true'));

    fireEvent.click(opus);

    await waitFor(() => expect(putBodies().length).toBeGreaterThan(0));
    const body = putBodies()[putBodies().length - 1];
    expect(body.enabled_tiers).not.toContain('Opus');
    expect(screen.queryByTestId('tier-toggle-refused')).toBeNull();
  });
});
