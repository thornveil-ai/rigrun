// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-283 — the + menu claimed keyboard support and never had it
//
// THREE DEFECTS, MEASURED BEFORE ANY OF THEM WAS FIXED:
//
//   1. NOTHING EVER FOCUSED THE MENU. `onKeyDown` sat on the portalled menu
//      div, which had no `tabIndex` and was never focused. The + button keeps
//      focus when it opens the menu, and it is not inside the portal, so its
//      keydown never reached the handler. Every arrow key went to the window.
//      This is [[P0-270]]/[[P3-435]]'s mechanism a third time.
//
//   2. `ITEM_COUNT` WAS HARDCODED TO 7, AND THE SHIPPED MENU HAS 8. Counted
//      from the real call site in `rich-input-container.tsx`, which supplies
//      `onToggleBuild`, `onToggleImageGen` and `onToggleCodeMode`: Add files,
//      Build, Research, Web search, Tools, Image Gen, Code Mode, Use style.
//      Build carried a literal `focused={false}` and had no index at all, so
//      it was unreachable by keyboard even once the arrows worked. The row
//      said the count "is right only while the menu has exactly seven items";
//      it was never right, because the menu never had seven.
//
//   3. `focused` WAS A PAINT, NOT A FOCUS. The highlight was a background
//      colour on a row that did not hold DOM focus, so Enter could never
//      activate the highlighted item — there was no Enter branch, and the
//      browser's own Enter went to whatever really held focus.
//
// The fix is the pattern [[P3-448]] landed on `conversation-context-menu.tsx`:
// real DOM focus, a roving tabindex, restore-to-invoker only when nothing
// else claimed focus, and an item list READ FROM THE DOM so there is no count
// to get wrong. These tests drive focus and keys the way a user does — they
// never dispatch a synthetic keydown at the menu div, because doing that is
// what hid defect 1 for the component's whole life.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ToggleMenu } from '../toggle-menu';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

type Overrides = Partial<React.ComponentProps<typeof ToggleMenu>>;

/**
 * The menu exactly as `rich-input-container.tsx` mounts it: Build, Image Gen
 * and Code Mode all supplied. Anything less is a configuration no user has.
 */
function renderMenu(overrides: Overrides = {}) {
  const onClose = vi.fn();
  const props = {
    anchorRect: new DOMRect(0, 0, 200, 40),
    onFileUpload: vi.fn(),
    webSearchEnabled: false,
    onToggleWebSearch: vi.fn(),
    researchMode: false,
    onToggleResearch: vi.fn(),
    buildMode: false,
    onToggleBuild: vi.fn(),
    toolsEnabled: false,
    onToggleTools: vi.fn(),
    imageGenEnabled: false,
    onToggleImageGen: vi.fn(),
    codeModeEnabled: false,
    onToggleCodeMode: vi.fn(),
    stylePresetId: 'normal',
    onSelectStyle: vi.fn(),
    onClose,
    ...overrides,
  } as React.ComponentProps<typeof ToggleMenu>;
  const view = render(<ToggleMenu {...props} />);
  return { ...view, props, onClose };
}

/** Every top-level row, in visual order, as the user meets them. */
function rootItems(): HTMLElement[] {
  const menu = screen.getByRole('menu', { name: 'Toggle menu' });
  return Array.from(
    menu.querySelectorAll<HTMLElement>('[data-menu-item="root"]'),
  );
}

function activeLabel(): string {
  const el = document.activeElement;
  if (!el || el === document.body) return '<body>';
  return (el.textContent ?? '').trim().split('\n')[0];
}

