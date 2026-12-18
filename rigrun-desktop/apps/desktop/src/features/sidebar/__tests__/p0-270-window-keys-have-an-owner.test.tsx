// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-270 — a window-level key handler checks who owns the key.
 *
 * THE ROW, and what measuring it changed.
 *
 * `use-keyboard-navigation.ts` is a WINDOW keydown listener. Its `s` (toggle
 * pin) and `Delete`/`Backspace` branches were gated only on
 * `focusedIndex >= 0`, which says which row the sidebar has SELECTED and
 * nothing about who is holding the keyboard. So with a conversation selected,
 * `s` pressed anywhere outside an <input> toggled a pin, and `s` typed into a
 * native <select> no longer jumped to the first option starting with s.
 *
 * THREE THINGS THE BRIEF GOT WRONG, all checked before writing the fix:
 *
 *  1. "`Delete`/`Backspace` is destructive, so the fix may be 'require the
 *     owner AND confirm'." A confirmation already exists TWICE: the two-press
 *     window in the handler itself (F-65), and `sidebar.tsx:428` routing
 *     `onDelete` into `useUndoDelete`'s soft delete, which raises an undo
 *     toast. Ownership was the only missing half. What IS still missing is
 *     recorded in the source: the two-press window is invisible, because
 *     `pendingDeleteId` never leaves the hook.
 *
 *  2. "`conversation-context-menu.tsx` has no Escape-to-close." It had Escape.
 *     What it had was a bare `document` keydown listener that `preventDefault`ed
 *     EVERY Escape it saw — the pattern the modal-layer registry exists to
 *     retire — and no focus restore. It now uses `useModalEscape`.
 *
 *  3. THE BIG ONE. "P3-435's fix stops the sidebar stealing the menu's keys."
 *     It does not, and this file proves it. The menu opens from a button that
 *     lives INSIDE the `role="option"` conversation row, clicking a button
 *     focuses it, and the sidebar's predicate walks up from the button with
 *     `closest()` and finds the ROW. So the ownership check returned TRUE with
 *     the menu open. P3-435 fixed only the case where focus was already inside
 *     the menu, and nothing in the product ever put it there. The fix is in the
 *     MENU — it takes focus on open and registers a modal layer — not in the
 *     predicate.
 *
 * WHAT THESE ASSERTIONS CAN AND CANNOT PROVE.
 * jsdom implements neither `<select>` type-ahead nor button activation, so
 * "the select jumped to 'salmon'" would pass for the wrong reason in both
 * directions — the trap documented in p3-97 and p0-246. These assert
 * `event.defaultPrevented` and the observable side effect (`onTogglePin` /
 * `onDelete` called, `focusedIndex` moved), which are the things the handler
 * actually controls.
 */

import React, { useState } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';

const setActiveConversationMock = vi.fn(async () => {});

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: Object.assign(
    (selector: (s: unknown) => unknown) =>
      selector({
        setActiveConversation: setActiveConversationMock,
        createConversation: vi.fn(async () => ({})),
      }),
    {
      getState: () => ({
        setActiveConversation: setActiveConversationMock,
        createConversation: vi.fn(async () => ({})),
      }),
    },
  ),
}));

vi.mock('@/lib/use-translation', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ session: { role: 'admin', userId: 'u1' } }),
}));

vi.mock('../folderStore', () => ({
  useFolderStore: (selector: (s: unknown) => unknown) => selector({ folders: [] }),
}));

vi.mock('@/stores/projectStore', () => ({
  useProjectStore: Object.assign(
    (selector: (s: unknown) => unknown) =>
      selector({ projects: new Map(), fetchProjects: async () => {} }),
    { getState: () => ({ activeProjectId: null }) },
  ),
}));

import { useKeyboardNavigation } from '@/features/sidebar/use-keyboard-navigation';
import { ConversationContextMenu } from '@/features/sidebar/conversation-context-menu';
import { useSidebarStore } from '@/stores/sidebarStore';
import { __resetModalLayersForTest, isModalOpen } from '@/hooks/use-modal-layer';

const CONVERSATION_IDS = ['conv-a', 'conv-b', 'conv-c'];

const onTogglePin = vi.fn();
const onDelete = vi.fn();

function GlobalNav() {
  useKeyboardNavigation({
    totalItems: CONVERSATION_IDS.length,
    conversationIds: CONVERSATION_IDS,
    onOpenCommandPalette: () => {},
    onDelete,
    onTogglePin,
  });
  return null;
}

/**
 * The real shape of `conversation-item.tsx`: a `role="option"` row with
 * `data-conversation-id`, containing the three-dot button that opens the menu.
 * The nesting is the whole point — `closest()` walks through it.
 */
