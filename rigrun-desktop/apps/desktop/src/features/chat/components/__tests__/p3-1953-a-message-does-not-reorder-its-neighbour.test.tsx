// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1953 — NOTHING ISOLATED BIDI PER MESSAGE, WHICH IS THE HALF NO
// FILTER CAN FIX.
//
// [[P0-1681]] deletes U+202A-U+202E and U+2066-U+2069. That stops an attacker
// OVERRIDING direction and does nothing about reordering caused by the text's
// OWN strong characters — which is correct rendering of correct text, and the
// place to bound it is the renderer rather than a character class.
//
// The measurable property, and it is a property of the TREE rather than of a
// glyph position: jsdom does no bidi layout, so this file asserts the two
// attributes that decide it, on the element that holds one message's text.
//
//   dir="auto"              this message's base direction comes from its own
//                           first strong character, not from the document's.
//   unicode-bidi: isolate   the run is bounded, so the neutrals at the edge of
//                           one message cannot be resolved against the next.
//
// WHAT THIS TEST CANNOT SEE, said out loud because the repository keeps filing
// gates that do not say it: it cannot see the glyph order. A renderer that
// honours neither attribute would pass. It is the right instrument anyway —
// the subject genuinely is two attributes on one element, and the alternative
// (a real browser measuring caret positions) is the e2e suite's job, not this
// one's.
//
// SAFETY: `fetch` records and throws, so nothing here reaches a real backend.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({ paranoid_mode: false }),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('no request may leave this test');
    }),
  };
});
// THE HOOK, NOT THE CONTEXT, and the difference is deliberate rather than
// stylistic. Doubling the context MODULE replaces the plumbing as well as the
// value, so a test doing that is no longer exercising the provider the app
// actually mounts -- which is [[P0-225]]'s whole complaint, and why
// `ratchet-gate`'s `storeDoubleMocks` rule counts that spelling. (The spelling
// itself is not repeated here: WAVES.md records a lane whose explanatory
// comment re-spelled the instance it had just removed, and the ratchet counted
// it again. This gate skips whole-line comments, so it would not have -- the
// habit is cheaper than checking each time.) Doubling `useSendMessage` leaves
// the real
// `SendMessageProvider` and the real `useSendMessageContext` in the tree and
// replaces only the streaming machinery, which is what a bubble test has no
// business owning.
vi.mock('@/hooks/useSendMessage', () => ({
  useSendMessage: () => ({
    sendMessage: vi.fn(async () => {}),
    regenerateResponse: vi.fn(async () => {}),
    isSpeculative: false,
    cancel: () => {},
    streamingModel: null,
  }),
}));

import { MessageBubble } from '../message-bubble';
import { SendMessageProvider } from '@/hooks/SendMessageContext';
import { useConversationStore } from '@/stores/conversationStore';

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function message(id: string, role: 'user' | 'assistant', text: string) {
  return {
    id,
    conversation_id: 'conv_1',
    parent_id: null,
    active_child_id: null,
    role,
    content: { type: 'text', text },
    created_at: '2026-09-22T10:00:00Z',
    status: 'delivered',
    metadata: null,
  };
}

function renderBubble(m: ReturnType<typeof message>) {
  useConversationStore.setState({
    activeConversationId: 'conv_1',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    messages: [m] as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  return render(
    <SendMessageProvider>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <MessageBubble message={m as any} conversationId="conv_1" />
    </SendMessageProvider>,
  );
}

/** The one element holding this message's text. */
function contentElement(container: HTMLElement): HTMLElement {
  const found = container.querySelectorAll<HTMLElement>('.rigrun-bubble-content');
  expect(
    found.length,
    'the fixture must find exactly one text element per bubble, or the assertions below ' +
      'are about an element nobody reads',
  ).toBe(1);
  return found[0];
}

// The Arabic is the real case: the product ships an ar locale, so a message
// whose first strong character is RTL is an everyday input rather than an
// attack. The trailing full stop and the parenthesis are the neutrals whose
// placement the base direction decides.
const ARABIC = 'مرحبا بك في ريج رن (النسخة 2).';
const ENGLISH = 'Welcome to RigRun (version 2).';

describe('P3-1953 — a message carries its own direction', () => {
  it('gives an RTL message its own base direction rather than the document default', () => {
    const { container } = renderBubble(message('m_ar', 'assistant', ARABIC));
    const el = contentElement(container);

    expect(
      el.getAttribute('dir'),
      'the text element carries no dir="auto", so its base direction is inherited from the ' +
        'document (LTR) and this message\'s trailing neutrals — the full stop, the closing ' +
        'parenthesis, the digits — resolve against a direction that is not its own.',
    ).toBe('auto');
  });

  it('bounds the run so one message cannot reorder the edge of the next', () => {
    const { container } = renderBubble(message('m_ar', 'assistant', ARABIC));
    const el = contentElement(container);

    expect(
      el.style.unicodeBidi,
      'dir="auto" alone sets a base direction and still lets the run be reordered against the ' +
        'surrounding paragraph context. `isolate` is what makes one message a closed bidi ' +
        'context, which is the property this row asks for by name.',
    ).toBe('isolate');
  });

  it('applies to an LTR message too — this is rendering, not a special case for Arabic', () => {
    const { container } = renderBubble(message('m_en', 'user', ENGLISH));
    const el = contentElement(container);

    // If these were conditional on the text, a message whose first strong
    // character is LTR but which CONTAINS an RTL run would be treated as a
    // different kind of thing. It is not: every message is its own isolate and
    // `auto` resolves each one on its own evidence.
    expect(el.getAttribute('dir')).toBe('auto');
    expect(el.style.unicodeBidi).toBe('isolate');
  });
});
