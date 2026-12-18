// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-60 -- OPENING A CONVERSATION LANDED EIGHT SCREENFULS ABOVE THE
 * NEWEST MESSAGE.
 *
 * Measured on the running app against a 50-message conversation, deterministic
 * across 3 of 3 runs: `scrollTop 0, scrollHeight 7146, clientHeight 795` --
 * 6,351px above the latest turn. Every return to a conversation started at its
 * beginning. Claude and ChatGPT both open at the bottom; this was the
 * highest-frequency papercut in the product.
 *
 * WHY IT HAPPENED, and why it is not the auto-scroll effect being wrong.
 * `prevMessageCount` is a ref INITIALISED TO `messages.length`, and the only
 * scroll-to-end path is guarded by `messages.length > prevMessageCount.current`.
 * When the list mounts with its messages already loaded -- which is what
 * opening an existing conversation does -- that comparison is `50 > 50`, so no
 * scroll ever ran. Nothing was broken at the moment of scrolling; the mount was
 * simply never treated as an arrival of messages. The same component scrolls
 * correctly for a message that arrives AFTER mount, which is why the defect
 * survived: the case everyone tests is the case that works.
 *
 * THE ASSERTION IS ON THE SCROLL POSITION, not on a call count. A test on
 * `scrollToIndex` having been invoked would pass against a component that
 * scrolls to the wrong row, and P0-2002 was filed done on exactly that kind of
 * evidence.
 *
 * jsdom does no layout, so `scrollHeight` is 0 unless it is given one. It is
 * defined here as a real number so that "went to the bottom" is a distinguishable
 * outcome from "did nothing" -- without it both are `scrollTop === 0` and the
 * test cannot fail.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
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

import { MessageList } from '../message-list';
import { useConversationStore } from '@/stores/conversationStore';

const COUNT = 50;
const SCROLL_HEIGHT = 7146;
const CLIENT_HEIGHT = 795;

function transcript() {
  return Array.from({ length: COUNT }, (_, i) => ({
    id: `msg_${i}`,
    conversation_id: 'conv_1',
    parent_id: i === 0 ? null : `msg_${i - 1}`,
    active_child_id: null,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: { type: 'text', text: `turn ${i}` },
    created_at: new Date(Date.UTC(2026, 7, 1, 10, i)).toISOString(),
    status: 'delivered',
    metadata: null,
  }));
}

/**
 * jsdom reports 0 for every layout metric. These make the scroller a real one:
 * a 7146px document in a 795px window, which is the shape that was measured.
 */
function giveTheScrollerASize() {
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.dataset.rrScroller === '1' ? SCROLL_HEIGHT : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.dataset.rrScroller === '1' ? CLIENT_HEIGHT : 0;
    },
  });
}

beforeEach(() => {
  localStorage.clear();
  giveTheScrollerASize();
});

afterEach(() => {
  cleanup();
  // @ts-expect-error restoring the prototype descriptors jsdom shipped
  delete HTMLElement.prototype.scrollHeight;
  // @ts-expect-error restoring the prototype descriptors jsdom shipped
  delete HTMLElement.prototype.clientHeight;
});

describe('P3-60 a conversation opens at its newest message', () => {
  it('does not land at the top of a transcript that was already loaded', async () => {
    const messages = transcript();
    useConversationStore.setState({
      activeConversationId: 'conv_1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messages: messages as any,
      hasMoreMessages: false,
      loadingMoreMessages: false,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    // Mounted WITH the messages already present — opening an existing
    // conversation, not receiving a new one.
    // `streamingMessageId={null}` is the component's own way of saying
    // nothing is in flight — it has no `isStreaming` prop, and passing one
    // would have been a statement to a component that cannot hear it.
    const { container } = render(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      <MessageList messages={messages as any} streamingMessageId={null} />,
    );

    // The element carrying `ref={containerRef}` — the component's root, and
    // the only thing it ever assigns `scrollTop` to.
    const scroller = container.firstElementChild as HTMLElement;
    expect(scroller, 'MessageList rendered nothing to scroll').toBeTruthy();
    scroller.dataset.rrScroller = '1';

    await waitFor(
      () => {
        expect(
          scroller.scrollTop,
          `the transcript opened at scrollTop ${scroller.scrollTop} of a ${SCROLL_HEIGHT}px ` +
            `document in a ${CLIENT_HEIGHT}px window — ` +
            `${SCROLL_HEIGHT - CLIENT_HEIGHT - scroller.scrollTop}px above the latest turn`,
        ).toBeGreaterThan(0);
      },
      { timeout: 2000 },
    );
  });

  // THE POSITIVE CONTROL (P3-190). The test above asserts the mount case no
  // longer lands at the top. On its own that cannot distinguish "the mount
  // path was fixed" from "this component scrolls at all", and a file that
  // only ever refuses something passes happily against a dead feature.
  //
  // WHAT THIS CONTROL IS NOT, because the first attempt got it wrong: it is
  // NOT "a message arriving after mount scrolls to the bottom". That path is
  // gated on `isStuckToBottom` at message-list.tsx:335, so driving the
  // scroller to the top first makes the test a user who deliberately scrolled
  // up to read history -- and the component correctly DECLINES to yank them
  // back down. A product that did what that test demanded would be worse.
  //
  // So success is asserted the way the code defines it. message-list.tsx:226
  // is `el.scrollTop = el.scrollHeight`: the mount path does not merely move
  // off zero, it goes to the TRUE bottom. That is a strictly stronger claim
  // than `> 0` and cannot pass against a component that scrolls a little and
  // stops. The bound allows for clamping because a real browser limits
  // scrollTop to scrollHeight - clientHeight and jsdom does not; asserting the
  // unclamped value would be a test about jsdom.
  it('opens an already-loaded transcript at its true bottom', async () => {
    const messages = transcript();
    useConversationStore.setState({
      activeConversationId: 'conv_1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messages: messages as any,
      hasMoreMessages: false,
      loadingMoreMessages: false,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    const { container } = render(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      <MessageList messages={messages as any} streamingMessageId={null} />,
    );
    const scroller = container.firstElementChild as HTMLElement;
    expect(scroller, 'MessageList rendered nothing to scroll').toBeTruthy();
    scroller.dataset.rrScroller = '1';

    const bottom = SCROLL_HEIGHT - CLIENT_HEIGHT;
    await waitFor(
      () => {
        expect(
          scroller.scrollTop,
          `the transcript settled at scrollTop ${scroller.scrollTop}, and the bottom of a ` +
            `${SCROLL_HEIGHT}px document in a ${CLIENT_HEIGHT}px window is ${bottom}. ` +
            'Moving off zero is not the same as arriving, and this file is about ' +
            'where it arrives.',
        ).toBeGreaterThanOrEqual(bottom);
      },
      { timeout: 2000 },
    );
  });
});
