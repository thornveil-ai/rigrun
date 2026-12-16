// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-62 -- A STOPPED GENERATION WAS PRESENTED AS A FINISHED ONE.
//
// Clicking Stop mid-sentence ends the text and renders the NORMAL completed
// footer. Tomorrow the user cannot tell a truncated answer from a complete one,
// and that is not a cosmetic difference: a half-answer read as whole is a
// wrong answer with no marking on it.
//
// The mechanism was already built and already works for the OTHER path. A
// stream ERROR sets `metadata.interrupted` and renders "Generation
// interrupted. The partial response above is preserved." A user Stop takes a
// different route entirely -- `useSendMessage.cancel` sets `status:
// 'cancelled'` on the message -- and grepping the renderer for a reader of
// that value returns the build cards, the export dialogs and the artifact
// panel, and NOT message-bubble. So the one case the user causes deliberately
// was the one case with no feedback.
//
// WHY THE ASSERTION IS ON THE DOM AND NOT ON A FLAG: "nothing reads the
// status" is only a defect because of what is missing from the screen, and a
// test on `message.status` would pass against a renderer that reads it and
// draws nothing.
//
// THE SECOND TEST IS THE ONE THAT KEEPS THIS HONEST. A stopped reply and a
// broken one are different events -- the user caused one and did not cause the
// other -- so the copy must differ. Reusing the error sentence verbatim would
// satisfy a "some badge appeared" test and would be a new lie: it would tell
// the user their deliberate Stop was a failure.
//
// MUTATION CHECK: dropping `cancelled` from the badge's condition fails test
// one; making the two branches share one sentence fails test two.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('no request may leave this test');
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

import { MessageBubble } from '../message-bubble';
import { useConversationStore } from '@/stores/conversationStore';

const PARTIAL = 'The pier is sixteen';

interface Fixture {
  id: string;
  conversation_id: string;
  parent_id: string;
  active_child_id: null;
  role: string;
  content: { type: string; text: string };
  created_at: string;
  status: string;
  metadata: Record<string, unknown> | null;
}

function stoppedMessage(): Fixture {
  return {
    id: 'msg_stop',
    conversation_id: 'conv_1',
    parent_id: 'msg_q',
    active_child_id: null,
    role: 'assistant',
    content: { type: 'text', text: PARTIAL },
    created_at: '2026-08-01T10:02:00Z',
    // Exactly what `useSendMessage.cancel` writes: a status, and no metadata.
    status: 'cancelled',
    metadata: null,
  };
}

function brokenMessage(): Fixture {
  return {
    ...stoppedMessage(),
    id: 'msg_break',
    status: 'failed',
    metadata: {
      interrupted: true,
      interruptedAt: Date.now() - 5_000,
      interruptedError: 'context window exhausted at 8192 tokens',
    },
  };
}

function mount(message: Fixture) {
  useConversationStore.setState({
    activeConversationId: 'conv_1',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    messages: [message] as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  render(<MessageBubble message={message as any} conversationId="conv_1" />);
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('P3-62 a reply the user stopped is labelled as stopped', () => {
  it('marks the partial answer instead of dressing it as a finished one', () => {
    mount(stoppedMessage());

    // The text the user already read is still there — a stop must never
    // destroy it (P0-239).
    expect(screen.getByText(new RegExp(PARTIAL))).toBeTruthy();

    const notices = screen.queryAllByRole('status');
    const said = notices.map((n) => n.textContent ?? '').join(' | ');
    expect(
      /stop/i.test(said),
      `a stopped reply rendered no notice saying so; notices on screen: ${said || '(none)'}`,
    ).toBe(true);
  });

  it('does not call a deliberate stop a failure', () => {
    mount(stoppedMessage());
    const stopped = screen
      .queryAllByRole('status')
      .map((n) => n.textContent ?? '')
      .join(' | ');
    cleanup();

    mount(brokenMessage());
    const broken = screen
      .queryAllByRole('status')
      .map((n) => n.textContent ?? '')
      .join(' | ');

    expect(broken).toContain('Generation interrupted');
    expect(
      stopped,
      'the stop notice reuses the failure sentence, so a deliberate Stop reads as a crash',
    ).not.toContain('Generation interrupted');
  });

  it('says so when the answer was stopped before any text', () => {
    mount({ ...stoppedMessage(), content: { type: 'text', text: '' } });

    expect(screen.getByTestId('reply-stopped-notice').textContent).toContain(
      'You stopped this answer before it wrote anything.',
    );
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Good response' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Bad response' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeTruthy();
  });
});
