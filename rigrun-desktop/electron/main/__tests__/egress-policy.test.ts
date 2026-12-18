// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Main-process egress policy — FINISH.md P0-96.
 *
 * Two paths in main/ put bytes on the wire without passing any of the fences
 * the renderer is behind: the right-click "Search the web for ..." item, which
 * puts the SELECTED TEXT into a duckduckgo URL, and the Ollama installer
 * download. Both are main-process calls, so the CSP connect-src allowlist, the
 * classification guard and the server's offline mode are all beneath them and
 * cannot see them.
 *
 * These tests drive the real modules through the real menu-building and the
 * real IPC handler; only Electron itself is faked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// packages/shared is NOT imported: electron/tsconfig.json compiles this tree
// with rootDir "electron", so a cross-package import fails the electron build
// (and the electron build is what ships). The drift guard below reads the
// shared module as text instead, which needs no module graph and still fails
// if someone widens CLOUD_ALLOWED_LEVELS without widening the copy in
// egress-policy.ts.
const SHARED_CLASSIFICATION = path.resolve(
  __dirname,
  '../../../packages/shared/src/classification.ts',
);

function sharedCloudAllowedLevels(): string[] {
  const src = readFileSync(SHARED_CLASSIFICATION, 'utf8');
  const block = /CLOUD_ALLOWED_LEVELS:\s*readonly ClassificationLevel\[\]\s*=\s*\[([\s\S]*?)\]/.exec(
    src,
  );
  if (!block) throw new Error('could not find CLOUD_ALLOWED_LEVELS in ' + SHARED_CLASSIFICATION);
  return [...block[1].matchAll(/ClassificationLevel\.([A-Z_]+)/g)].map((m) => m[1]);
}

/** Level names, kept as literals so this file has no cross-package import. */
const ClassificationLevel = {
  UNCLASSIFIED: 'UNCLASSIFIED',
  CUI: 'CUI',
  FOUO: 'FOUO',
  SECRET: 'SECRET',
} as const;

const h = vi.hoisted(() => ({
  state: {
    prefs: new Map<string, string>(),
    readable: true,
    /** Templates handed to Menu.buildFromTemplate. */
    menus: [] as Array<Array<Record<string, unknown>>>,
    /** URLs handed to shell.openExternal. */
    opened: [] as string[],
  },
}));

vi.mock('electron', () => ({
  app: { isPackaged: true },
  clipboard: { writeText: vi.fn() },
  shell: {
    openExternal: vi.fn((url: string) => {
      h.state.opened.push(url);
      return Promise.resolve();
    }),
  },
  Menu: {
    buildFromTemplate: vi.fn((template: Array<Record<string, unknown>>) => {
      h.state.menus.push(template);
      return { popup: vi.fn() };
    }),
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../ipc/preferences', () => ({
  readPreferenceOutcome: (key: string) => {
    const stored = h.state.prefs.get(key);
    if (stored === undefined) return { status: 'absent' };
    if (!h.state.readable) return { status: 'error', reason: 'keychain is locked' };
    return { status: 'ok', value: stored };
  },
  readPreferenceSafe: (key: string) =>
    h.state.readable ? (h.state.prefs.get(key) ?? null) : null,
}));

const AIR_GAP_VARS = ['RIGRUN_OFFLINE', 'RIGRUN_NO_NETWORK', 'RIGRUN_PARANOID'];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const v of AIR_GAP_VARS) {
    savedEnv[v] = process.env[v];
    delete process.env[v];
  }
  h.state.prefs.clear();
  h.state.readable = true;
  h.state.menus.length = 0;
  h.state.opened.length = 0;
  vi.resetModules();
});

afterEach(() => {
  for (const v of AIR_GAP_VARS) {
    if (savedEnv[v] === undefined) delete process.env[v];
    else process.env[v] = savedEnv[v] as string;
  }
});

// ---------------------------------------------------------------------------
// The policy itself
// ---------------------------------------------------------------------------