function RowWithMenuTrigger({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div role="option" aria-selected={false} tabIndex={-1} data-conversation-id={id}>
        <button
          type="button"
          data-testid={`more-${id}`}
          aria-label="Conversation actions"
          onClick={() => setOpen(true)}
        />
      </div>
      {open && (
        <ConversationContextMenu
          conversationId={id}
          isPinned={false}
          isArchived={false}
          position={{ x: 10, y: 10 }}
          onAction={() => {}}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function press(el: Element, key: string) {
  const ev = new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true });
  act(() => {
    el.dispatchEvent(ev);
  });
  return ev;
}

beforeEach(() => {
  setActiveConversationMock.mockClear();
  onTogglePin.mockClear();
  onDelete.mockClear();
  __resetModalLayersForTest();
  useSidebarStore.setState({ focusedIndex: -1 });
});
afterEach(() => cleanup());

// ---------------------------------------------------------------------------
// 1. The two branches the row names.
// ---------------------------------------------------------------------------

describe('P0-270 — `s` and Delete are only claimed by their owner', () => {
  it('`s` typed into a focused <select> is not cancelled and toggles no pin', () => {
    render(
      <>
        <GlobalNav />
        <select data-testid="sort" defaultValue="a">
          <option value="a">alpha</option>
          <option value="s">salmon</option>
        </select>
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 0 });
    });
    const select = document.querySelector<HTMLSelectElement>('[data-testid="sort"]')!;
    select.focus();
    expect(document.activeElement).toBe(select);

    // Measured in Chromium: uncancelled, `s` jumps the select to "salmon".
    // jsdom cannot show that, so the cancel flag is the causal assertion.
    const ev = press(select, 's');
    expect(ev.defaultPrevented).toBe(false);
    expect(onTogglePin).not.toHaveBeenCalled();
  });

  it('`s` pressed on a button elsewhere in the app toggles no pin', () => {
    render(
      <>
        <GlobalNav />
        <button type="button" data-testid="send" />
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 1 });
    });
    const btn = document.querySelector<HTMLElement>('[data-testid="send"]')!;
    btn.focus();

    expect(press(btn, 's').defaultPrevented).toBe(false);
    expect(onTogglePin).not.toHaveBeenCalled();
  });

  it('Delete pressed twice on a focused button deletes nothing', () => {
    // The destructive branch. Two presses inside the 2s window is the whole
    // confirmation the handler has, so without an ownership check a user
    // pressing Delete twice anywhere would lose a conversation.
    render(
      <>
        <GlobalNav />
        <button type="button" data-testid="send" />
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 0 });
    });
    const btn = document.querySelector<HTMLElement>('[data-testid="send"]')!;
    btn.focus();

    expect(press(btn, 'Delete').defaultPrevented).toBe(false);
    expect(press(btn, 'Delete').defaultPrevented).toBe(false);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('Backspace pressed twice on a focused button deletes nothing', () => {
    render(
      <>
        <GlobalNav />
        <button type="button" data-testid="send" />
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 0 });
    });
    const btn = document.querySelector<HTMLElement>('[data-testid="send"]')!;
    btn.focus();

    press(btn, 'Backspace');
    press(btn, 'Backspace');
    expect(onDelete).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // The feature this must NOT delete.
  // -------------------------------------------------------------------------

  it('`s` with nothing else focused still toggles the pin', () => {
    render(<GlobalNav />);
    act(() => {
      useSidebarStore.setState({ focusedIndex: 2 });
    });
    expect(document.activeElement).toBe(document.body);

    const ev = press(document.body, 's');
    expect(ev.defaultPrevented).toBe(true);
    expect(onTogglePin).toHaveBeenCalledWith('conv-c');
  });

  it('Delete twice with nothing else focused still deletes', () => {
    render(<GlobalNav />);
    act(() => {
      useSidebarStore.setState({ focusedIndex: 0 });
    });

    press(document.body, 'Delete');
    expect(onDelete).not.toHaveBeenCalled(); // first press arms only
    press(document.body, 'Delete');
    expect(onDelete).toHaveBeenCalledWith('conv-a');
  });

  it('`s` on a focused conversation row still toggles the pin', () => {
    render(
      <>
        <GlobalNav />
        <div role="option" aria-selected={false} tabIndex={-1} data-conversation-id="conv-a" />
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 0 });
    });
    const row = document.querySelector<HTMLElement>('[data-conversation-id="conv-a"]')!;
    row.focus();

    expect(press(row, 's').defaultPrevented).toBe(true);
    expect(onTogglePin).toHaveBeenCalledWith('conv-a');
  });
});

// ---------------------------------------------------------------------------
// 2. The live defect P3-435 did not actually fix.
// ---------------------------------------------------------------------------

