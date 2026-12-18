// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react';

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

import {
  RoutingSettings,
  toEnabledTiers,
  toDisabledTiers,
  toUnrenderedTiers,
} from '../routing-settings';

// P1-33: every control in the Routing panel must change something.
//
// The panel PUT { slider_position, disabled_tiers, daily_budget_cents,
// session_budget_cents }. The backend implements enabled_tiers and (now)
// session_budget_cents; disabled_tiers is not one of its fields, so
// encoding/json discarded it and answered 200. The tier switches and the
// session-budget input were dead end to end and the UI could not tell.
//
// These drive the rendered panel and assert on the body that leaves it.

/** The last PUT body sent to /routing/config, parsed. */
function lastPutBody(): Record<string, unknown> | null {
  for (let i = apiFetch.mock.calls.length - 1; i >= 0; i--) {
    const [path, init] = apiFetch.mock.calls[i] as [string, RequestInit | undefined];
    if (path === '/routing/config' && init?.method === 'PUT') {
      return JSON.parse(String(init.body));
    }
  }
  return null;
}

const GET_CONFIG = {
  slider_position: 0.5,
  enabled_tiers: ['Cache', 'Local', 'Auto', 'Cloud', 'Haiku', 'Sonnet', 'Opus', 'GPT-4o'],
  daily_budget_cents: 0,
  daily_spent_cents: 0,
  session_budget_cents: 0,
  session_spent_cents: 0,
  budget_enforced: true,
  paranoid_mode: false,
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/routing/health') return { providers: [] };
    if (path === '/routing/config' && init?.method === 'PUT') {
      return { success: true, config: GET_CONFIG };
    }
    if (path === '/routing/config') return GET_CONFIG;
    return {};
  });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Renders the panel and waits for the initial load to settle. */
async function renderPanel() {
  render(<RoutingSettings />);
  await waitFor(() => expect(screen.getByText('Routing Settings')).toBeTruthy());
}

/** Flushes the 500ms debounce on the config save. */
async function flushDebounce() {
  await act(async () => {
    vi.advanceTimersByTime(600);
    await Promise.resolve();
  });
}

describe('tier wire mapping', () => {
  // Revert the mapping helpers and these fail: the panel used lowercase ids,
  // which the backend rejects with 400 unrecognized tier "local".
  it('sends the backend capitalised allow-list names', () => {
    expect(toEnabledTiers([], ['Cache', 'Cloud'])).toEqual([
      'Local', 'Auto', 'Haiku', 'Sonnet', 'Opus', 'GPT-4o', 'Cache', 'Cloud',
    ]);
  });

  it('keeps Cache and Cloud enabled even though the panel has no switch for them', () => {
    const enabled = toEnabledTiers(['Opus', 'Sonnet'], ['Cache', 'Cloud']);
    expect(enabled).toContain('Cache');
    expect(enabled).toContain('Cloud');
    expect(enabled).not.toContain('Opus');
    expect(enabled).not.toContain('Sonnet');
  });

  it('round-trips an allow-list back into switch state', () => {
    expect(toDisabledTiers(['Cache', 'Local', 'Auto'])).toEqual([
      'Haiku', 'Sonnet', 'Opus', 'GPT-4o',
    ]);
  });

  it('treats an empty allow-list as every tier permitted', () => {
    expect(toDisabledTiers([])).toEqual([]);
    expect(toDisabledTiers(undefined)).toEqual([]);
  });
});

