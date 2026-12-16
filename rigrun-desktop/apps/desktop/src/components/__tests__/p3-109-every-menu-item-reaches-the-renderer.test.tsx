// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-109 -- "nine triggers, zero listeners".
//
// `menu.ts`, `tray.ts` and `deeplink.ts` send `deeplink:navigate`; `menu.ts`
// also sends `menu:toggleSidebar`. The preload exposes both as
// `window.rigrun.onDeepLink` and `window.rigrun.menu.onToggleSidebar`, and
// NOTHING IN THE RENDERER SUBSCRIBED TO EITHER. Every item on the File menu,
// the View menu, Help > About, the tray's New Chat and the whole `rigrun://`
// protocol sent into the void.
//
// WHY THE STRUCTURAL HALF IS NOT ENOUGH ON ITS OWN, AND WHY IT IS STILL HERE
// -------------------------------------------------------------------------
// A grep proves a NAME. The behavioural cases below drive the real component
// against the real stores, so replacing a handler body with `{}` fails them.
// The structural case is about a different property -- that no path a main
// process can SEND is missing from the renderer's tables -- which behaviour
// cannot check, because a path nobody routes is a path no case thinks to fire.
// It reads the three main-process files as TEXT deliberately, and says so.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MenuNavigation } from '../menu-navigation';
import { useSidebarStore } from '@/stores/sidebarStore';

const startNewConversation = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@/lib/new-conversation', () => ({ startNewConversation }));

// apps/desktop/src/components/__tests__ -> rigrun-desktop
const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
);

type DeepLink = { path: string; params: Record<string, string> };

function installBridge() {
  let fireDeepLink: (d: DeepLink) => void = () => {};
  let fireToggle: () => void = () => {};
  const offDeepLink = vi.fn();
  const offToggle = vi.fn();
  (window as unknown as { rigrun: unknown }).rigrun = {
    onDeepLink: (cb: (d: DeepLink) => void) => {
      fireDeepLink = cb;
      return offDeepLink;
    },
    menu: {
      onToggleSidebar: (cb: () => void) => {
        fireToggle = cb;
        return offToggle;
      },
    },
  };
  return {
    deepLink: (p: string) => fireDeepLink({ path: p, params: {} }),
    toggle: () => fireToggle(),
    offDeepLink,
    offToggle,
  };
}

beforeEach(() => {
  startNewConversation.mockClear();
  useSidebarStore.setState({ isCollapsed: false, settingsOpen: false, settingsTab: 'general' });
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).rigrun;
  vi.restoreAllMocks();
});