describe('egress-policy', () => {
  it('does not drift from the shared classification module', async () => {
    // The electron tree compiles standalone (rootDir "electron"), so the
    // cloud-allowed set is duplicated there rather than imported. This is the
    // assertion that keeps the duplicate honest.
    const { EGRESS_ALLOWED_CLASSIFICATIONS } = await import('../egress-policy');
    expect([...EGRESS_ALLOWED_CLASSIFICATIONS].sort()).toEqual(sharedCloudAllowedLevels().sort());
  });

  it('allows egress at UNCLASSIFIED with no air-gap flag', async () => {
    h.state.prefs.set('rigrun.prefs.classification', ClassificationLevel.UNCLASSIFIED);
    const { evaluateEgress } = await import('../egress-policy');
    expect(evaluateEgress('content-search').allowed).toBe(true);
    expect(evaluateEgress('component-download').allowed).toBe(true);
  });

  it('allows egress on a fresh install where classification was never set', async () => {
    const { evaluateEgress } = await import('../egress-policy');
    expect(evaluateEgress('content-search').allowed).toBe(true);
  });

  it.each([ClassificationLevel.CUI, ClassificationLevel.FOUO, ClassificationLevel.SECRET])(
    'denies egress at %s',
    async (level) => {
      h.state.prefs.set('rigrun.prefs.classification', level);
      const { evaluateEgress } = await import('../egress-policy');
      const decision = evaluateEgress('content-search');
      expect(decision.allowed).toBe(false);
      expect(decision.code).toBe('CLASSIFICATION');
      expect(decision.reason).toContain(level);
    },
  );

  it('denies egress when the classification preference cannot be read', async () => {
    h.state.prefs.set('rigrun.prefs.classification', ClassificationLevel.UNCLASSIFIED);
    h.state.readable = false;
    const { evaluateEgress } = await import('../egress-policy');
    expect(evaluateEgress('content-search').allowed).toBe(false);
  });

  it('denies egress for an unrecognised classification value', async () => {
    h.state.prefs.set('rigrun.prefs.classification', 'COSMIC_TOP_SECRET');
    const { evaluateEgress } = await import('../egress-policy');
    expect(evaluateEgress('component-download').allowed).toBe(false);
  });

  it.each(AIR_GAP_VARS)('denies egress when %s is set, even at UNCLASSIFIED', async (v) => {
    h.state.prefs.set('rigrun.prefs.classification', ClassificationLevel.UNCLASSIFIED);
    process.env[v] = '1';
    const { evaluateEgress, isAirGapped } = await import('../egress-policy');
    expect(isAirGapped()).toBe(true);
    const decision = evaluateEgress('content-search');
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('AIR_GAPPED');
  });

  it.each(['true', 'yes', 'on', '1'])(
    'accepts %s as an air-gap flag, matching the Go server envutil.Flag rules',
    async (value) => {
      process.env.RIGRUN_OFFLINE = value;
      const { isAirGapped } = await import('../egress-policy');
      expect(isAirGapped()).toBe(true);
    },
  );

  it.each(['0', 'false', '', 'no'])('does not treat %s as an air-gap flag', async (value) => {
    process.env.RIGRUN_OFFLINE = value;
    const { isAirGapped } = await import('../egress-policy');
    expect(isAirGapped()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Path 1: right-click "Search the web for ..."
// ---------------------------------------------------------------------------

function fakeWindow() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const contents = {
    on(channel: string, fn: (...args: unknown[]) => void) {
      const list = listeners.get(channel) ?? [];
      list.push(fn);
      listeners.set(channel, list);
    },
    removeAllListeners(channel: string) {
      listeners.delete(channel);
    },
    replaceMisspelling: vi.fn(),
    copyImageAt: vi.fn(),
    inspectElement: vi.fn(),
    session: { addWordToSpellCheckerDictionary: vi.fn() },
  };
  return {
    win: { webContents: contents } as never,
    rightClickWithSelection(text: string) {
      for (const fn of listeners.get('context-menu') ?? []) {
        fn({}, {
          selectionText: text,
          isEditable: false,
          linkURL: '',
          srcURL: '',
          mediaType: 'none',
          misspelledWord: '',
          dictionarySuggestions: [],
          editFlags: {},
          x: 0,
          y: 0,
        });
      }
    },
  };
}

function lastMenuLabels(): string[] {
  const template = h.state.menus[h.state.menus.length - 1] ?? [];
  return template.map((item) => String(item.label ?? item.role ?? item.type ?? ''));
}

describe('context menu web search (P0-96 path 1)', () => {
  it('offers the search item at UNCLASSIFIED and egresses when clicked', async () => {
    h.state.prefs.set('rigrun.prefs.classification', ClassificationLevel.UNCLASSIFIED);
    const { attachContextMenu } = await import('../context-menu');
    const { win, rightClickWithSelection } = fakeWindow();
    attachContextMenu(win);
    rightClickWithSelection('nuclear submarine hull tolerances');

    const template = h.state.menus[0];
    const searchItem = template.find((i) => String(i.label ?? '').startsWith('Search the web'));
    expect(searchItem, `menu was: ${lastMenuLabels().join(' | ')}`).toBeTruthy();

    (searchItem!.click as () => void)();
    expect(h.state.opened).toHaveLength(1);
    expect(h.state.opened[0]).toContain('duckduckgo.com');
  });

  it('does NOT offer the search item at CUI', async () => {
    h.state.prefs.set('rigrun.prefs.classification', ClassificationLevel.CUI);
    const { attachContextMenu } = await import('../context-menu');
    const { win, rightClickWithSelection } = fakeWindow();
    attachContextMenu(win);
    rightClickWithSelection('nuclear submarine hull tolerances');

    const labels = lastMenuLabels();
    expect(
      labels.some((l) => l.startsWith('Search the web')),
      `a CUI selection could still be searched: ${labels.join(' | ')}`,
    ).toBe(false);
    expect(labels.some((l) => l.startsWith('Web search blocked'))).toBe(true);
    expect(h.state.opened).toEqual([]);
  });

  it('does NOT offer the search item in air-gapped mode', async () => {
    process.env.RIGRUN_OFFLINE = '1';
    const { attachContextMenu } = await import('../context-menu');
    const { win, rightClickWithSelection } = fakeWindow();
    attachContextMenu(win);
    rightClickWithSelection('anything at all');

    const labels = lastMenuLabels();
    expect(labels.some((l) => l.startsWith('Search the web'))).toBe(false);
    expect(labels.some((l) => l.includes('air-gapped'))).toBe(true);
  });

  it('re-checks at click time, so a policy change under a popped menu is caught', async () => {
    h.state.prefs.set('rigrun.prefs.classification', ClassificationLevel.UNCLASSIFIED);
    const { attachContextMenu } = await import('../context-menu');
    const { win, rightClickWithSelection } = fakeWindow();
    attachContextMenu(win);
    rightClickWithSelection('some selected text');

    const searchItem = h.state.menus[0].find((i) =>
      String(i.label ?? '').startsWith('Search the web'),
    );
    // The user raises the classification while the menu is open.
    h.state.prefs.set('rigrun.prefs.classification', ClassificationLevel.CUI);
    (searchItem!.click as () => void)();

    expect(h.state.opened).toEqual([]);
  });

  it('still offers Copy and Select All when web search is blocked', async () => {
    h.state.prefs.set('rigrun.prefs.classification', ClassificationLevel.CUI);
    const { attachContextMenu } = await import('../context-menu');
    const { win, rightClickWithSelection } = fakeWindow();
    attachContextMenu(win);
    rightClickWithSelection('text');

    const labels = lastMenuLabels();
    expect(labels).toContain('copy');
    expect(labels).toContain('selectAll');
  });
});

describe('egress-policy server air-gap posture (B38)', () => {
  it('tracks air_gapped reported by GET /health when no env flag is set', async () => {
    const mod = await import('../egress-policy');
    expect(mod.airGapKnown()).toBe(false);
    expect(mod.isAirGapped()).toBe(false);

    mod.recordServerAirGapped({ air_gapped: true });
    expect(mod.airGapKnown()).toBe(true);
    expect(mod.isAirGapped()).toBe(true);

    mod.recordServerAirGapped({ air_gapped: false });
    expect(mod.airGapKnown()).toBe(true);
    expect(mod.isAirGapped()).toBe(false);
  });
});