describe('P0-283 (1) — the menu takes focus when it opens', () => {
  it('focus is inside the menu, on the first row', () => {
    // Defect 1. Before the fix `document.activeElement` was <body> and every
    // key the user pressed went to the window handlers instead.
    renderMenu();
    const menu = screen.getByRole('menu', { name: 'Toggle menu' });
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(activeLabel()).toBe('Add files or photos');
  });

  it('pulls focus back in when a re-render drops it on <body>', async () => {
    // A SEPARATE GUARD FROM "focus on open", and it was NOT falsifiable until
    // this test existed — removing the post-render rescue left all the other
    // assertions green, which is the shape of a line nobody can prove is
    // load-bearing. Recorded rather than deleted because it guards a real
    // state: React replaces these buttons whenever a submenu toggles or the
    // custom-style list arrives, and a dropped focus lands on <body> — which
    // `use-keyboard-navigation.ts` treats as an OWNER, so the sidebar starts
    // answering arrows again while a menu is visibly open.
    const view = renderMenu();
    const menu = screen.getByRole('menu', { name: 'Toggle menu' });
    expect(menu.contains(document.activeElement)).toBe(true);

    // Simulate the node going away underneath focus.
    act(() => {
      (document.activeElement as HTMLElement).blur();
    });
    expect(document.activeElement).toBe(document.body);

    // Any re-render is the rescue's trigger.
    await act(async () => {
      view.rerender(<ToggleMenu {...view.props} researchMode />);
    });
    expect(menu.contains(document.activeElement)).toBe(true);
  });

  it('focus goes back to the invoker on close, and only if nothing took it', async () => {
    // Both halves matter, and they fail differently — see the comment in
    // conversation-context-menu.tsx. Losing focus to <body> hands the sidebar
    // the keyboard back with no visible reason.
    const invoker = document.createElement('button');
    invoker.textContent = 'plus';
    document.body.appendChild(invoker);
    invoker.focus();
    expect(document.activeElement).toBe(invoker);

    const view = renderMenu();
    expect(document.activeElement).not.toBe(invoker);

    await act(async () => {
      view.unmount();
    });
    expect(document.activeElement).toBe(invoker);
    invoker.remove();
  });
});

describe('P0-283 (2) — the item list is read from the DOM, not counted by hand', () => {
  it('the shipped configuration has EIGHT rows, not the seven that were hardcoded', () => {
    renderMenu();
    expect(rootItems().map((el) => (el.textContent ?? '').trim().split('\n')[0])).toEqual([
      'Add files or photos',
      'Build (agentic)',
      'Research',
      'Web search',
      'Tools',
      'Image Gen',
      'Code Mode',
      'Use style',
    ]);
  });

  it('ArrowDown visits every row and wraps — including Build, which had no index', async () => {
    const user = userEvent.setup();
    renderMenu();

    const seen = [activeLabel()];
    for (let i = 0; i < 8; i++) {
      await user.keyboard('{ArrowDown}');
      seen.push(activeLabel());
    }

    expect(seen).toEqual([
      'Add files or photos',
      'Build (agentic)',
      'Research',
      'Web search',
      'Tools',
      'Image Gen',
      'Code Mode',
      'Use style',
      // wrapped
      'Add files or photos',
    ]);
  });

  it('a row that only sometimes renders changes the cycle, with nothing to update', async () => {
    // The hardcoded count's real failure mode. `folders` adds a ninth row that
    // no index was ever assigned to; the DOM query picks it up for free.
    const user = userEvent.setup();
    renderMenu({
      folders: [{ id: 'f1', name: 'Receipts' }],
      onAddToFolder: vi.fn(),
    });

    expect(rootItems()).toHaveLength(9);
    await user.keyboard('{ArrowDown}');
    expect(activeLabel()).toBe('Add to folder');
  });

  it('ArrowUp from the first row wraps to the last', async () => {
    const user = userEvent.setup();
    renderMenu();
    await user.keyboard('{ArrowUp}');
    expect(activeLabel()).toBe('Use style');
  });

  it('Home and End go to the ends', async () => {
    const user = userEvent.setup();
    renderMenu();
    await user.keyboard('{End}');
    expect(activeLabel()).toBe('Use style');
    await user.keyboard('{Home}');
    expect(activeLabel()).toBe('Add files or photos');
  });

  it('exactly one row is in the tab order at a time', async () => {
    const user = userEvent.setup();
    renderMenu();
    const tabbable = () => rootItems().filter((el) => el.tabIndex === 0);
    expect(tabbable()).toHaveLength(1);
    expect(tabbable()[0]).toBe(document.activeElement);
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(tabbable()).toHaveLength(1);
    expect(tabbable()[0]).toBe(document.activeElement);
  });
});

