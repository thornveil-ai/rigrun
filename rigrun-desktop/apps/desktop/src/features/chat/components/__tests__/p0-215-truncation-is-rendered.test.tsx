// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-215 — the truncation signal arrives and something reads it.
//
// THE CHAIN, AND WHERE IT DIED. llamacpp_translate.go sets DoneReason; the
// synthesised [DONE] no longer overwrites it with "stop"; server.go publishes
// WHICH limit ended the answer rather than a boolean; openapi.yaml declares
// `truncated`; internal/backend/done_reason.go exports IsIncompleteDoneReason;
// the SSE translator lifts finish_reason into a content_stop event; and
// useStreamingChat writes it onto ChatMessage.finishReason at :716 and :1311.
//
// And nothing read it. A user saw a half-answer presented as complete — which
// is the same defect P0-211 fixed at the server, surviving one hop further
// along. This is the FIFTH consecutive wave to find a correct signal dying at
// its final consumer, so these tests assert on WHAT IS ON SCREEN and on WHAT
// THE BUTTON DOES, never on a field being set.
//
// NOT DUPLICATING 43A. P0-210's reserve pass appends its own marker in band for
// one specific case and publishes finish_reason "length" alongside it. The last
// case below is the one that would otherwise ship two warnings about one turn.
//
// SAFETY: `fetch` is a recorder that RECORDS and THROWS, so nothing here can
// reach the owner's backend on :8787 and no assertion can rest on an invented
// response.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

const sendMessageMock = vi.fn(async () => {});
const regenerateMock = vi.fn(async () => {});

// P0-218: spread the real module, replace BOTH functions that open a socket.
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
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({
    sendMessage: sendMessageMock,
    regenerateResponse: regenerateMock,
    isSpeculative: false,
    cancel: () => {},
    streamingModel: null,
  }),
}));

import {
  describeIncompleteAnswer,
  isIncompleteFinishReason,
  hasReplyReserveMarker,
  finishReasonFromMetadata,
  INCOMPLETE_FINISH_REASONS,
  REPLY_RESERVE_MARKER_SENTINEL,
  // P0-239: the one member of INCOMPLETE_FINISH_REASONS this client mints.
  STOPPED_BY_USER_FINISH_REASON,
} from '../../incomplete-answer';
import { MessageBubble } from '../message-bubble';
import { useConversationStore } from '@/stores/conversationStore';

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

beforeEach(() => {
  escaped = [];
  sendMessageMock.mockClear();
  regenerateMock.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      escaped.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Walk up from this file to the repository root (the directory holding go-server). */
function repoRoot(): string {
  let dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, 'go-server', 'internal', 'backend', 'done_reason.go'))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error('could not locate the repository root from the test file');
}

function assistantMessage(over: Record<string, unknown>) {
  return {
    id: 'msg_a',
    conversation_id: 'conv_1',
    parent_id: 'msg_q',
    active_child_id: null,
    role: 'assistant',
    content: { type: 'text', text: 'The pier is sixteen metres and then' },
    created_at: '2026-08-01T10:02:00Z',
    status: 'delivered',
    metadata: null,
    ...over,
  };
}