describe('P1-33 Routing panel controls reach the backend', () => {
  // Revert the fix and the body contains disabled_tiers, which the backend
  // does not implement.
  it('sends enabled_tiers, never disabled_tiers, when a tier is toggled off', async () => {
    await renderPanel();

    fireEvent.click(screen.getByLabelText('Toggle Opus tier'));
    await flushDebounce();

    const body = lastPutBody();
    expect(body).not.toBeNull();
    expect(body).not.toHaveProperty('disabled_tiers');
    expect(body!.enabled_tiers).toBeDefined();
    expect(body!.enabled_tiers as string[]).not.toContain('Opus');
    expect(body!.enabled_tiers as string[]).toContain('Local');
  });

  // Revert the fix and session_budget_cents is still sent, but the backend has
  // no field for it -- the companion Go test is what proves the other half.
  it('sends the session budget the user typed', async () => {
    await renderPanel();

    fireEvent.change(screen.getByLabelText('Session limit (US dollars)'), {
      target: { value: '2.5' },
    });
    await flushDebounce();

    expect(lastPutBody()!.session_budget_cents).toBe(250);
  });

  // Revert the explicit body literal and the rest-spread ships server-owned
  // fields straight back, which the backend now 400s on.
  it('sends exactly the four keys the endpoint implements', async () => {
    await renderPanel();

    fireEvent.change(screen.getByLabelText('Daily limit (US dollars)'), {
      target: { value: '5' },
    });
    await flushDebounce();

    expect(Object.keys(lastPutBody()!).sort()).toEqual([
      'daily_budget_cents',
      'enabled_tiers',
      'session_budget_cents',
      'slider_position',
    ]);
  });

  // Revert the load mapping and the switches all snap back on after a reload,
  // because the panel never read enabled_tiers.
  it('renders switch state from the server allow-list', async () => {
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/routing/health') return { providers: [] };
      if (path === '/routing/config' && init?.method === 'PUT') {
        return { success: true, config: GET_CONFIG };
      }
      if (path === '/routing/config') {
        return { ...GET_CONFIG, enabled_tiers: ['Cache', 'Local', 'Cloud'] };
      }
      return {};
    });

    await renderPanel();

    // Nothing was touched, so a save must not fire...
    await flushDebounce();
    expect(lastPutBody()).toBeNull();

    // ...and toggling Local off must produce an allow-list that still reflects
    // the Auto/Haiku/Sonnet/Opus/GPT-4o the server had already disabled, rather
    // than re-enabling them because the panel never read them.
    fireEvent.click(screen.getByLabelText('Toggle Local tier'));
    await flushDebounce();

    const enabled = lastPutBody()!.enabled_tiers as string[];
    expect(enabled.slice().sort()).toEqual(['Cache', 'Cloud']);
  });

  // Revert the endpoint change and this PUTs /v1/admin/config, which requires
  // admin scope + MFA and 403s for an ordinary user.
  it('saves air-gapped mode through the endpoint that does not require admin scope', async () => {
    await renderPanel();

    fireEvent.click(screen.getByRole('switch', { name: /air-gapped/i }));

    await waitFor(() => {
      const paranoidCall = apiFetch.mock.calls.find(
        ([, init]) =>
          (init as RequestInit | undefined)?.method === 'PUT' &&
          String((init as RequestInit).body).includes('paranoid_mode'),
      );
      expect(paranoidCall).toBeDefined();
      expect(paranoidCall![0]).toBe('/routing/config');
    });
  });
});

describe('P1-33 the budget card does not claim enforcement it does not have', () => {
  it('says the limits are preferences only when no engine is attached', async () => {
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/routing/health') return { providers: [] };
      if (path === '/routing/config' && init?.method === 'PUT') {
        return { success: true, config: { ...GET_CONFIG, budget_enforced: false } };
      }
      if (path === '/routing/config') return { ...GET_CONFIG, budget_enforced: false };
      return {};
    });

    await renderPanel();
    expect(screen.getByText(/nothing is enforced yet/i)).toBeTruthy();
  });

  it('reports spend against each limit when an engine is attached', async () => {
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/routing/health') return { providers: [] };
      const cfg = {
        ...GET_CONFIG,
        daily_budget_cents: 500,
        daily_spent_cents: 125,
        session_budget_cents: 200,
        session_spent_cents: 0.4,
      };
      if (path === '/routing/config' && init?.method === 'PUT') {
        return { success: true, config: cfg };
      }
      if (path === '/routing/config') return cfg;
      return {};
    });

    await renderPanel();
    expect(screen.getByText(/\$1\.25 spent today/)).toBeTruthy();
    expect(screen.getByText(/less than \$0\.01 spent this session/)).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// P0-105 / P3-78 / P3-132 -- the panel must not misreport the posture it configures
