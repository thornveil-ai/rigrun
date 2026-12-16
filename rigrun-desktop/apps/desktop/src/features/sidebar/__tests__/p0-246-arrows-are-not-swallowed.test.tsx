// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-246 — the arrow keys are the Enter bug's twin.
 *
 * `use-keyboard-navigation.ts` is a WINDOW-level keydown listener and it called
 * `e.preventDefault()` on ArrowUp/ArrowDown unconditionally, before deciding
 * whether the sidebar wanted the key. Every arrow key in the application was
 * cancelled.
 *
 * THE PREMISE, MEASURED IN REAL CHROMIUM BEFORE ANY CODE WAS WRITTEN.
 * A focused native `<select>` with options a/b/c moves from 'a' to 'b' on
 * ArrowDown. With a window listener that cancels the key it stays on 'a'. So
 * this is not a theoretical objection to `preventDefault`: it is the documented
 * default action of the element, removed. There are eleven `<select>` elements
 * in this renderer; `conversation-header.tsx`, `build-plan-review.tsx` and
 * `imagegen-prompt-panel.tsx` are not inside a modal, so the `isModalOpen()`
 * guard at the top of the handler never covered them.
 *
 * WHAT THIS FILE CAN AND CANNOT ASSERT.
 * jsdom does not implement the `<select>` default action either, so asserting
 * "the select's value changed" would pass for the wrong reason in BOTH
 * directions — the same trap p3-97-enter-is-not-swallowed.test.tsx documents
 * for button activation. This asserts `event.defaultPrevented`, which is the
 * causal link between the handler and the browser's own behaviour, and the one
 * thing the handler actually controls.
 *
 * THE ROW SAID THE ENTER FIX'S SHAPE COULD NOT BE REUSED. It can, and the
 * `focusedIndex === -1` test below is why: the rule scopes by FOCUS OWNER, not
 * by `focusedIndex`, and at -1 nothing holds focus, so the target is <body> —
 * an owner. What genuinely needed adding is the other half: conversation rows
 * are `role="option"` divs that nothing ever focused, so "the sidebar holds
 * focus" was not a state the DOM could be in. Arrow navigation now moves real
 * DOM focus onto the row it selects.
 */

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

/** The rows the real sidebar renders, with the attributes it really sets. */
function Rows() {
  return (
    <div role="listbox" aria-label="Conversations">
      {CONVERSATION_IDS.map((id, i) => (
        <div
          key={id}
          role="option"
          aria-selected={false}
          tabIndex={i === 0 ? 0 : -1}
          data-conversation-id={id}
        />
      ))}
    </div>
  );
}

function pressArrowOn(el: Element, key: 'ArrowDown' | 'ArrowUp') {
  const ev = new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true });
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

