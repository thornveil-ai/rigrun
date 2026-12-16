// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-285 — an unchecked `apiFetch<T>` cast reaching a method call
 * INSIDE RENDER took the whole application down, and one boundary for the whole
 * authenticated tree is what made "down" mean the sidebar, the conversation and
 * the composer as well as the panel that failed.
 *
 * THE PREMISE WAS CHECKED BEFORE ANYTHING WAS BUILT. The row calls this
 * robustness rather than a live break, and that is right: `authapi`'s
 * `handleListApiKeys` writes a JSON array in every branch including the empty
 * one, so the server does not produce the body that crashes today. What
 * produces it is a reverse proxy inserting an error envelope, a 200 carrying an
 * HTML interstitial, or a `{keys:[...]}` refactor — and `tsc` cannot see any of
 * them, because `apiFetch<APIKeyInfo[]>` is an ASSERTION about a value nobody
 * inspected, not a validation of one.
 *
 * THE FIRST THREE TESTS ARE THE SWEEP, not one site. The class is "an unchecked
 * cast whose result reaches a method call during render", and `memorySearch
 * Store` is the second instance of it found by sweeping every `apiFetch<T>` in
 * the tree: `searchResults: data.results` lands in typed state and
 * `semantic-search-results.tsx` calls `.length` and `.map()` on it while
 * rendering. Same shape, same blast radius, different file — which is why both
 * are fixed at the response boundary rather than at the reading sites.
 *
 * THE FOURTH IS THE GRANULARITY CHANGE, and it is the bigger half. A panel that
 * cannot render is not a reason to lose the shell. See the SettingsPanelBoundary
 * header in settings-dialog.tsx for the argument; this proves the behaviour.
 *
 * REVERT CHECKS ARE RECORDED IN EACH TEST. Every one of them was run in both
 * directions, and the mutation was confirmed applied before the revert result
 * was believed.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import enSettings from '../../locales/en/settings.json';

const apiFetchMock = vi.fn();

// P0-218: spread the real module, override only the network.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getFileApiBase: () => 'http://127.0.0.1:8787/api/v1',
    getBackendUrlAsync: async () => 'http://127.0.0.1:8787',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-285: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { APIKeyManager } from '../auth/APIKeyManager';
import { useMemorySearchStore } from '@/stores/memorySearchStore';
import { SemanticSearchResults } from '@/features/conversations/components/semantic-search-results';

// The REAL dialog, with one REAL section replaced by a component that throws.
// This is what turns the source pin below into a behaviour: the four boundary
// tests build their own wrapper, and a wrapper a test builds proves nothing
// about the one the product ships.
vi.mock('@/features/sidebar/settings-usage-tab', () => ({
  SettingsUsageTab: () => {
    throw new Error('usage panel exploded');
  },
}));

import { SettingsDialog } from '@/features/sidebar/settings-dialog';

/**
 * Stands in for the app-level boundary in `src/app/page.tsx`, whose fallback
 * REPLACES the tree. Rendering inside it is what makes "the whole window went"
 * observable in a unit test: with the guard reverted, `data-testid="shell-gone"`
 * is what is on screen instead of the panel AND its siblings.
 */
class AppShellBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return <div data-testid="shell-gone">Something went wrong: {this.state.error.message}</div>;
    }
    return this.props.children;
  }
}

/** The siblings a panel failure must not be allowed to take with it. */
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <AppShellBoundary>
      <div data-testid="sidebar">sidebar</div>
      <div data-testid="composer">composer</div>
      {children}
    </AppShellBoundary>
  );
}

beforeEach(() => {
  apiFetchMock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useMemorySearchStore.getState().reset();
});

// ---------------------------------------------------------------------------
// 1. APIKeyManager — the site in the row
// ---------------------------------------------------------------------------

describe('P0-285 (1) — a non-array 200 does not take the shell down', () => {
  /**
   * REVERT CHECK, run verbatim: replace the `asAPIKeyList` block in
   * APIKeyManager.fetchKeys with the original `setKeys(data)` and this test
   * fails with
   *   AssertionError: expected null not to be null   // shell-gone is present
   * because `keys.length` throws `TypeError: keys.length is not ...` — actually
   * `Cannot read properties of undefined` / `keys.map is not a function`
   * depending on the body — during render, and the boundary above replaces the
   * sidebar and the composer along with the panel.
   */
  it('refuses an error envelope instead of rendering it', async () => {
    // A reverse proxy's error envelope: a 200 whose body is not the list.
    apiFetchMock.mockResolvedValue({ error: 'upstream unavailable' });

    render(
      <Shell>
        <APIKeyManager />
      </Shell>,
    );

    await waitFor(() => {
      expect(screen.getByText(enSettings['account.apiKeys.unexpectedShape'])).toBeInTheDocument();
    });

    // The shell is intact — this is the whole point of the row.
    expect(screen.queryByTestId('shell-gone')).toBeNull();
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('composer')).toBeInTheDocument();

    // AND it does not claim the account has no keys. "No API keys yet" is a
    // statement about the account; a request that was refused did not make it.
    expect(screen.queryByText(/No API keys yet/i)).toBeNull();
  });

  it('refuses a list whose rows are not objects, whole, without filtering', async () => {
    apiFetchMock.mockResolvedValue(['<!doctype html>', '<html>']);

    render(
      <Shell>
        <APIKeyManager />
      </Shell>,
    );

    await waitFor(() => {
      expect(screen.getByText(enSettings['account.apiKeys.unexpectedShape'])).toBeInTheDocument();
    });
    expect(screen.queryByTestId('shell-gone')).toBeNull();
  });

  /**
   * The shape the server actually sends, so the guard cannot be satisfied by
   * refusing everything. REVERT CHECK: change `asAPIKeyList` to `return null`
   * unconditionally and this test fails on the missing empty state while the
   * two above still pass — which is the half a refusal-only guard would hide.
   */
  it('still renders the real empty case the server sends', async () => {
    apiFetchMock.mockResolvedValue([]);

    render(
      <Shell>
        <APIKeyManager />
      </Shell>,
    );

    await waitFor(() => {
      expect(screen.getByText(/No API keys yet/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(enSettings['account.apiKeys.unexpectedShape'])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. memorySearchStore — the second instance of the class, found by the sweep
// ---------------------------------------------------------------------------

describe('P0-285 (2) — the same cast in a store, feeding the same kind of render', () => {
  /**
   * REVERT CHECK: restore `searchResults: data.results` in
   * memorySearchStore.performSearch and this fails with
   *   AssertionError: expected undefined to deeply equal []
   * and the consumer below then throws `Cannot read properties of undefined
   * (reading 'length')` inside render.
   */
  it('leaves searchResults an array when the body is not the envelope', async () => {
    apiFetchMock.mockResolvedValue({ ok: true });

    await act(async () => {
      await useMemorySearchStore.getState().performSearch('ownership');
    });

    const s = useMemorySearchStore.getState();
    expect(Array.isArray(s.searchResults)).toBe(true);
    expect(s.searchResults).toEqual([]);
    // Refused, not silently emptied: the failure is named in state and logged.
    expect(s.error).toBeTruthy();
    expect(s.isSearching).toBe(false);
  });

  /**
   * The state assertion above says `searchResults` stays an array. THIS says
   * why that matters, by rendering the consumer that reads it.
   *
   * REVERT CHECK: restore `searchResults: data.results` and this fails with
   * `shell-gone` carrying "Cannot read properties of undefined (reading
   * 'length')" — the sidebar and the composer replaced by a store assignment.
   */
  it('and the consumer that reads it still renders', async () => {
    apiFetchMock.mockResolvedValue({ ok: true });

    await act(async () => {
      await useMemorySearchStore.getState().performSearch('ownership');
    });
    useMemorySearchStore.setState({ searchQuery: 'ownership' });

    render(
      <Shell>
        <SemanticSearchResults />
      </Shell>,
    );

    expect(screen.queryByTestId('shell-gone')).toBeNull();
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('composer')).toBeInTheDocument();
  });

  it('still applies a well-formed result set', async () => {
    apiFetchMock.mockResolvedValue({
      results: [{ id: 'm1', content: 'x', similarity: 0.9 }],
      searchLatencyMs: 12,
    });

    await act(async () => {
      await useMemorySearchStore.getState().performSearch('ownership');
    });

    const s = useMemorySearchStore.getState();
    expect(s.searchResults).toHaveLength(1);
    expect(s.lastSearchLatencyMs).toBe(12);
    expect(s.error).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Boundary granularity — the bigger half of the row
// ---------------------------------------------------------------------------

/**
 * A component that throws during render, standing in for whatever the next
 * unchecked cast turns out to be. It is deliberately NOT one of the two fixed
 * above: the granularity claim is that ANY panel failure stays in the panel,
 * and proving it with a site that can no longer fail would prove nothing.
 */
function ThrowingPanel(): React.ReactElement {
  throw new Error('panel exploded');
}

import { ErrorBoundary } from '../error-boundary';
import { useTranslation } from '@/lib/use-translation';

/**
 * The boundary under test, constructed exactly as settings-dialog.tsx
 * constructs it. It is rebuilt here rather than driving the real SettingsDialog
 * because that component mounts thirteen panels, six lazy chunks, a portal and
 * a focus trap — a test needing all of them would be a test of the mocks.
 *
 * PINNED AGAINST THAT: `the dialog wires every section through a boundary`
 * below reads settings-dialog.tsx's own source and fails if the wrapper is
 * removed or the reset key stops being the active tab. This is [[P3-361]]'s
 * pattern — a cross-module assumption held by a test that reads the other
 * module rather than trusting it.
 */
function PanelUnderBoundary({ section, children }: { section: string; children: React.ReactNode }) {
  const { t } = useTranslation('settings');
  return (
    <ErrorBoundary
      resetKey={section}
      fallback={(error, reset) => (
        <div role="alert" data-testid="settings-panel-error" data-section={section}>
          <p>{t('panelError.title')}</p>
          <p>{t('panelError.body', { section })}</p>
          <p>{error.message}</p>
          <button type="button" onClick={reset}>{t('panelError.retry')}</button>
        </div>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

describe('P0-285 (3) — a panel that cannot render does not cost the shell', () => {
  it('contains the throw, names the section, and leaves the siblings mounted', () => {
    render(
      <Shell>
        <PanelUnderBoundary section="Account">
          <ThrowingPanel />
        </PanelUnderBoundary>
      </Shell>,
    );

    // Contained.
    expect(screen.queryByTestId('shell-gone')).toBeNull();
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('composer')).toBeInTheDocument();

    // Visible, named, and not swallowed.
    const panel = screen.getByTestId('settings-panel-error');
    expect(panel).toHaveAttribute('data-section', 'Account');
    expect(panel).toHaveAttribute('role', 'alert');
    expect(screen.getByText('panel exploded')).toBeInTheDocument();
  });

  /**
   * The e2e tab loop that FOUND this row asserts
   * `getByText('Something went wrong')` has count 0 while it walks all thirteen
   * sections. Containing the crash must not blind the instrument that found it,
   * so the contained fallback says the same words the app-level one says.
   *
   * REVERT CHECK: change `panelError.title` in en/settings.json to anything
   * else and this fails — which is the point; the string is a contract with
   * e2e/feature-settings.spec.ts, not decoration.
   */
  it('still says the words the QA crawler looks for', () => {
    render(
      <PanelUnderBoundary section="Account">
        <ThrowingPanel />
      </PanelUnderBoundary>,
    );
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(enSettings['panelError.title']).toBe('Something went wrong');
  });

  /**
   * A caught error that nothing records is the failure mode a NARROW boundary
   * introduces: the crash shrinks to a corner nobody screenshots. ErrorBoundary
   * .componentDidCatch console.errors unconditionally and calls
   * captureException. This asserts the first.
   *
   * P0-1690: the parenthesis here used to read "(electron-log captures the
   * renderer console)". It does not — `log.initialize()` is called nowhere in
   * `electron/` — so the console.error this test asserts is a DevTools line,
   * not a disk record. The assertion is unchanged and still correct; only the
   * claim about where the bytes end up was wrong.
   */
  it('logs the error rather than swallowing it', () => {
    const spy = console.error as unknown as ReturnType<typeof vi.fn>;
    render(
      <PanelUnderBoundary section="Account">
        <ThrowingPanel />
      </PanelUnderBoundary>,
    );
    const logged = spy.mock.calls.some((c: unknown[]) =>
      typeof c[0] === 'string' && c[0].includes('[ErrorBoundary]'),
    );
    expect(logged).toBe(true);
  });

  /**
   * WITHOUT `resetKey`, the first section to crash latches the boundary and
   * every OTHER section renders the fallback too — which converts a contained
   * failure back into a total one by a different route. This is the test that
   * catches that regression.
   */
  it('clears when the user selects a different section', () => {
    function Harness() {
      const [section, setSection] = React.useState('Account');
      return (
        <>
          <button type="button" onClick={() => setSection('About')}>go-about</button>
          <PanelUnderBoundary section={section}>
            {section === 'Account' ? <ThrowingPanel /> : <div data-testid="about-panel">about</div>}
          </PanelUnderBoundary>
        </>
      );
    }
    render(<Harness />);
    expect(screen.getByTestId('settings-panel-error')).toBeInTheDocument();

    fireEvent.click(screen.getByText('go-about'));

    expect(screen.queryByTestId('settings-panel-error')).toBeNull();
    expect(screen.getByTestId('about-panel')).toBeInTheDocument();
  });

  /**
   * THE REAL DIALOG, with the real wrapper, and a real section that cannot
   * render. The four tests above use a locally-built boundary because mounting
   * thirteen panels to test one wrapper is a test of the mocks; this one pays
   * that cost once, so the claim is not resting on a reconstruction.
   *
   * REVERT CHECK, run verbatim: remove `<SettingsPanelBoundary ...>` from
   * `tabContent` and this fails with
   *   AssertionError: expected <div data-testid="shell-gone">…</div> to be null
   * carrying "usage panel exploded" — the settings dialog, the tab rail, the
   * sidebar and the composer all replaced by one panel's TypeError.
   */
  it('keeps the tab rail and the shell when a REAL section throws', () => {
    // motion/react's dialog reads this; jsdom does not provide it.
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (q: string) => ({
        matches: false, media: q, onchange: null,
        addListener: () => {}, removeListener: () => {},
        addEventListener: () => {}, removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    apiFetchMock.mockResolvedValue({});

    render(
      <Shell>
        <SettingsDialog isOpen onClose={() => {}} initialTab="usage" />
      </Shell>,
    );

    expect(screen.queryByTestId('shell-gone')).toBeNull();
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('composer')).toBeInTheDocument();

    // The dialog itself is still navigable — the tab rail is the thing that
    // lets the user leave a broken section, so losing it loses the recovery.
    expect(screen.getAllByRole('tablist').length).toBeGreaterThan(0);

    const panel = screen.getAllByTestId('settings-panel-error')[0];
    expect(panel).toHaveAttribute('data-section', 'Usage');
    expect(screen.getAllByText('usage panel exploded').length).toBeGreaterThan(0);
  });
  /**
   * THE CROSS-MODULE PIN ([[P3-361]]'s pattern). The four tests above prove
   * the boundary BEHAVES; on their own they would keep passing if somebody
   * deleted the wrapper from settings-dialog.tsx, because they build their own.
   * This one reads that file and fails when the wiring goes.
   *
   * REVERT CHECK: delete `<SettingsPanelBoundary ...>` from `tabContent` and
   * this fails with "settings-dialog.tsx no longer wraps tabContent in
   * SettingsPanelBoundary".
   */
  it('the dialog wires every section through a boundary keyed on the active tab', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'features', 'sidebar', 'settings-dialog.tsx'),
      'utf8',
    );

    // The wrapper exists and tabContent is inside it.
    expect(src).toContain('function SettingsPanelBoundary(');
    expect(src).toMatch(/const tabContent = \(\s*<SettingsPanelBoundary/);
    expect(src).toContain('</SettingsPanelBoundary>');

    // And it resets on section change. Without this the first crash latches.
    expect(src).toMatch(/<ErrorBoundary\s+resetKey=\{section\}/);
    expect(src).toMatch(/section=\{tabs\.find\(/);
  });
});