// ---------------------------------------------------------------------------

/** A GET /routing/config response whose allow-list is exactly what is passed. */
function configWithTiers(enabled: string[], extra: Record<string, unknown> = {}) {
  return { ...GET_CONFIG, enabled_tiers: enabled, ...extra };
}

/** Mocks the panel's three endpoints. `healthFails` rejects the health call. */
function mockPanel(opts: {
  config?: Record<string, unknown>;
  health?: unknown;
  healthFails?: boolean;
}) {
  const cfg = opts.config ?? GET_CONFIG;
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/routing/health') {
      if (opts.healthFails) throw new Error('fetch failed');
      return opts.health ?? { providers: [] };
    }
    if (path === '/routing/config' && init?.method === 'PUT') {
      return { success: true, config: cfg };
    }
    if (path === '/routing/config') return cfg;
    return {};
  });
}

describe('P0-105 no control enables a tier it does not name', () => {
  // Revert the fix and this fails: toEnabledTiers folds the unrendered tiers
  // into the allow-list unconditionally, so a slider drag PUTs
  // ['Local','Cache','Cloud'] against a profile the user restricted to Local.
  it('does not switch on the Cloud tier when only the slider moves', async () => {
    mockPanel({ config: configWithTiers(['Local']) });
    await renderPanel();

    fireEvent.change(screen.getByRole('slider'), { target: { value: '0.9' } });
    await flushDebounce();

    const body = lastPutBody();
    expect(body).not.toBeNull();
    const enabled = body!.enabled_tiers as string[];
    expect(enabled).toContain('Local');
    expect(enabled).not.toContain('Cloud');
    expect(enabled).not.toContain('Cache');
    expect(enabled.slice().sort()).toEqual(['Local']);
  });

  // The same addition happens from any control; a budget edit must not route
  // traffic to the cloud either.
  it('does not switch on the Cloud tier when only a budget is typed', async () => {
    mockPanel({ config: configWithTiers(['Local']) });
    await renderPanel();

    fireEvent.change(screen.getByLabelText('Daily limit (US dollars)'), {
      target: { value: '5' },
    });
    await flushDebounce();

    expect(lastPutBody()!.enabled_tiers as string[]).not.toContain('Cloud');
  });

  // The removal direction the original comment was protecting: a server that
  // has Cache and Cloud on must still have them on after an unrelated save.
  it('still never disables Cache or Cloud as a side effect of a save', async () => {
    mockPanel({
      config: configWithTiers([
        'Local', 'Auto', 'Haiku', 'Sonnet', 'Opus', 'GPT-4o', 'Cache', 'Cloud',
      ]),
    });
    await renderPanel();

    fireEvent.change(screen.getByRole('slider'), { target: { value: '0.2' } });
    await flushDebounce();

    const enabled = lastPutBody()!.enabled_tiers as string[];
    expect(enabled).toContain('Cache');
    expect(enabled).toContain('Cloud');
  });

  // Half and half: Cache on, Cloud off. Both directions in one save.
  it('echoes the unrendered tiers back exactly as the server reported them', async () => {
    mockPanel({ config: configWithTiers(['Local', 'Cache']) });
    await renderPanel();

    fireEvent.change(screen.getByRole('slider'), { target: { value: '0.7' } });
    await flushDebounce();

    const enabled = lastPutBody()!.enabled_tiers as string[];
    expect(enabled.slice().sort()).toEqual(['Cache', 'Local']);
  });

  it('maps an explicit unrendered allow-list, in both directions', () => {
    expect(toEnabledTiers([], [])).toEqual([
      'Local', 'Auto', 'Haiku', 'Sonnet', 'Opus', 'GPT-4o',
    ]);
    expect(toEnabledTiers([], ['Cache'])).toContain('Cache');
    expect(toEnabledTiers([], ['Cache'])).not.toContain('Cloud');
    expect(toUnrenderedTiers(['Local'])).toEqual([]);
    expect(toUnrenderedTiers(['Local', 'Cloud'])).toEqual(['Cloud']);
    // An absent or empty allow-list is the backend's "every tier permitted",
    // so echoing both back is a report, not an addition.
    expect(toUnrenderedTiers(undefined)).toEqual(['Cache', 'Cloud']);
    expect(toUnrenderedTiers([])).toEqual(['Cache', 'Cloud']);
  });
});