describe('P0-283 (3) — the highlight is focus, so Enter activates it', () => {
  it('Enter on the focused checkbox row toggles THAT row', async () => {
    // Defect 3. `focused` was a background colour; there was no Enter branch
    // at all, so the highlighted row could never be activated by keyboard.
    const user = userEvent.setup();
    const onToggleTools = vi.fn();
    const { onClose } = renderMenu({ onToggleTools });

    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(activeLabel()).toBe('Tools');

    await user.keyboard('{Enter}');
    expect(onToggleTools).toHaveBeenCalledWith(true);
    expect(onClose).toHaveBeenCalled();
  });

  it('Space activates too, because these are real buttons', async () => {
    const user = userEvent.setup();
    const onToggleResearch = vi.fn();
    renderMenu({ onToggleResearch });

    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(activeLabel()).toBe('Research');
    await user.keyboard(' ');
    expect(onToggleResearch).toHaveBeenCalledWith(true);
  });

  it('a disabled row is skipped rather than focused into a dead end', async () => {
    const user = userEvent.setup();
    const onToggleBuild = vi.fn();
    renderMenu({
      onToggleBuild,
      buildBlockedNote: 'Needs three distinct models.',
    });

    await user.keyboard('{ArrowDown}');
    // Build is disabled by policy, so the cycle steps past it.
    expect(activeLabel()).toBe('Research');
    expect(onToggleBuild).not.toHaveBeenCalled();
  });
});

describe('P0-283 (4) — the submenus are valid ARIA', () => {
  it('a submenu is not a bare child of the outer role="menu"', async () => {
    const user = userEvent.setup();
    renderMenu();

    await user.keyboard('{End}');
    expect(activeLabel()).toBe('Use style');
    await user.keyboard('{Enter}');

    const submenu = screen.getByRole('menu', { name: 'Use style' });
    // The wrapper between the outer menu and the submenu must be transparent
    // to assistive tech: a `menu` may contain only menuitem-ish children,
    // `group`, `separator` or `none`.
    const wrapper = submenu.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper?.getAttribute('role')).toBe('none');

    // And the trigger owns it, which is what makes the relationship
    // discoverable at all.
    const trigger = rootItems().find((el) =>
      (el.textContent ?? '').includes('Use style'),
    );
    expect(trigger?.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(trigger?.getAttribute('aria-controls')).toBe(submenu.id);
    expect(submenu.id).toBeTruthy();
  });

  it('the SECOND submenu is restructured too, not just the one the test happened to open', async () => {
    // The sweep-the-class lesson arriving inside a single component. The first
    // version of this file only opened "Use style", and removing `role="none"`
    // from the "Add to folder" wrapper left every assertion green — a fix that
    // was half-applied and fully believed. Both wrappers, both asserted.
    const user = userEvent.setup();
    renderMenu({ folders: [{ id: 'f1', name: 'Receipts' }], onAddToFolder: vi.fn() });

    await user.keyboard('{ArrowDown}');
    expect(activeLabel()).toBe('Add to folder');
    await user.keyboard('{Enter}');

    const submenu = screen.getByRole('menu', { name: 'Add to folder' });
    expect(submenu.parentElement?.getAttribute('role')).toBe('none');
    const trigger = rootItems().find((el) =>
      (el.textContent ?? '').includes('Add to folder'),
    );
    expect(trigger?.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(trigger?.getAttribute('aria-controls')).toBe(submenu.id);
  });

  it('arrows move inside the open submenu, not behind it', async () => {
    const user = userEvent.setup();
    renderMenu();

    await user.keyboard('{End}{Enter}');
    const submenu = screen.getByRole('menu', { name: 'Use style' });
    expect(submenu.contains(document.activeElement)).toBe(true);

    const before = document.activeElement;
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).not.toBe(before);
    expect(submenu.contains(document.activeElement)).toBe(true);
  });

  it('Escape closes the submenu first and returns focus to its trigger', async () => {
    const user = userEvent.setup();
    const { onClose } = renderMenu();

    await user.keyboard('{End}{Enter}');
    expect(screen.queryByRole('menu', { name: 'Use style' })).not.toBeNull();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Use style' })).toBeNull();
    // The menu itself is still open — one Escape, one layer.
    expect(onClose).not.toHaveBeenCalled();
    expect(activeLabel()).toBe('Use style');
  });
});
