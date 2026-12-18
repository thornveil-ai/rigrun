// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import type { Message } from '@rigrun/chat-engine';
import { conversationVisiblePath } from '../visible-path';

function makeMsg(
  id: string,
  role: 'user' | 'assistant' | 'system',
  parentId: string | null,
  activeChildId: string | null,
): Message {
  return {
    id,
    conversation_id: 'conv-1',
    parent_id: parentId,
    active_child_id: activeChildId,
    role,
    content: { type: 'text', text: id },
    created_at: '2026-08-01T10:00:00Z',
    status: 'delivered',
  } as unknown as Message;
}

describe('B7 — conversationVisiblePath without the root message loaded', () => {
  it('follows the active branch when the root message is missing', () => {
    const ROOT = 'msg_root';
    const messages: Message[] = [
      makeMsg('u1', 'user', ROOT, 'a1'),
      makeMsg('a1', 'assistant', 'u1', null),
      makeMsg('u2', 'user', ROOT, 'a2'),
      makeMsg('a2', 'assistant', 'u2', null),
    ];

    const path = conversationVisiblePath(messages, ROOT);
    expect(path.map((m) => m.id)).toEqual(['u2', 'a2']);
  });
});