describe('P3-78 air-gapped mode does not disable the tier that still works', () => {
  // Revert the case fix and this fails: forceLocal is `tier.id !== 'local'`
  // against wire ids that are capitalised, so Local is greyed out too.
  it('leaves the Local switch operable and checked under air-gapped mode', async () => {
    mockPanel({ config: configWithTiers(['Local', 'Cache'], { paranoid_mode: true }) });
    await renderPanel();

    const local = screen.getByLabelText(/^Toggle Local tier/) as HTMLButtonElement;
    expect(local.disabled).toBe(false);
    expect(local.getAttribute('aria-checked')).toBe('true');
  });

  // The switches must announce the state they actually hold, and name the
  // override rather than silently reporting every tier as off.
  it('announces the real stored state of an overridden cloud switch', async () => {
    mockPanel({
      config: configWithTiers(['Local', 'Haiku', 'Cache'], { paranoid_mode: true }),
    });
    await renderPanel();

    const haiku = screen.getByLabelText(/^Toggle Haiku tier/) as HTMLButtonElement;
    expect(haiku.disabled).toBe(true);
    expect(haiku.getAttribute('aria-checked')).toBe('true');
    expect(haiku.getAttribute('aria-label')).toMatch(/air-gapped/i);

    const opus = screen.getByLabelText(/^Toggle Opus tier/) as HTMLButtonElement;
    expect(opus.getAttribute('aria-checked')).toBe('false');
  });
});

/** The Provider Health card only. The tier switches list the same names, so
 *  an unscoped query cannot tell a fetched provider from a rendered toggle. */
function healthCard(): HTMLElement {
  return screen.getByText('Provider Health').closest('div') as HTMLElement;
}

describe('P3-132 Provider Health reports only what it fetched', () => {
  // Revert the unknown branch and the panel prints "Down" in danger red for a
  // state the backend deliberately refuses to assert.
  it('renders the backend unknown state as Unknown, not Down', async () => {
    mockPanel({
      health: {
        providers: [
          { tier: 'Local', state: 'unknown', avg_latency_ms: 45, latency_estimated: true },
        ],
      },
    });
    await renderPanel();

    expect(within(healthCard()).getByText('Unknown')).toBeTruthy();
    expect(within(healthCard()).queryByText('Down')).toBeNull();
  });

  it('renders not_configured as Cloud: not set up and air_gapped as Off (Air-gapped) with no latency', async () => {
    mockPanel({
      health: {
        providers: [
          { tier: 'Haiku', state: 'not_configured', avg_latency_ms: 800, latency_estimated: true },
          { tier: 'Sonnet', state: 'air_gapped', avg_latency_ms: 1500, latency_estimated: true },
        ],
      },
    });
    await renderPanel();

    const card = within(healthCard());
    expect(card.getByText('Cloud: not set up')).toBeTruthy();
    expect(card.getByText('Off (Air-gapped)')).toBeTruthy();
    expect(card.queryByText(/800ms/)).toBeNull();
    expect(card.queryByText(/1500ms/)).toBeNull();
  });

  it('says once that cloud is not set up', async () => {
    mockPanel({
      health: {
        providers: [
          { tier: 'Local', state: 'closed' },
          { tier: 'Haiku', state: 'not_configured' },
          { tier: 'Sonnet', state: 'not_configured' },
        ],
      },
    });
    await renderPanel();

    const card = within(healthCard());
    expect(card.getAllByText('Cloud: not set up')).toHaveLength(1);
    expect(card.queryByText('Haiku')).toBeNull();
    expect(card.queryByText('Sonnet')).toBeNull();
    expect(card.getByText('Local')).toBeTruthy();
  });

  it('still renders a tripped circuit as Down', async () => {
    mockPanel({
      health: { providers: [{ tier: 'Local', state: 'open', avg_latency_ms: 0 }] },
    });
    await renderPanel();

    expect(within(healthCard()).getByText('Down')).toBeTruthy();
  });

  // Revert the fallback removal and a failed request invents four providers,
  // two of which the user never configured, all asserted Down.
  it('invents no providers when the health request fails', async () => {
    mockPanel({ healthFails: true });
    await renderPanel();

    const card = within(healthCard());
    expect(card.queryByText('Haiku')).toBeNull();
    expect(card.queryByText('Sonnet')).toBeNull();
    expect(card.queryByText('Opus')).toBeNull();
    expect(card.queryByText('Down')).toBeNull();
    expect(screen.getByText(/could not be fetched/i)).toBeTruthy();
  });

  // A fetch that succeeded with nothing in it is a different fact from a fetch
  // that never returned, and neither is four dead providers.
  it('says so when the backend reported no providers at all', async () => {
    mockPanel({ health: { providers: [] } });
    await renderPanel();

    expect(within(healthCard()).queryByText('Haiku')).toBeNull();
    expect(screen.getByText(/reported no routing backends/i)).toBeTruthy();
  });

  // The heading claims a 30s refresh; it must not claim it over data that was
  // never fetched.
  it('does not claim a live refresh when nothing was fetched', async () => {
    mockPanel({ healthFails: true });
    await renderPanel();

    expect(screen.queryByText(/Refreshes every 30s/i)).toBeNull();
  });
});

