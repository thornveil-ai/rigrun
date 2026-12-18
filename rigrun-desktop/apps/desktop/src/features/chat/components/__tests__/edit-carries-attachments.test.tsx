// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-84, third half: "The same class, more visibly: editing a message
// silently discards its attachment."
//
// Retry and Regenerate were fixed by reading the ids out of
// `metadata.attachments` -- they are in the object the code was already
// reading, one level down, under a different name. `handleEditSave` was not: it
// called `sendMessage(newContent, parentId)` with no attachment arguments at
// all. The editor shows the chip and a banner promising a branch, the saved
// message arrives with no metadata, and the model answers "Please provide the
// document" about a file the UI is still displaying.
//
// Driven through the REAL MessageBubble, the REAL action bar's Edit button and
// the REAL inline editor's Save button. The seams are the send hook (where the
// network would be) and the conversation store's branch helper.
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

const MSG_ID = 'msg_withattachment';
const FILE_ID = 'file_1a5bfeed';
// FINISH.md P3-58: this fixture had no `parent_id`, and the store action it
// leaned on -- `editMessageAsBranch`, stubbed in beforeEach to answer
// "parent_of_<id>" -- is gone. Its body truncated the local transcript from the
// edited message onward, deleting one of the two siblings an edit creates,
// which is what made an edit read as data loss. The handlers read
// `message.parent_id` directly now, so the fixture carries the field the server
// always sets and the assertion reads it instead of a stub's invention. The
// subject of this file (both halves of the attachment) is untouched.
const PARENT_ID = 'msg_root';

const userMessage = {
  id: MSG_ID,
  conversation_id: 'conv_1',
  parent_id: PARENT_ID,
  role: 'user',
  content: { type: 'text', text: 'What does this memo say?' },
  created_at: '2026-08-01T10:00:00Z',
  status: 'delivered',
  // The shape the send path actually persists -- `attachments`, with the id
  // under `fileId`. `metadata.fileIds` (which the old handlers read) is never
  // written by anything.
  metadata: {
    attachments: [
      { fileId: FILE_ID, name: 'orchid-memo.txt', size: 2048, mimeType: 'text/plain' },
    ],
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;

beforeEach(() => {
  sendMessage.mockClear();
  useConversationStore.setState({
    messages: [userMessage],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
});

afterEach(() => {
  cleanup();
});

describe('editing a message that has an attachment', () => {
  it('carries the attachment into the new branch instead of dropping it', async () => {
    render(<MessageBubble message={userMessage} conversationId="conv_1" />);

    fireEvent.click(screen.getByLabelText('Edit'));
    const textarea = await screen.findByLabelText('Edit message');
    fireEvent.change(textarea, { target: { value: 'What does the memo say about pier sixteen?' } });
    fireEvent.click(screen.getByText('Save'));

    await waitFor(() => expect(sendMessage).toHaveBeenCalled());

    const [text, parentId, fileIds, metadata] = sendMessage.mock.calls[0] as unknown as [
      string,
      string | undefined,
      string[] | undefined,
      Record<string, unknown> | undefined,
    ];

    expect(text).toBe('What does the memo say about pier sixteen?');
    expect(parentId).toBe(PARENT_ID);

    // The REQUEST half: without this the model is asked a question about a
    // document it was never sent, while the UI keeps showing the chip.
    expect(fileIds).toEqual([FILE_ID]);

    // The PERSISTED half: without this the edited message lands with no
    // metadata, so the new branch's own Retry has nothing to read and the same
    // bug reappears one turn later. Sending one without the other fixes this
    // turn and re-breaks the next.
    expect(metadata).toMatchObject({
      attachments: [expect.objectContaining({ fileId: FILE_ID, name: 'orchid-memo.txt' })],
    });
  });

  it('a message with no attachment sends no attachment arguments', async () => {
    // The guard on the fix: `fileIds` must stay undefined rather than becoming
    // an empty array, because useSendMessage only puts `file_ids` on the wire
    // when the array is non-empty and an empty one would be a claim about
    // attachments that do not exist.
    const plain = { ...userMessage, id: 'msg_plain', metadata: undefined };
    useConversationStore.setState({ messages: [plain] } as never);

    render(<MessageBubble message={plain} conversationId="conv_1" />);

    fireEvent.click(screen.getByLabelText('Edit'));
    fireEvent.change(await screen.findByLabelText('Edit message'), {
      target: { value: 'changed' },
    });
    fireEvent.click(screen.getByText('Save'));

    await waitFor(() => expect(sendMessage).toHaveBeenCalled());
    const [, , fileIds, metadata] = sendMessage.mock.calls[0] as unknown as [
      string,
      string | undefined,
      string[] | undefined,
      Record<string, unknown> | undefined,
    ];
    expect(fileIds).toBeUndefined();
    expect(metadata).toBeUndefined();
  });
});
