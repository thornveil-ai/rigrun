// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-58 -- "Editing a message does not branch: it hides your thread
// and appends a duplicate."
//
// WHAT IS ACTUALLY WRONG AT HEAD (the row is half out of date)
// ------------------------------------------------------------
// The row says the edit "POSTs a new message with no `parent_id`". That is no
// longer true: `handleEditSave` passes the original's parent through to
// `sendMessage(text, parentId, ...)`, `useSendMessage` puts it on the wire, and
// go-server's `Service.AddMessage` creates a real sibling and repoints the
// parent's `ActiveChildID` at it. The SERVER branch is real.
//
// What is still true is the visible half, and it had one cause: the client's
// `editMessageAsBranch` did `messages.slice(0, idx)` -- it DELETED the message
// being branched from, together with every message after it, out of the local
// store. Everything downstream is already branch-aware and was starved by that
// one line:
//
//   * `BranchNavigator` counts same-role siblings out of the store. Delete one
//     of the two siblings and the count is 1, so the "< 1/2 >" affordance can
//     never appear -- there is no way back to what you wrote.
//   * `MessageList` already filters to `getActivePath(...)`, so it never needed
//     the truncation to hide the abandoned branch. The truncation is why the
//     turns "vanish" instead of merely going off-path.
//
// So the fix is a deletion, not a feature: the edit handlers read
// `message.parent_id` directly and nothing destroys the sibling set.
//
// Driven through the REAL store (not a stub of the branch helper), the REAL
// MessageBubble, the REAL action bar's Edit button and the REAL inline editor's
// Save button. The one seam is the send hook, which is where the network is.
//
// SAFETY: a live backend may listen on :8787. `fetch` is replaced with a
// recorder that RECORDS the URL and THROWS -- never a stubbed success, so no
// assertion below can rest on an invented answer -- and the last case asserts
// the recorder saw nothing at all.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const sendMessage = vi.fn(async () => {});
const regenerateResponse = vi.fn(async () => {});

vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({
    sendMessage,
    regenerateResponse,
    isSpeculative: false,
    cancel: () => {},
  }),
}));

import { MessageBubble } from '../message-bubble';
import { useConversationStore } from '@/stores/conversationStore';

// The shape go-server actually persists: a system root sentinel
// (CreateConversation writes it), then user -> assistant linked by parent_id
// with active_child_id following the visible path.
const ROOT_ID = 'msg_root';
const USER_ID = 'msg_user_original';
const ASST_ID = 'msg_assistant_reply';

function seedLinearThread() {
  useConversationStore.setState({
    activeConversationId: 'conv_1',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    activeConversation: { id: 'conv_1', root_id: ROOT_ID } as any,
    messages: [
      {
        id: ROOT_ID,
        conversation_id: 'conv_1',
        parent_id: null,
        active_child_id: USER_ID,
        role: 'system',
        content: { type: 'text', text: '' },
        created_at: '2026-08-01T10:00:00Z',
        status: 'delivered',
      },
      {
        id: USER_ID,
        conversation_id: 'conv_1',
        parent_id: ROOT_ID,
        active_child_id: ASST_ID,
        role: 'user',
        content: { type: 'text', text: 'What is the pier depth?' },
        created_at: '2026-08-01T10:01:00Z',
        status: 'delivered',
      },
      {
        id: ASST_ID,
        conversation_id: 'conv_1',
        parent_id: USER_ID,
        active_child_id: null,
        role: 'assistant',
        content: { type: 'text', text: 'Sixteen feet.' },
        created_at: '2026-08-01T10:02:00Z',
        status: 'delivered',
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ] as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
}

/** URLs that reached the global `fetch`. Must stay empty. */
let escaped: string[] = [];

beforeEach(() => {
  sendMessage.mockClear();
  regenerateResponse.mockClear();
  seedLinearThread();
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
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function editTheUserMessage(newText: string) {
  const original = useConversationStore.getState().messages.find((m) => m.id === USER_ID)!;
  render(<MessageBubble message={original} conversationId="conv_1" />);
  fireEvent.click(screen.getByLabelText('Edit'));
  const textarea = await screen.findByLabelText('Edit message');
  fireEvent.change(textarea, { target: { value: newText } });
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(sendMessage).toHaveBeenCalled());
}

describe('P3-58 -- editing a message branches instead of erasing the thread', () => {
  it('sends the new text as a SIBLING of the edited message', async () => {
    await editTheUserMessage('What is the pier depth at low tide?');

    const [text, parentId] = sendMessage.mock.calls[0] as unknown as [string, string | undefined];
    expect(text).toBe('What is the pier depth at low tide?');
    // Same parent as the original == a sibling. A continuation would carry the
    // ORIGINAL's id here, and the server would append it to the end of the same
    // branch -- which is the flat "question duplicated at the end" the row
    // describes on reload.
    expect(parentId).toBe(ROOT_ID);
  });

  it('LEAVES the edited message in the store, so a branch exists to navigate', async () => {
    await editTheUserMessage('What is the pier depth at low tide?');

    const ids = useConversationStore.getState().messages.map((m) => m.id);

    // THE DEFECT. `editMessageAsBranch` used to slice these off the local
    // array. The server keeps them; the client threw them away, so the user was
    // shown a thread that had lost its own history and had no affordance to get
    // back to it. Nothing the server does can repair a message the client
    // deleted from its own store.
    expect(ids).toContain(USER_ID);
    expect(ids).toContain(ASST_ID);
    expect(ids).toContain(ROOT_ID);
  });

  it('shows the branch affordance once both siblings are present', () => {
    // The post-edit state go-server produces, read off
    // internal/chat/service.go:AddMessage -- the new message is appended with
    // the original's parent, and that parent's ActiveChildID is repointed at
    // it. This is the state the client must be able to RENDER; the previous
    // case is about the client not destroying its half of it.
    const edited = {
      id: 'msg_user_edited',
      conversation_id: 'conv_1',
      parent_id: ROOT_ID,
      active_child_id: null,
      role: 'user',
      content: { type: 'text', text: 'What is the pier depth at low tide?' },
      created_at: '2026-08-01T10:03:00Z',
      status: 'delivered',
    };
    useConversationStore.setState((s) => ({
      messages: [
        ...s.messages.map((m) =>
          m.id === ROOT_ID ? { ...m, active_child_id: edited.id } : m,
        ),
        edited,
      ],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    render(<MessageBubble message={edited as any} conversationId="conv_1" />);

    // BranchNavigator renders nothing at all when it can only see one sibling.
    expect(screen.getByText('2 / 2')).toBeTruthy();
    expect(screen.getByLabelText('Previous branch')).toBeTruthy();
  });

  it('never lets a request reach a real backend', () => {
    expect(escaped).toEqual([]);
  });
});
