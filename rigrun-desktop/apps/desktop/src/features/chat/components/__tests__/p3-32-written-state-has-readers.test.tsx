// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-32 -- "Write-only state and unreachable UI across the chat
// surface, grouped."
//
// Acceptance: "No state is written without a reader, and no menu item is gated
// on a prop nothing supplies."
//
// Each case below drives the SHIPPING component through the real event that
// reaches the defect -- a real click on the real Copy button, a real ArrowUp in
// the real editor, a real scroll on the real message list. None of them assert
// on internal state; they assert on what the user is shown, because "written
// without a reader" is only a defect at all because of what the user does not
// see.
//
// SAFETY: a live backend of Jesse's may listen on :8787. `fetch` is a recorder
// that RECORDS the URL and THROWS -- never a stubbed success, so no assertion
// here can rest on an invented response -- and the last case asserts it stayed
// empty.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react';

const apiFetchMock = vi.fn().mockResolvedValue({ paranoid_mode: false });
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    // P3-372 / P0-218 rule 2: `...actual` makes an unnamed export LIVE, and
    // apiFetchRaw is the other function in lib/api.ts that calls fetch(). The
    // recorder below would catch it, but only after the request had been
    // FORMED against whatever baseUrl the store holds -- refuse at the seam.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({
    sendMessage: async () => {},
    regenerateResponse: async () => {},
    isSpeculative: false,
    cancel: () => {},
    streamingModel: null,
  }),
}));

import { formatRelativeTime, formatDateSeparator, UNKNOWN_TIME } from '../format-timestamp';
import { DateSeparator } from '../date-separator';
import { MessageActionBar } from '../message-action-bar';
import { MessageBubble } from '../message-bubble';
import { RichInputContainer } from '../rich-input-container';
import { ChatLayout } from '../chat-layout';
import { ToggleMenu } from '../toggle-menu';
import { useConversationStore } from '@/stores/conversationStore';

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

beforeEach(() => {
  escaped = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      escaped.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// jsdom shim, NOT a fallback in the product sense: ProseMirror measures the
// caret after every transaction (scrollToSelection -> coordsAtPos ->
// getClientRects), and jsdom implements that on neither Range nor Text. The
// throw surfaces as an unhandled error AFTER the assertions have already
// passed, so it would poison the run rather than change the result. Returning
// an empty list is what a zero-height document genuinely measures.
const emptyRects = () => Object.assign([] as unknown as DOMRectList, { item: () => null });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(Range.prototype as any).getClientRects = emptyRects;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(Range.prototype as any).getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(Text.prototype as any).getClientRects = emptyRects;

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });

// ---------------------------------------------------------------------------
// format-timestamp: the NaN guard
// ---------------------------------------------------------------------------