describe('P0-246 — the global arrow handler only cancels keys it owns', () => {
  it('a focused native <select> keeps its own ArrowDown and ArrowUp', () => {
    render(
      <>
        <GlobalNav />
        <select data-testid="model-select" defaultValue="a">
          <option value="a">a</option>
          <option value="b">b</option>
        </select>
      </>,
    );
    const select = document.querySelector<HTMLSelectElement>('[data-testid="model-select"]')!;
    select.focus();
    expect(document.activeElement).toBe(select);

    // Measured in Chromium: uncancelled this moves a->b; cancelled it does not.
    // jsdom cannot show the move, so the cancel flag is the assertion.
    expect(pressArrowOn(select, 'ArrowDown').defaultPrevented).toBe(false);
    expect(pressArrowOn(select, 'ArrowUp').defaultPrevented).toBe(false);
  });

  it('a focused ARIA listbox option outside the sidebar keeps its arrows', () => {
    // model-selector.tsx's shape: `role="option"` rows with their own key
    // handling, in a widget that is not the sidebar. The old handler cancelled
    // the key before that widget's own onKeyDown could act on it.
    render(
      <>
        <GlobalNav />
        <div role="listbox" aria-label="Models">
          <div role="option" aria-selected={false} tabIndex={0} data-testid="model-option" />
        </div>
      </>,
    );
    const option = document.querySelector<HTMLElement>('[data-testid="model-option"]')!;
    option.focus();

    expect(pressArrowOn(option, 'ArrowDown').defaultPrevented).toBe(false);
  });

  it('a focused textarea keeps its arrows (caret movement)', () => {
    // STATED HONESTLY: this one passes with the ownership guard removed too.
    // The `isInput` early-return higher up the handler already covered inputs,
    // textareas and contentEditable. It is kept as a standing guard on that
    // separate rule, NOT as evidence for this fix — the two tests above are the
    // ones that flip when the guard is reverted.
    render(
      <>
        <GlobalNav />
        <textarea data-testid="composer" />
      </>,
    );
    const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="composer"]')!;
    ta.focus();

    expect(pressArrowOn(ta, 'ArrowDown').defaultPrevented).toBe(false);
  });

  it('an open conversation context menu keeps its own arrows AND its Enter', () => {
    // FOUND WHILE FIXING THIS ROW, and it is a live defect in P3-399's Enter
    // fix as well: `conversation-context-menu.tsx:287` renders a `role="menu"`
    // div that ALSO carries `data-conversation-id`. The ownership predicate was
    // the bare attribute, so this window handler claimed every key pressed on
    // an open context menu — ArrowDown moved the list behind the menu, and
    // Enter was cancelled before the `role="menuitem"` button under the cursor
    // could be activated by the browser. Both branches now require
    // `[role="option"][data-conversation-id]`, which is what a row really is.
    render(
      <>
        <GlobalNav />
        <Rows />
        <div role="menu" aria-label="Conversation actions" data-conversation-id="conv-a">
          <button type="button" role="menuitem" data-testid="menu-rename" onClick={() => {}} />
        </div>
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 0 });
    });
    const item = document.querySelector<HTMLElement>('[data-testid="menu-rename"]')!;
    item.focus();

    expect(pressArrowOn(item, 'ArrowDown').defaultPrevented).toBe(false);
    expect(useSidebarStore.getState().focusedIndex).toBe(0);

    const ev = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      item.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(false);
    expect(setActiveConversationMock).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------
  // The feature this must NOT delete. The unconditional preventDefault was
  // presumably written to make these work, so they are asserted here rather
  // than trusted — including the `focusedIndex === -1` entry case the row
  // says a focus-owner rule would break.
  // ---------------------------------------------------------------------
  it('with nothing focused, ArrowDown still advances off -1 and IS consumed', () => {
    render(
      <>
        <GlobalNav />
        <Rows />
      </>,
    );
    expect(useSidebarStore.getState().focusedIndex).toBe(-1);
    expect(document.activeElement).toBe(document.body);

    const res = pressArrowOn(document.body, 'ArrowDown');

    expect(useSidebarStore.getState().focusedIndex).toBe(0);
    expect(res.defaultPrevented).toBe(true);
  });

  it('arrow navigation moves real DOM focus onto the selected row', () => {
    // The half that is genuinely new. Without it "the sidebar holds focus" is
    // not a state the DOM can be in, so the ownership check could never be true
    // for a second press.
    render(
      <>
        <GlobalNav />
        <Rows />
      </>,
    );

    pressArrowOn(document.body, 'ArrowDown');
    expect(document.activeElement).toBe(
      document.querySelector('[data-conversation-id="conv-a"]'),
    );

    // ...and the second press is owned BECAUSE of the first.
    const second = pressArrowOn(document.activeElement!, 'ArrowDown');
    expect(second.defaultPrevented).toBe(true);
    expect(useSidebarStore.getState().focusedIndex).toBe(1);
    expect(document.activeElement).toBe(
      document.querySelector('[data-conversation-id="conv-b"]'),
    );
  });

  it('ArrowUp from the top stays at 0 and is still consumed', () => {
    render(
      <>
        <GlobalNav />
        <Rows />
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 0 });
    });
    const row = document.querySelector<HTMLElement>('[data-conversation-id="conv-a"]')!;
    row.focus();

    const res = pressArrowOn(row, 'ArrowUp');
    expect(useSidebarStore.getState().focusedIndex).toBe(0);
    expect(res.defaultPrevented).toBe(true);
  });

  it('ArrowDown at the end stays put and is still consumed', () => {
    render(
      <>
        <GlobalNav />
        <Rows />
      </>,
    );
    act(() => {
      useSidebarStore.setState({ focusedIndex: 2 });
    });
    const row = document.querySelector<HTMLElement>('[data-conversation-id="conv-c"]')!;
    row.focus();

    const res = pressArrowOn(row, 'ArrowDown');
    expect(useSidebarStore.getState().focusedIndex).toBe(2);
    expect(res.defaultPrevented).toBe(true);
  });

  it('Enter still opens the focused conversation after arrowing to it', () => {
    // The cross-row guard. P3-399 scoped Enter by focus owner while rows had no
    // DOM focus; now they do, so the two rules have to agree.
    render(
      <>
        <GlobalNav />
        <Rows />
      </>,
    );

    pressArrowOn(document.body, 'ArrowDown'); // -> conv-a, focused
    const ev = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.activeElement!.dispatchEvent(ev);
    });

    expect(setActiveConversationMock).toHaveBeenCalledWith('conv-a');
    expect(ev.defaultPrevented).toBe(true);
  });
});
