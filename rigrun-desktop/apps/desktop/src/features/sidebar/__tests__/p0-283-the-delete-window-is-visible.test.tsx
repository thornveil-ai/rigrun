// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-283, adjacent item — the F-65 two-press delete window was
 * invisible.
 *
 * `use-keyboard-navigation.ts` arms a 2-second window on the first
 * Delete/Backspace press and really deletes on the second. `pendingDeleteId`
 * was `useState` local to the hook, and THE HOOK RETURNED NOTHING — so the
 * first press produced no thumbnail of feedback anywhere in the product. The
 * user's only signal was the undo toast, which arrives after the destructive
 * press. [[P0-270]]'s own source comment recorded this as unfixed rather than
 * quietly leaving it, and this is that row.
 *
 * WHY THIS RENDERS THE REAL SIDEBAR. Asserting that the hook returns a value
 * would be the exact mistake [[P0-286]] is about: a correct piece of state
 * with no reader is what was already there. The reader is what is missing, so
 * the test drives a real `<body>` keydown against the real `<Sidebar />`
 * with the real store, and reads the DOM.
 *
 * WHAT jsdom CANNOT PROVE, stated rather than implied: it does not perform
 * live-region announcements, so "a screen reader said it" is out of reach.
 * What is asserted is everything the product controls — the region exists
 * before the text does (a live region created at the same moment as its
 * content is not announced), it is never `display: none` (which removes it
 * from the accessibility tree), it carries the conversation's title, and it
 * clears on both exits from the window.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ items: [], results: [] })),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
  };
});

import { Sidebar } from '@/features/sidebar/sidebar';
import { useConversationStore } from '@/stores/conversationStore';
import { useSidebarStore } from '@/stores/sidebarStore';

const CONV = {
  id: 'conv-keyboard-delete',
  title: 'Quarterly burn rate',
  message_count: 4,
  archived: false,
  pinned: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function pressDelete() {
  act(() => {
    // Dispatched on <body>, not on `window`: the handler's ownership
    // predicate reads `e.target`, and a window-dispatched event has `window`
    // as its target, which is not an Element and is nobody's owner. A real
    // keypress with nothing focused targets <body>.
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Delete',
        code: 'Delete',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

function region(): HTMLElement {
  return screen.getByTestId('delete-confirm-pending');
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  useConversationStore.setState({
    conversations: [CONV],
    activeConversationId: null,
  } as never);
  useSidebarStore.setState({ focusedIndex: 0, isCollapsed: false, searchQuery: '' });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  useConversationStore.setState({ conversations: [] } as never);
  useSidebarStore.setState({ focusedIndex: -1 });
});

describe('P0-283 (F-65) — the first Delete press says what the second will do', () => {
  it('the live region exists BEFORE anything is pending', () => {
    render(<Sidebar />);
    const el = region();
    // Mounted and empty, not absent. A live region that appears together with
    // its text is usually not announced at all.
    expect(el).toBeInTheDocument();
    expect(el.getAttribute('aria-live')).toBe('polite');
    expect(el.getAttribute('role')).toBe('status');
    expect((el.textContent ?? '').trim()).toBe('');
    expect(el.style.display).not.toBe('none');
  });

  it('names the conversation the next Delete would destroy', () => {
    render(<Sidebar />);
    expect((region().textContent ?? '').trim()).toBe('');

    pressDelete();

    // THE MUTATION APPLIED: the handler really armed the window (the row is
    // in range and the key was claimed), not merely re-rendered.
    const text = (region().textContent ?? '').trim();
    expect(text).not.toBe('');
    expect(text).toContain('Quarterly burn rate');
    expect(region().style.display).not.toBe('none');
  });

  it('the window closes on its own after 2 seconds, and says so by going quiet', () => {
    render(<Sidebar />);
    pressDelete();
    expect((region().textContent ?? '').trim()).toContain('Quarterly burn rate');

    act(() => {
      vi.advanceTimersByTime(2100);
    });

    // Armed-and-expired must be distinguishable from armed. If the message
    // outlived the window, the next Delete would look like a confirmation and
    // would actually be a fresh first press.
    expect((region().textContent ?? '').trim()).toBe('');
  });

  it('the message clears once the second press commits the delete', () => {
    render(<Sidebar />);
    pressDelete();
    expect((region().textContent ?? '').trim()).toContain('Quarterly burn rate');

    pressDelete();

    expect((region().textContent ?? '').trim()).toBe('');
  });

  it('a press with no row selected arms nothing and says nothing', () => {
    // focusedIndex === -1 is the fresh-window state. Nothing is selected, so
    // there is nothing to confirm and the region must stay silent rather than
    // inventing a target.
    act(() => {
      useSidebarStore.setState({ focusedIndex: -1 });
    });
    render(<Sidebar />);
    pressDelete();
    expect((region().textContent ?? '').trim()).toBe('');
  });
});