describe('P3-78 a refused save does not leave a posture the server does not have', () => {
  /** Every PUT to /routing/config is refused; GET still answers. */
  function mockRefusedSaves(message: string) {
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/routing/health') return { providers: [] };
      if (path === '/routing/config' && init?.method === 'PUT') {
        throw new Error(message);
      }
      if (path === '/routing/config') return GET_CONFIG;
      return {};
    });
  }

  // Revert the rollback and this fails: the panel keeps the optimistic ON, and
  // the sidebar shield -- which was told air-gapped went on before the PUT was
  // attempted -- is never told it did not.
  it('reverts air-gapped mode and re-broadcasts when the PUT is refused', async () => {
    const broadcasts: boolean[] = [];
    const spy = (e: Event) => broadcasts.push((e as CustomEvent<boolean>).detail);
    window.addEventListener('paranoid-mode-changed', spy);
    try {
      mockRefusedSaves('403 forbidden');
      await renderPanel();

      fireEvent.click(screen.getByRole('switch', { name: /air-gapped/i }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByRole('switch', { name: /air-gapped/i }).getAttribute('aria-checked'))
        .toBe('false');
      expect(screen.queryByText(/all cloud tiers are disabled/i)).toBeNull();
      expect(broadcasts[0]).toBe(true);
      expect(broadcasts[broadcasts.length - 1]).toBe(false);
    } finally {
      window.removeEventListener('paranoid-mode-changed', spy);
    }
  });

  // Revert the loadError/saveError split and this fails: a refused SAVE set the
  // same error a failed LOAD does, and the panel replaces itself entirely --
  // so the security switch the user just touched is no longer on screen at all,
  // under the words "Failed to load routing config".
  it('keeps the panel on screen after a refused save, and does not call it a load failure', async () => {
    mockRefusedSaves('403 forbidden');
    await renderPanel();

    fireEvent.click(screen.getByRole('switch', { name: /air-gapped/i }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText(/Failed to load routing config/i)).toBeNull();
    expect(screen.getByRole('switch', { name: /air-gapped/i })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/could not be saved/i);
  });

  // A refused tier save must not leave the switch showing a value the backend
  // rejected. Revert the rollback and Opus stays off on screen while the
  // server still has it on.
  it('rolls a refused tier change back to the last state the server confirmed', async () => {
    mockRefusedSaves('400 unrecognized tier');
    await renderPanel();

    const opus = () => screen.getByLabelText(/^Toggle Opus tier/) as HTMLButtonElement;
    expect(opus().getAttribute('aria-checked')).toBe('true');

    fireEvent.click(opus());
    expect(opus().getAttribute('aria-checked')).toBe('false');
    await flushDebounce();

    expect(opus().getAttribute('aria-checked')).toBe('true');
  });
});