describe('P3-109: every menu and tray item reaches the renderer', () => {
  it('File > New Chat / Tray > New Chat starts a conversation', async () => {
    const bridge = installBridge();
    render(<MenuNavigation />);

    await act(async () => {
      bridge.deepLink('/chat/new');
    });

    expect(
      startNewConversation,
      'File > New Chat (Ctrl+N) sent `deeplink:navigate` and nothing acted on it',
    ).toHaveBeenCalledTimes(1);
  });

  it('File > Settings opens the settings dialog', async () => {
    const bridge = installBridge();
    render(<MenuNavigation />);

    await act(async () => {
      bridge.deepLink('/settings');
    });

    expect(useSidebarStore.getState().settingsOpen).toBe(true);
  });

  it('Help > About opens the settings dialog on the About tab', async () => {
    const bridge = installBridge();
    render(<MenuNavigation />);

    await act(async () => {
      bridge.deepLink('/about');
    });

    expect(useSidebarStore.getState().settingsOpen).toBe(true);
    expect(useSidebarStore.getState().settingsTab).toBe('about');
  });

  it('View > Toggle Sidebar collapses and expands it', async () => {
    const bridge = installBridge();
    render(<MenuNavigation />);

    await act(async () => {
      bridge.toggle();
    });
    expect(useSidebarStore.getState().isCollapsed).toBe(true);

    await act(async () => {
      bridge.toggle();
    });
    expect(useSidebarStore.getState().isCollapsed).toBe(false);
  });

  it('File > Export Chat reaches the component that owns the dialog', async () => {
    const bridge = installBridge();
    render(<MenuNavigation />);

    const seen = vi.fn();
    window.addEventListener('rigrun:export-conversation', seen);
    try {
      await act(async () => {
        bridge.deepLink('/chat/export');
      });
      expect(seen).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('rigrun:export-conversation', seen);
    }
  });

  it('leaves /auth/callback alone -- OAuth is a deliberate zero-caller bridge (P0-206)', async () => {
    const bridge = installBridge();
    render(<MenuNavigation />);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await act(async () => {
      bridge.deepLink('/auth/callback');
    });

    // Not routed, and not reported as unrouted either: it is handled by being
    // deliberately ignored, so a future reader is not told to wire it.
    expect(startNewConversation).not.toHaveBeenCalled();
    expect(useSidebarStore.getState().settingsOpen).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('unsubscribes from both channels on unmount', async () => {
    const bridge = installBridge();
    const view = render(<MenuNavigation />);
    view.unmount();
    expect(bridge.offDeepLink).toHaveBeenCalledTimes(1);
    expect(bridge.offToggle).toHaveBeenCalledTimes(1);
  });

  it('renders nothing and survives a browser build with no bridge', () => {
    delete (window as unknown as Record<string, unknown>).rigrun;
    const view = render(<MenuNavigation />);
    expect(view.container.innerHTML).toBe('');
  });
});

describe('P3-109: no main-process trigger is left without a destination', () => {
  // THIS CASE READS SOURCE, and that is the right instrument for its subject:
  // the question is which STRING LITERALS three main-process files can send,
  // which is a property of the text. It cannot see whether a handler does
  // anything -- the behavioural cases above are what cover that.
  const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  function sentPaths(): string[] {
    const out = new Set<string>();
    for (const rel of ['electron/main/menu.ts', 'electron/main/tray.ts']) {
      const src = read(rel);
      // Only the send call itself, so a path named in a comment is not counted.
      const re = /webContents\.send\(\s*'deeplink:navigate'\s*,\s*\{\s*path:\s*'([^']+)'/g;
      for (const m of src.matchAll(re)) out.add(m[1]);
    }
    return [...out];
  }

  function allowedRoutes(): string[] {
    const src = read('electron/main/deeplink.ts');
    const block = src.slice(src.indexOf('ALLOWED_ROUTES'), src.indexOf(']);'));
    // Strip comment lines first, so a route named in the note explaining its
    // REMOVAL is not read back as a member of the list.
    const code = block
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    return [...code.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  }

  function renderRoutes(): Set<string> {
    const src = read('apps/desktop/src/components/menu-navigation.tsx');
    const out = new Set<string>();
    const settings = src.slice(
      src.indexOf('SETTINGS_ROUTES'),
      src.indexOf('NO_OP_ROUTES'),
    );
    for (const m of settings.matchAll(/'(\/[^']*)':/g)) out.add(m[1]);
    const noop = src.slice(src.indexOf('NO_OP_ROUTES'));
    const noopLiteral = noop.slice(noop.indexOf('['), noop.indexOf(']'));
    for (const m of noopLiteral.matchAll(/'(\/[^']*)'/g)) out.add(m[1]);
    // Handled by an explicit branch rather than a table.
    out.add('/chat/new');
    out.add('/chat/export');
    out.add('/auth/callback');
    return out;
  }

  it('every path menu.ts and tray.ts send has a renderer destination', () => {
    const handled = renderRoutes();
    const orphans = sentPaths().filter((p) => !handled.has(p));
    expect(
      orphans,
      `These menu/tray items send a path the renderer does not handle:\n` +
        orphans.map((o) => `  ${o}`).join('\n') +
        `\n\nWire it in menu-navigation.tsx, or remove the menu item. A trigger ` +
        `with no listener is P3-109 recurring.`,
    ).toEqual([]);
  });

  it('every rigrun:// route deeplink.ts allows has a renderer destination', () => {
    const handled = renderRoutes();
    const orphans = allowedRoutes().filter((p) => !handled.has(p));
    expect(
      orphans,
      `deeplink.ts accepts these rigrun:// routes and the renderer does ` +
        `nothing with them:\n` +
        orphans.map((o) => `  ${o}`).join('\n'),
    ).toEqual([]);
  });

  it('menu.ts no longer binds Ctrl+F for a feature that does not exist', () => {
    const src = read('electron/main/menu.ts');
    expect(src).not.toContain("accelerator: 'Ctrl+F'");
  });

  it('menu.ts no longer opens docs.rigrun.dev', () => {
    const src = read('electron/main/menu.ts');
    expect(src).not.toContain('docs.rigrun.dev');
  });
});
