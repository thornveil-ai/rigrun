// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEMO_CONVERSATIONS, type DemoConversation, type DemoMessage } from './demo-data';

export interface ConversationMeta {
  id: string;
  title: string;
  model: string;
  preview: string;
  project_id: string | null;
  pinned: boolean;
  archived: boolean;
  message_count: number;
  total_tokens: number;
  total_cost: number;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: string;
  conversation_id: string;
  parent_id: string | null;
  active_child_id: string | null;
  role: 'user' | 'assistant';
  content: { type: 'text'; text: string };
  model: string | null;
  tier: string | null;
  tokens_input: number | null;
  tokens_output: number | null;
  cost: number | null;
  created_at: string;
  edited_at: string | null;
  status: string;
  metadata: unknown | null;
}

interface ConversationState {
  meta: ConversationMeta;
  messages: Message[];
}

let idCounter = 1000;
function genId(): string {
  return `demo-${Date.now()}-${idCounter++}`;
}

function demoMsgToMessage(dm: DemoMessage, convId: string, index: number, allMsgs: DemoMessage[]): Message {
  const prevId = index > 0 ? allMsgs[index - 1].id : null;
  const nextId = index < allMsgs.length - 1 ? allMsgs[index + 1].id : null;
  return {
    id: dm.id,
    conversation_id: convId,
    parent_id: prevId,
    active_child_id: nextId,
    role: dm.role,
    content: { type: 'text', text: dm.content },
    model: dm.model ?? null,
    tier: 'local',
    tokens_input: dm.role === 'user' ? (dm.token_count ?? 50) : null,
    tokens_output: dm.role === 'assistant' ? (dm.token_count ?? 200) : null,
    cost: 0,
    created_at: new Date(Date.now() - (allMsgs.length - index) * 60000).toISOString(),
    edited_at: null,
    status: 'completed',
    metadata: null,
  };
}

class DemoConversationManager {
  private conversations = new Map<string, ConversationState>();

  constructor() {
    for (const dc of DEMO_CONVERSATIONS) {
      const messages = dc.messages.map((m, i, arr) => demoMsgToMessage(m, dc.id, i, arr));
      const lastMsg = messages[messages.length - 1];
      this.conversations.set(dc.id, {
        meta: {
          id: dc.id,
          title: dc.title,
          model: dc.model,
          preview: lastMsg?.content.text.slice(0, 80) ?? '',
          project_id: null,
          pinned: false,
          archived: false,
          message_count: messages.length,
          total_tokens: messages.length * 150,
          total_cost: 0,
          created_at: dc.created_at,
          updated_at: dc.updated_at,
        },
        messages,
      });
    }
  }

  listConversations(): { items: ConversationMeta[]; next_cursor: string | null } {
    const items = Array.from(this.conversations.values())
      .map(c => c.meta)
      .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
    return { items, next_cursor: null };
  }

  getConversation(id: string) {
    const c = this.conversations.get(id);
    if (!c) return null;
    return { ...c.meta, messages: c.messages };
  }

  getMessages(id: string): { items: Message[]; next_cursor: string | null } {
    const c = this.conversations.get(id);
    if (!c) return { items: [], next_cursor: null };
    return { items: c.messages, next_cursor: null };
  }

  createConversation(title: string, model: string): ConversationMeta {
    const id = genId();
    const now = new Date().toISOString();
    const meta: ConversationMeta = {
      id,
      title: title || 'New Conversation',
      model: model || 'gemma4:e4b',
      preview: '',
      project_id: null,
      pinned: false,
      archived: false,
      message_count: 0,
      total_tokens: 0,
      total_cost: 0,
      created_at: now,
      updated_at: now,
    };
    this.conversations.set(id, { meta, messages: [] });
    return meta;
  }

  addMessage(convId: string, role: 'user' | 'assistant', content: string, parentId?: string | null): Message {
    const c = this.conversations.get(convId);
    if (!c) throw new Error(`Conversation ${convId} not found`);

    const id = genId();
    const now = new Date().toISOString();
    const msg: Message = {
      id,
      conversation_id: convId,
      parent_id: parentId ?? (c.messages.length > 0 ? c.messages[c.messages.length - 1].id : null),
      active_child_id: null,
      role,
      content: { type: 'text', text: content },
      model: role === 'assistant' ? c.meta.model : null,
      tier: 'local',
      tokens_input: role === 'user' ? Math.ceil(content.length / 4) : null,
      tokens_output: role === 'assistant' ? Math.ceil(content.length / 4) : null,
      cost: 0,
      created_at: now,
      edited_at: null,
      status: 'completed',
      metadata: null,
    };

    // Update parent's active_child_id
    if (c.messages.length > 0) {
      c.messages[c.messages.length - 1].active_child_id = id;
    }

    c.messages.push(msg);
    c.meta.message_count = c.messages.length;
    c.meta.updated_at = now;
    c.meta.preview = content.slice(0, 80);
    return msg;
  }

  updateConversation(id: string, updates: Partial<ConversationMeta>): ConversationMeta | null {
    const c = this.conversations.get(id);
    if (!c) return null;
    Object.assign(c.meta, updates, { updated_at: new Date().toISOString() });
    return c.meta;
  }

  deleteConversation(id: string): boolean {
    return this.conversations.delete(id);
  }
}

export const demoManager = new DemoConversationManager();