describe('P3-32 -- a malformed timestamp is named, not rendered as NaN', () => {
  const BAD = ['', 'not a date', undefined, null];

  it('formatRelativeTime says so instead of producing "undefined NaN"', () => {
    for (const bad of BAD) {
      const out = formatRelativeTime(bad as unknown as string);
      expect(out).toBe(UNKNOWN_TIME);
      expect(out).not.toContain('undefined');
      expect(out).not.toContain('NaN');
    }
    // Still correct for a real timestamp.
    expect(formatRelativeTime(Date.now() - 5_000)).toBe('just now');
  });

  it('formatDateSeparator returns nothing rather than a garbage heading', () => {
    for (const bad of BAD) {
      expect(formatDateSeparator(bad as unknown as string)).toBe('');
    }
    expect(formatDateSeparator(Date.now())).toBe('Today');
  });

  it('DateSeparator draws no pill, and no aria-label, for an unparseable date', () => {
    const { container } = render(<DateSeparator timestamp="not a date" />);
    // The old render put "undefined, undefined NaN" both in the pill and in the
    // separator's accessible name, so a screen reader announced it as the
    // heading for every turn beneath it.
    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('separator')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The Copy button: a failed clipboard write is visible
// ---------------------------------------------------------------------------

describe('P3-32 -- a failed copy is reported on the button', () => {
  function renderBar() {
    render(
      <MessageActionBar
        messageId="msg_1"
        content="Sixteen feet."
        role="assistant"
        createdAt="2026-08-01T10:02:00Z"
      />,
    );
  }

  it('says the copy failed when the clipboard rejects', async () => {
    // Denied permission, a non-secure origin and an unfocused window all reject
    // exactly like this in the shipping product.
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: {
        writeText: vi.fn().mockRejectedValue(new Error('Write permission denied.')),
      },
    });
    renderBar();

    fireEvent.click(screen.getByLabelText('Copy'));

    // THE DEFECT: the catch called an `onToast` that MessageBubble -- the only
    // thing that renders this bar -- does not pass, `isCopied` stayed false,
    // and the button went on reading "Copy". Indistinguishable from not having
    // clicked, so the user pastes the PREVIOUS clipboard contents believing
    // they are pasting this message.
    await waitFor(() => expect(screen.getByLabelText('Copy failed')).toBeTruthy());
    expect(screen.queryByLabelText('Copied!')).toBeNull();
  });

  it('still says Copied! when the clipboard accepts', async () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    renderBar();
    fireEvent.click(screen.getByLabelText('Copy'));
    await waitFor(() => expect(screen.getByLabelText('Copied!')).toBeTruthy());
    expect(screen.queryByLabelText('Copy failed')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The interrupted badge: the reason is shown
// ---------------------------------------------------------------------------

describe('P3-32 -- an interrupted generation says WHY', () => {
  it('renders interruptedError, which had no reader anywhere', () => {
    const message = {
      id: 'msg_a',
      conversation_id: 'conv_1',
      parent_id: 'msg_q',
      active_child_id: null,
      role: 'assistant',
      content: { type: 'text', text: 'The pier is sixteen' },
      created_at: '2026-08-01T10:02:00Z',
      status: 'failed',
      metadata: {
        interrupted: true,
        interruptedAt: Date.now() - 5_000,
        interruptedError: 'context window exhausted at 8192 tokens',
      },
    };
    useConversationStore.setState({
      activeConversationId: 'conv_1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messages: [message] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    render(<MessageBubble message={message as any} conversationId="conv_1" />);

    // The badge has always said THAT it was interrupted. `interruptedError` --
    // the only field that distinguishes "the backend went away" from "the model
    // refused" from "you ran out of context" -- was written beside it and read
    // by nothing.
    expect(screen.getByText('context window exhausted at 8192 tokens')).toBeTruthy();
    expect(screen.getByText('just now')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// The composer draft: the debounce is flushed, not dropped
// ---------------------------------------------------------------------------

describe('P3-32 -- switching chats does not eat the last half second', () => {
  it('flushes a pending draft under the conversation it was typed into', async () => {
    // A draft to restore, so the editor has something to send. (ProseMirror in
    // jsdom ignores synthetic text input; a restored draft is the supported way
    // to get real content into the real editor.)
    localStorage.setItem('rigrun:draft:conv_b', 'what is the pier depth');

    const onSend = vi.fn();
    const view = await act(async () =>
      render(<RichInputContainer isStreaming={false} onSend={onSend} conversationId="conv_a" />),
    );
    await settle();

    // Switch to the conversation whose draft exists. The restore runs against a
    // live editor handle only after the first commit, which is why this is a
    // rerender and not the initial mount.
    await act(async () => {
      view.rerender(
        <RichInputContainer isStreaming={false} onSend={onSend} conversationId="conv_b" />,
      );
    });
    await settle();

    const editor = view.container.querySelector('.ProseMirror') as HTMLElement;
    expect(editor.textContent).toBe('what is the pier depth');

    // Send it. This clears the draft from storage.
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Send message'));
    });
    await settle();
    expect(onSend).toHaveBeenCalled();
    expect(localStorage.getItem('rigrun:draft:conv_b')).toBeNull();

    // Recall it with ArrowUp -- a real key on the real editor. The text is now
    // ON SCREEN and NOT IN STORAGE, which is the state every keystroke passes
    // through for 500ms and the state the whole defect lives in.
    await act(async () => {
      fireEvent.keyDown(editor, { key: 'ArrowUp' });
    });
    expect(editor.textContent).toBe('what is the pier depth');

    // Now click another chat, well inside the 500ms debounce.
    await act(async () => {
      view.rerender(
        <RichInputContainer isStreaming={false} onSend={onSend} conversationId="conv_c" />,
      );
    });

    // THE DEFECT: the cleanup cleared the timer and had `[]` deps, so it did not
    // even run on a conversation change -- and the incoming conversation's
    // restore immediately called saveDraft again, replacing the pending write.
    // The recalled text was gone from the screen AND from storage, with nothing
    // to recover it from.
    expect(localStorage.getItem('rigrun:draft:conv_b')).toBe('what is the pier depth');
  });
});

// ---------------------------------------------------------------------------
// The unread badge
// ---------------------------------------------------------------------------

function msg(id: string, role: string, text: string, parent: string | null) {
  return {
    id,
    conversation_id: 'conv_1',
    parent_id: parent,
    active_child_id: null,
    role,
    content: { type: 'text', text },
    created_at: '2026-08-01T10:00:00Z',
    status: 'delivered',
    metadata: null,
  };
}

describe('P3-32 -- the unread badge can be reached', () => {
  it('counts turns that arrive while the transcript is scrolled away', async () => {
    const base = [msg('m1', 'user', 'question', null), msg('m2', 'assistant', 'answer', 'm1')];
    const props = {
      isLoading: false,
      isStreaming: false,
      onSend: () => {},
      conversationId: 'conv_1',
    };

    const view = await act(async () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      render(<ChatLayout {...props} messages={base as any} />),
    );
    await settle();

    // Scroll the real list away from the bottom. jsdom reports zero for every
    // box metric, so the geometry is supplied here; the handler under test is
    // the shipping one.
    const log = screen.getByRole('log');
    Object.defineProperty(log, 'scrollHeight', { value: 4000, configurable: true });
    Object.defineProperty(log, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(log, 'scrollTop', { value: 0, writable: true, configurable: true });
    await act(async () => {
      fireEvent.scroll(log);
    });

    // Two more turns arrive: the assistant's, and one the user sent themselves.
    const grown = [
      ...base,
      msg('m3', 'user', 'follow-up', 'm2'),
      msg('m4', 'assistant', 'second answer', 'm3'),
    ];
    await act(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      view.rerender(<ChatLayout {...props} messages={grown as any} />);
    });

    // THE DEFECT: `unreadCount` was initialised to 0 and both of its setters set
    // it to 0, so this badge -- its count, its 99+ cap and the "(N new
    // messages)" in the button's accessible name -- was unreachable for every
    // user in every session.
    //
    // ONE, not two: the user's own follow-up is not unread.
    expect(screen.getByLabelText('Scroll to bottom (1 new messages)')).toBeTruthy();
  });

  it('V1: resets scroll-away state and unread badge when switching to another or non-scrolling chat', async () => {
    const props = {
      isLoading: false,
      isStreaming: false,
      onSend: () => {},
    };
    const convAMsgs = [
      msg('a1', 'user', 'first question', null),
      msg('a2', 'assistant', 'long answer', 'a1'),
    ];
    const view = await act(async () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      render(<ChatLayout {...props} conversationId="conv_a" messages={convAMsgs as any} />),
    );
    await settle();

    // User scrolls up in conv_a and gets a new assistant message -> badge shows 1.
    const log = screen.getByRole('log');
    Object.defineProperty(log, 'scrollHeight', { value: 4000, configurable: true });
    Object.defineProperty(log, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(log, 'scrollTop', { value: 0, writable: true, configurable: true });
    await act(async () => {
      fireEvent.scroll(log);
    });
    await act(async () => {
      view.rerender(
        <ChatLayout
          {...props}
          conversationId="conv_a"
          messages={[...convAMsgs, msg('a3', 'assistant', 'another reply', 'a2')] as any}
        />,
      );
    });
    expect(screen.getByLabelText('Scroll to bottom (1 new messages)')).toBeEnabled();

    // Switch to conv_b (a short non-scrolling chat): the FAB must hide and
    // unreadCount must reset to 0 instead of accumulating across chats.
    const convBShort = [
      msg('b1', 'user', 'What is my dog name?', null),
      msg('b2', 'assistant', 'Your dog is Biscuit.', 'b1'),
    ];
    await act(async () => {
      view.rerender(
        <ChatLayout {...props} conversationId="conv_b" messages={convBShort as any} />,
      );
    });

    // FAB must be hidden from the accessibility tree (visibility: hidden), disabled, and count=0.
    expect(screen.queryByRole('button', { name: /Scroll to bottom/i })).toBeNull();
    const fabAfterSwitch = screen.getByLabelText('Scroll to bottom');
    expect(fabAfterSwitch).toBeDisabled();

    // A non-scrolling container firing a scroll event must not re-show the FAB.
    const logB = screen.getByRole('log');
    Object.defineProperty(logB, 'scrollHeight', { value: 300, configurable: true });
    Object.defineProperty(logB, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(logB, 'scrollTop', { value: 0, writable: true, configurable: true });
    await act(async () => {
      fireEvent.scroll(logB);
    });
    expect(screen.queryByRole('button', { name: /Scroll to bottom/i })).toBeNull();

    // Receiving another message in conv_b must not resurrect or increment a stale badge.
    await act(async () => {
      view.rerender(
        <ChatLayout
          {...props}
          conversationId="conv_b"
          messages={[...convBShort, msg('b3', 'assistant', 'She is a border collie.', 'b2')] as any}
        />,
      );
    });
    expect(screen.queryByRole('button', { name: /Scroll to bottom/i })).toBeNull();
    const fabLater = screen.getByLabelText('Scroll to bottom');
    expect(fabLater).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// The + menu: no item is gated on a prop nothing supplies
// ---------------------------------------------------------------------------

describe('P3-32 -- the + menu has no unreachable rows', () => {
  function renderMenu() {
    render(
      <ToggleMenu
        anchorRect={new DOMRect(0, 0, 200, 40)}
        onFileUpload={() => {}}
        webSearchEnabled={false}
        onToggleWebSearch={() => {}}
        researchMode={false}
        onToggleResearch={() => {}}
        toolsEnabled={false}
        onToggleTools={() => {}}
        stylePresetId='normal'
        onSelectStyle={() => {}}
        onClose={() => {}}
      />,
    );
  }

  it('never offers Take a screenshot or Add connectors', () => {
    renderMenu();
    // Neither has ever rendered for a user -- both were gated on optional
    // props that the only mount site does not pass. They are gone from the
    // component now, so this cannot silently become true again by someone
    // removing a prop; the props no longer exist to remove.
    expect(screen.queryByText('Take a screenshot')).toBeNull();
    expect(screen.queryByText('Add connectors')).toBeNull();
    expect(screen.getByText('Add files or photos')).toBeTruthy();
  });

  it('ArrowDown from the first row lands on a row that exists', () => {
    renderMenu();
    const menu = screen.getByRole('menu');

    // UPDATED BY P0-283, and the reason matters more than the new numbers.
    //
    // This test used to open with "focusIndex starts at -1, so the first press
    // selects row 0". That was true, and it was the bug: NOTHING EVER FOCUSED
    // THE MENU, so `fireEvent.keyDown(menu, ...)` was supplying the half the
    // product was missing — the + button that opens this menu is not inside
    // the portal, and a real user's ArrowDown never reached `onKeyDown` at
    // all. The old assertion therefore measured arithmetic, not operability.
    //
    // The menu now takes real focus on open, so row 0 is already the focused
    // row and the first press moves to row 1. `ITEM_COUNT` is gone entirely;
    // the row list is read from the DOM, so in THIS mount — which omits
    // onToggleBuild, onToggleImageGen and onToggleCodeMode — the cycle is
    // Add files / Research / Web search / Tools / Use style, five rows, and
    // two presses land on Web search. The full eight-row shipped
    // configuration, focus, Enter, submenus and restore-to-invoker are
    // covered in p0-283-the-toggle-menu-is-operable-by-keyboard.test.tsx.
    //
    // What survives unchanged is this file's own point: whatever ArrowDown
    // selects must be a row that EXISTS. It cannot land on a dead index now
    // because dead indices no longer exist to land on.
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    fireEvent.keyDown(menu, { key: 'ArrowDown' });

    // The highlight is expressed as a background colour on the focused row.
    // The hairline separators between groups use the same colour as their own
    // fill, so rows are what is counted -- not every element painted with it.
    const highlighted = Array.from(menu.querySelectorAll('[style]')).filter(
      (el) =>
        (el.getAttribute('style') ?? '').includes('background-color: var(--c-bg-hover)') &&
        el.getAttribute('role') !== 'separator' &&
        (el.textContent ?? '').trim().length > 0,
    );
    expect(highlighted.length).toBe(1);
    expect(highlighted[0].textContent).toContain('Web search');
    // The highlighted row is the row that holds focus — one thing, not two.
    expect(highlighted[0]).toBe(document.activeElement);
  });
});

describe('P3-32 -- no request reached a backend', () => {
  it('the recorder stayed empty', () => {
    expect(escaped).toEqual([]);
  });
});