function renderBubble(message: Record<string, unknown>) {
  useConversationStore.setState({
    activeConversationId: 'conv_1',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    messages: [message] as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return render(<MessageBubble message={message as any} conversationId="conv_1" />);
}

/** The notice, by its live region, or null. */
function notice(): HTMLElement | null {
  // ASK FOR THIS NOTICE, not for "the first polite status region".
  //
  // This was `[role="status"][aria-live="polite"]`, which worked only while
  // the truncation notice was the ONLY polite region a bubble rendered. It
  // stopped being the only one the moment the copy announcement was added
  // (10.7 -- Copy relabelled itself and said nothing to a screen reader), and
  // these cases then failed by finding somebody else's empty region.
  //
  // A selector that matches by shape rather than by identity passes for the
  // wrong reason as readily as it fails for one.
  return document.querySelector('[data-testid="reply-truncated-notice"]');
}

// ---------------------------------------------------------------------------
// The vocabulary, and that it is the SAME vocabulary Go publishes
// ---------------------------------------------------------------------------

describe('P0-215 — the client vocabulary is the server vocabulary', () => {
  it('matches backend.IsIncompleteDoneReason member for member', () => {
    const go = fs.readFileSync(
      path.join(repoRoot(), 'go-server', 'internal', 'backend', 'done_reason.go'),
      'utf8',
    );
    // The one switch that answers "is the text on screen finished?".
    const body = go.slice(go.indexOf('func IsIncompleteDoneReason'));
    const arm = body.slice(body.indexOf('case '), body.indexOf('return true'));
    const goMembers = [...arm.matchAll(/DoneReason(\w+)/g)].map((m) => m[1].toLowerCase());

    // Go spells them DoneReasonLength / DoneReasonContentFilter /
    // DoneReasonTruncated; the wire values are the lowercase strings below.
    //
    // FINISH.md P0-239 narrowed the SUBJECT of this assertion, and narrowed it
    // deliberately rather than loosening it. `INCOMPLETE_FINISH_REASONS` now
    // also carries `STOPPED_BY_USER_FINISH_REASON`, which is the one member
    // that is NOT a server verdict: `useSendMessage.cancel()` writes it when
    // the user presses Stop and the partial text is persisted, so that a
    // stopped answer does not reload looking like a finished one.
    //
    // Mirroring Go "member for member" therefore has to mean the SERVER-SOURCED
    // members, and the client-minted one is excluded by name and then asserted
    // to be absent from Go — so this still fails if someone adds a reason to
    // either side and forgets the other, and it also fails if the server ever
    // does start emitting `stopped`, which would make the local mint wrong.
    const wire = INCOMPLETE_FINISH_REASONS.filter(
      (r) => r !== STOPPED_BY_USER_FINISH_REASON,
    ).map((r) => r.replace(/_/g, ''));
    expect(goMembers.sort()).toEqual([...wire].sort());
    expect(goMembers).not.toContain(STOPPED_BY_USER_FINISH_REASON);
    // It is still an incomplete reason as far as the renderer is concerned —
    // that is the whole point of putting it in the list.
    expect(isIncompleteFinishReason(STOPPED_BY_USER_FINISH_REASON)).toBe(true);

    // tool_calls is deliberately NOT incomplete on either side: the turn
    // continues, but the emitted text is a whole unit.
    expect(isIncompleteFinishReason('tool_calls')).toBe(false);
    expect(isIncompleteFinishReason('stop')).toBe(false);
    // A reason minted by a newer server degrades to silence, not to a warning
    // this build cannot explain.
    expect(isIncompleteFinishReason('some_future_reason')).toBe(false);
    expect(isIncompleteFinishReason(undefined)).toBe(false);
  });

  it('the reserve-marker sentinel is still the first thing that marker says', () => {
    // The suppression below is a text match because the server does not
    // distinguish reserve-partial from an ordinary budget overrun on the wire.
    // That is only safe while these bytes are the invariant prefix of the Go
    // format string, so this assertion is the joint.
    const go = fs.readFileSync(
      path.join(repoRoot(), 'go-server', 'internal', 'server', 'reply_reserve.go'),
      'utf8',
    );
    const fn = go.slice(go.indexOf('func ReplyReservePartialMarker'));
    const format = fn.slice(fn.indexOf('"'), fn.indexOf('model, NativeReplyReserveTokens'));
    expect(
      format.includes(REPLY_RESERVE_MARKER_SENTINEL),
      `ReplyReservePartialMarker no longer begins with ${REPLY_RESERVE_MARKER_SENTINEL}; ` +
        'the general truncation notice and 43A\'s in-band marker will now BOTH fire on a ' +
        'rescued turn. Update REPLY_RESERVE_MARKER_SENTINEL to the new prefix.',
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The decision: which limit ended it decides what is offered
// ---------------------------------------------------------------------------

describe('P0-215 — the offer follows the reason, not a boolean', () => {
  it('"length" is continuable, because the server says continuing is possible', () => {
    expect(describeIncompleteAnswer('length', 'half an answer')).toEqual({
      reason: 'length',
      offer: 'continue',
    });
  });

  it('"truncated" offers a retry, because nobody said why it ended', () => {
    expect(describeIncompleteAnswer('truncated', 'half an answer')).toEqual({
      reason: 'truncated',
      offer: 'regenerate',
    });
  });

  it('"content_filter" offers NOTHING, because neither action would help', () => {
    expect(describeIncompleteAnswer('content_filter', 'half an answer')).toEqual({
      reason: 'content_filter',
      offer: null,
    });
  });

  it('a finished answer says nothing at all', () => {
    expect(describeIncompleteAnswer('stop', 'a whole answer')).toBeNull();
    expect(describeIncompleteAnswer('tool_calls', 'a whole unit')).toBeNull();
    expect(describeIncompleteAnswer(undefined, 'a whole answer')).toBeNull();
  });

  it('reads the reason back off a persisted envelope, so a reload still knows', () => {
    expect(finishReasonFromMetadata({ finishReason: 'length' })).toBe('length');
    expect(finishReasonFromMetadata({ ttftMs: 12 })).toBeNull();
    expect(finishReasonFromMetadata(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// What the user is actually shown
// ---------------------------------------------------------------------------

describe('P0-215 — a cut-off answer says it was cut off', () => {
  it('renders a notice and a working Continue for a budget overrun', () => {
    const message = assistantMessage({ metadata: { finishReason: 'length' } });
    renderBubble(message);

    const box = notice();
    expect(box, 'no truncation notice was rendered for finish_reason "length"').toBeTruthy();
    // Not a raw i18n key: a button labelled "chat:incomplete.action.continue"
    // typechecks, renders and passes a looser assertion than this one.
    expect(box!.textContent).not.toContain('incomplete.');

    const button = screen.getByRole('button', { name: /continue/i });
    fireEvent.click(button);

    // "Rendered" is not a badge. The offer has to DO the thing.
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    const [text, parentId] = sendMessageMock.mock.calls[0] as unknown as [string, string];
    expect(typeof text).toBe('string');
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain('incomplete.');
    // The continuation hangs off THIS message, so "continue" means the same
    // thing on an answer that is no longer the newest in the conversation.
    expect(parentId).toBe('msg_a');
    // Continuing must not throw the partial away.
    expect(regenerateMock).not.toHaveBeenCalled();
  });

  it('offers a retry — not a continue — when nobody said why the stream ended', () => {
    const message = assistantMessage({ metadata: { finishReason: 'truncated' } });
    // The question this answer belongs to has to be IN the store, or
    // handleRegenerate finds no parent and the button is a dead control — the
    // failure this whole wave is about, reintroduced by the fix for it.
    const question = {
      id: 'msg_q',
      conversation_id: 'conv_1',
      parent_id: 'root-1',
      active_child_id: 'msg_a',
      role: 'user',
      content: { type: 'text', text: 'how long is the pier' },
      created_at: '2026-08-01T10:01:00Z',
      status: 'delivered',
      metadata: null,
    };
    useConversationStore.setState({
      activeConversationId: 'conv_1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messages: [question, message] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    render(<MessageBubble message={message as any} conversationId="conv_1" />);

    expect(notice()).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^continue$/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(regenerateMock).toHaveBeenCalledTimes(1);
    expect((regenerateMock.mock.calls[0] as unknown as [string])[0]).toBe('msg_q');
    // Continuing from a stream that died for an unstated reason is the one
    // thing NOT offered here.
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('offers no action at all when a content filter stopped it', () => {
    renderBubble(assistantMessage({ metadata: { finishReason: 'content_filter' } }));
    const box = notice();
    expect(box, 'a filtered fragment was rendered as a complete answer').toBeTruthy();
    expect(box!.querySelector('button')).toBeNull();
  });

  it('says nothing on a finished answer', () => {
    renderBubble(assistantMessage({ metadata: { finishReason: 'stop' } }));
    expect(notice()).toBeNull();
    renderBubble(assistantMessage({ metadata: null }));
    expect(notice()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The one that must not double-fire
// ---------------------------------------------------------------------------

describe('P0-215 — 43A already spoke on a rescued turn, so this one stands down', () => {
  it('renders no second notice when the reserve marker is in the answer', () => {
    // The exact shape server.go publishes on ReplyReservePartial: the marker is
    // appended to the CONTENT and finish_reason is "length", so both mechanisms
    // see the same turn.
    const text =
      'The unique assignment begins A=2, B=4, and then\n\n---\n' +
      `${REPLY_RESERVE_MARKER_SENTINEL} \`gemma4:12b\` spent its whole reasoning budget ` +
      'before answering, so this reply came out of the reserved 1024-token reply budget — ' +
      'which also ran out. Narrow the question, or lower the thinking depth from "standard"._';

    renderBubble(
      assistantMessage({
        content: { type: 'text', text },
        metadata: { finishReason: 'length' },
      }),
    );

    expect(hasReplyReserveMarker(text)).toBe(true);
    expect(
      notice(),
      'both the in-band reserve marker and the general truncation notice fired on one turn',
    ).toBeNull();
    // And the fixture really is the rescued-turn shape — if the marker were not
    // on screen, the assertion above would pass for the wrong reason.
    expect(document.body.textContent).toContain('spent its whole reasoning budget');
  });

  it('the interrupted badge is not joined by a second warning either', () => {
    renderBubble(
      assistantMessage({
        status: 'failed',
        metadata: {
          finishReason: 'truncated',
          interrupted: true,
          interruptedAt: Date.now() - 5_000,
          interruptedError: 'context window exhausted at 8192 tokens',
        },
      }),
    );
    expect(screen.getByText('context window exhausted at 8192 tokens')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
  });
});

describe('P0-215 — nothing left this test', () => {
  it('made no network request', () => {
    expect(escaped).toEqual([]);
  });
});
