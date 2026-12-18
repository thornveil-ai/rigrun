// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P3-97 / P3-137 / P3-143 / P3-86(2) — ONE handler, four rows.
 *
 * All four rows report the same symptom in four different components: *Space
 * activates the control, Enter does nothing.* They were filed separately, twice
 * with the words "third instance of this pattern", and the shared cause is a
 * single line:
 *
 *     use-keyboard-navigation.ts, the `Enter` branch
 *       if (e.key === 'Enter') {
 *         e.preventDefault();          // <-- unconditional
 *         if (focusedIndex >= 0 && ...) { open the conversation }
 *
 * It is a WINDOW-level `keydown` listener, so it sees every Enter in the app,
 * and it cancels the event before the guard that decides whether the sidebar
 * wanted it. `useSidebarStore.focusedIndex` starts at -1, so on a fresh window
 * the handler cancels Enter and then does nothing at all.
 *
 * WHY IT LOOKS LIKE "SPACE WORKS, ENTER DOESN'T"
 * ----------------------------------------------
 * A native `<button>` is activated by the browser in two different places:
 * Enter synthesises the `click` from the **keydown** default action, Space from
 * the **keyup** default action. Cancelling keydown therefore removes Enter
 * activation and leaves Space untouched — exactly the asymmetry all four rows
 * measured, which is why it read as an accessibility bug in four components
 * rather than one global handler.
 *
 * WHAT THIS TEST ASSERTS, AND WHAT IT CANNOT
 * ------------------------------------------
 * jsdom does not implement keyboard activation of buttons — no `click` is
 * synthesised from Enter there, in fixed or broken code alike. So this file
 * cannot assert "the onClick ran"; asserting it would pass for the wrong
 * reason. It asserts the CAUSAL LINK instead: after the global handler has run,
 * `event.defaultPrevented` must be false, because that flag is the only thing
 * standing between the keypress and the browser's own activation. Reverting the
 * fix flips it to true in all four cases — verified in both directions.
 *
 * The fourth control (`sidebar-nav.tsx`) belongs to another lane this wave, so
 * it is NOT rendered here. It is pinned by reading that file's source and
 * asserting the property this fix depends on: its nav items are plain
 * `<button>` elements with an `onClick` and no key handler of their own, i.e.
 * they rely entirely on native Enter activation. If that ever stops being true
 * this test fails and says so, rather than silently certifying a control it no
 * longer describes.
 */

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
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

import { useKeyboardNavigation } from '@/features/sidebar/use-keyboard-navigation';
import { useSidebarStore } from '@/stores/sidebarStore';
import { __resetModalLayersForTest } from '@/hooks/use-modal-layer';

const CONVERSATION_IDS = ['conv-a', 'conv-b', 'conv-c'];

/** Mounts the real global handler exactly as `sidebar.tsx` does. */
function GlobalNav() {
  useKeyboardNavigation({
    totalItems: CONVERSATION_IDS.length,
    conversationIds: CONVERSATION_IDS,
    onOpenCommandPalette: () => {},
    onDelete: () => {},
    onTogglePin: () => {},
  });
  return null;
}

/**
 * Press Enter on `el` and report whether anything cancelled it.
 *
 * `cancelable: true` is what makes `preventDefault()` observable; a real
 * keydown from the browser is cancelable, so this matches production.
 */
function pressEnterOn(el: Element): { defaultPrevented: boolean } {
  const ev = new KeyboardEvent('keydown', {
    key: 'Enter',
    code: 'Enter',
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    el.dispatchEvent(ev);
  });
  return { defaultPrevented: ev.defaultPrevented };
}

beforeEach(() => {
  setActiveConversationMock.mockClear();
  __resetModalLayersForTest();
  useSidebarStore.setState({ focusedIndex: -1 });
});
afterEach(() => cleanup());

describe('P3-97 family — the global Enter handler does not cancel activation', () => {
  // -------------------------------------------------------------------------
  // The premise, measured rather than assumed.
  // -------------------------------------------------------------------------
  it('the sidebar store really does start with no focused conversation', () => {
    // This is what makes the unconditional preventDefault fire on a fresh
    // window: -1 is outside `conversationIds`, so the handler cancelled the
    // key and then fell through without opening anything.
    expect(useSidebarStore.getState().focusedIndex).toBe(-1);
  });

  // -------------------------------------------------------------------------
  // P3-97 — the composer's ＋ menu button.
  // -------------------------------------------------------------------------
  it('P3-97: Enter on the ＋ (Input options) button is left for the browser', () => {
    const onClick = vi.fn();
    render(
      <>
        <GlobalNav />
        <button
          type="button"
          data-testid="toggle-menu-button"
          aria-label="Input options"
          aria-haspopup="menu"
          onClick={onClick}
        />
      </>,
    );
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="toggle-menu-button"]')!;
    btn.focus();
    expect(document.activeElement).toBe(btn);

    expect(pressEnterOn(btn).defaultPrevented).toBe(false);
  });

  // -------------------------------------------------------------------------
  // P3-137 — the model picker's trigger button.
  // -------------------------------------------------------------------------
  it('P3-137: Enter on the model selector trigger is left for the browser', () => {
    render(
      <>
        <GlobalNav />
        <button
          type="button"
          aria-haspopup="listbox"
          aria-expanded={false}
          aria-label="Model: Auto"
          onClick={() => {}}
        />
      </>,
    );
    const btn = document.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')!;
    btn.focus();

    expect(pressEnterOn(btn).defaultPrevented).toBe(false);
  });

  // -------------------------------------------------------------------------
  // P3-86(2) — the ＋ menu's items, which are role="menuitem" buttons.
  // -------------------------------------------------------------------------
  it('P3-86(2): Enter on a role="menuitem" button is left for the browser', () => {
    render(
      <>
        <GlobalNav />
        <div role="menu">
          <button type="button" role="menuitem" onClick={() => {}}>
            Attach files
          </button>
        </div>
      </>,
    );
    const item = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    item.focus();

    expect(pressEnterOn(item).defaultPrevented).toBe(false);
  });

  // -------------------------------------------------------------------------
  // P3-143 — the sidebar's primary navigation.
  //
  // Rendered as the shape the real component produces, and PINNED to that
  // component's source below so the stand-in cannot drift away from it.
  // -------------------------------------------------------------------------
  it('P3-143: Enter on a plain nav <button> is left for the browser', () => {
    render(
      <>
        <GlobalNav />
        <nav aria-label="Navigation">
          <button type="button" onClick={() => {}}>
            Projects
          </button>
        </nav>
      </>,
    );
    const btn = document.querySelector<HTMLButtonElement>('nav button')!;
    btn.focus();

    expect(pressEnterOn(btn).defaultPrevented).toBe(false);
  });

  it('P3-143: sidebar-nav.tsx still relies on native Enter activation', () => {
    // Cross-module pin. `sidebar-nav.tsx` is another agent's file this wave, so
    // it is read rather than rendered. The fix above is only a fix for that row
    // while its nav items remain native buttons with no Enter handling of their
    // own; if someone gives them an onKeyDown, this assertion expires loudly
    // instead of leaving a stale claim in the ledger.
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', 'sidebar', 'sidebar-nav.tsx'),
      'utf8',
    );
    expect(src).toContain('<button');
    expect(src).toContain('type="button"');
    expect(src).toContain('onClick={() => onNavChange?.(item.id)}');
    expect(src).not.toContain('onKeyDown');
  });

  // -------------------------------------------------------------------------
  // The regression this fix must NOT cause. The unconditional preventDefault
  // was presumably written to make this work, so it is asserted in the same
  // file rather than trusted.
  // -------------------------------------------------------------------------
  it('Enter still opens the focused conversation when nothing else holds focus', () => {
    render(<GlobalNav />);
    act(() => {
      useSidebarStore.setState({ focusedIndex: 1 });
    });

    // Nothing in the sidebar calls .focus() on a row — `tabIndex={isFocused?0:-1}`
    // in conversation-item.tsx is the whole of it — so on the real arrow-key
    // path the keydown target is still <body>. That is the case reproduced here.
    expect(document.activeElement).toBe(document.body);
    const res = pressEnterOn(document.body);

    expect(setActiveConversationMock).toHaveBeenCalledWith('conv-b');
    // And it still consumes the key, so the same Enter cannot also do something
    // else. Cancelling is correct HERE; cancelling unconditionally was not.
    expect(res.defaultPrevented).toBe(true);
  });

  it('Enter over a focused conversation row also opens it', () => {
    render(
      <>
        <GlobalNav />
        <div role="option" tabIndex={0} data-conversation-id="conv-c" />
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 2 });
    });
    const row = document.querySelector<HTMLElement>('[data-conversation-id]')!;
    row.focus();

    const res = pressEnterOn(row);

    expect(setActiveConversationMock).toHaveBeenCalledWith('conv-c');
    expect(res.defaultPrevented).toBe(true);
  });

  it('with no conversation focused, Enter on the body is not cancelled either', () => {
    // The fresh-window case. There is nothing for the sidebar to open, so there
    // is nothing to justify cancelling the key — anything else listening for it
    // (a form, a dialog's default action) gets to see it uncancelled.
    render(<GlobalNav />);
    expect(useSidebarStore.getState().focusedIndex).toBe(-1);

    const res = pressEnterOn(document.body);

    expect(setActiveConversationMock).not.toHaveBeenCalled();
    expect(res.defaultPrevented).toBe(false);
  });
});