describe('P0-270 — an open context menu really does own the keyboard', () => {
  function openMenu(): HTMLElement {
    render(
      <>
        <GlobalNav />
        <RowWithMenuTrigger id="conv-a" />
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 0 });
    });
    const trigger = document.querySelector<HTMLElement>('[data-testid="more-conv-a"]')!;
    // Click the way a browser does: the button takes focus, then the handler
    // runs. This is the state P3-435 never considered.
    act(() => {
      trigger.focus();
      trigger.click();
    });
    return trigger;
  }

  it('opening the menu moves real focus into it, off the row', () => {
    // THE LOAD-BEARING ASSERTION. Without it `document.activeElement` is the
    // three-dot button, which `closest('[role="option"][data-conversation-id]')`
    // resolves to the row — so the sidebar owned every key with the menu open.
    openMenu();
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu).toBeTruthy();
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(document.activeElement!.getAttribute('role')).toBe('menuitem');
  });

  it('ArrowDown with the menu open does not move the list behind it', () => {
    // Ordered so the PRE-FIX failure lands on the defect itself. The key is
    // dispatched from wherever focus really is — with the fix reverted that is
    // the three-dot button inside the row, which is exactly how the sidebar
    // claimed the key — and `focusedIndex` is asserted before anything about
    // where focus ought to be.
    openMenu();
    const before = useSidebarStore.getState().focusedIndex;

    press(document.activeElement!, 'ArrowDown');

    expect(useSidebarStore.getState().focusedIndex).toBe(before);
  });

  it('ArrowDown with the menu open moves focus WITHIN the menu', () => {
    openMenu();
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.length).toBeGreaterThan(1);
    expect(document.activeElement).toBe(items[0]);

    press(document.activeElement!, 'ArrowDown');

    expect(document.activeElement).toBe(items[1]);
  });

  it('`s` with the menu open toggles no pin, and Delete deletes nothing', () => {
    openMenu();
    press(document.activeElement!, 's');
    press(document.activeElement!, 'Delete');
    press(document.activeElement!, 'Delete');
    expect(onTogglePin).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('the menu registers a modal layer while it is open, and releases it', () => {
    // The second, independent guard. Focus can be lost to any number of
    // things; `isModalOpen()` is checked by every window handler in the app.
    expect(isModalOpen()).toBe(false);
    openMenu();
    expect(isModalOpen()).toBe(true);
    press(document.activeElement!, 'Escape');
    expect(isModalOpen()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. The `role="menu"` claim, honoured.
// ---------------------------------------------------------------------------

describe('P0-270 — the context menu is operable from the keyboard', () => {
  function renderMenu(onClose = vi.fn()) {
    render(
      <ConversationContextMenu
        conversationId="conv-a"
        isPinned={false}
        isArchived={false}
        position={{ x: 10, y: 10 }}
        onAction={() => {}}
        onClose={onClose}
      />,
    );
    return {
      onClose,
      items: () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')),
    };
  }

  it('ArrowUp from the first item wraps to the last, and ArrowDown wraps back', () => {
    const { items } = renderMenu();
    const all = items();
    expect(document.activeElement).toBe(all[0]);

    press(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(all[all.length - 1]);

    press(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(all[0]);
  });

  it('Home and End jump to the ends', () => {
    const { items } = renderMenu();
    const all = items();
    press(document.activeElement!, 'End');
    expect(document.activeElement).toBe(all[all.length - 1]);
    press(document.activeElement!, 'Home');
    expect(document.activeElement).toBe(all[0]);
  });

  it('exactly one item is in the tab order, and it is the focused one', () => {
    const { items } = renderMenu();
    const all = items();
    const inOrder = () => all.filter((i) => i.tabIndex === 0);
    expect(inOrder()).toEqual([all[0]]);

    press(document.activeElement!, 'ArrowDown');
    expect(inOrder()).toEqual([all[1]]);
  });

  it('Tab dismisses rather than escaping into nothing', () => {
    // The menu is portalled to the END of <body>, so an uncancelled Tab leaves
    // an open menu with focus on browser chrome — and a menu with no focus
    // owner is the defect at the top of this file, one step removed.
    const { onClose } = renderMenu();
    const ev = press(document.activeElement!, 'Tab');
    expect(ev.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalled();
  });

  it('Escape closes the menu', () => {
    const { onClose } = renderMenu();
    press(document.activeElement!, 'Escape');
    expect(onClose).toHaveBeenCalled();
  });

  it('closing the menu puts focus back on whatever opened it', () => {
    render(
      <>
        <GlobalNav />
        <RowWithMenuTrigger id="conv-a" />
      </>,
    );
    const trigger = document.querySelector<HTMLElement>('[data-testid="more-conv-a"]')!;
    act(() => {
      trigger.focus();
      trigger.click();
    });
    expect(document.activeElement).not.toBe(trigger);

    press(document.activeElement!, 'Escape');

    expect(document.activeElement).toBe(trigger);
  });
});
