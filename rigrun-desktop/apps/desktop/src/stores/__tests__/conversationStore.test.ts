// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    // Mirrors the real helper: reads the status the sanitizer attached.
    apiErrorStatus: (err: unknown) =>
      err instanceof Error ? (err as Error & { status?: number }).status : undefined,
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

vi.mock('@/lib/secure-storage', () => ({
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
}));

// Mock dependent stores that conversationStore imports
vi.mock('@/stores/contentPanelStore', () => ({
  useContentPanelStore: {
    getState: vi.fn().mockReturnValue({ close: vi.fn() }),
  },
}));

vi.mock('@/stores/researchStore', () => ({
  useResearchStore: {
    getState: vi.fn().mockReturnValue({
      reset: vi.fn(),
      snapshotForConversation: vi.fn(),
      hydrateForConversation: vi.fn(),
    }),
  },
}));

// Mock sanitize — pass-through by default so we can test sanitization behavior
vi.mock('@rigrun/shared/sanitize', () => ({
  sanitizeTextInput: vi.fn((s: string) => s),
  // FINISH.md P0-1681: ingestMessage now filters stored message text.
  // Pass-through here -- the filter has its own tests.
  sanitizeMessageText: vi.fn((s: string) => s),
}));

import type {
  Conversation,
  ConversationMeta,
  Message,
  MessageContent,
  PagedResult,
} from '@rigrun/chat-engine';
import { getActivePath } from '@rigrun/chat-engine';
import { conversationVisiblePath } from '@/features/chat/visible-path';
import { useConversationStore, isEmptyConversation } from '../conversationStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConversationMeta(
  overrides: Partial<ConversationMeta> = {},
): ConversationMeta {
  return {
    id: 'conv-1',
    title: 'Test Conversation',
    model: 'claude-3-opus',
    preview: 'Hello world',
    project_id: null,
    pinned: false,
    archived: false,
    message_count: 5,
    total_tokens: 1000,
    total_cost: 0.01,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeConversation(
  overrides: Partial<Conversation> = {},
): Conversation {
  return {
    id: 'conv-1',
    user_id: 'user-1',
    title: 'Test Conversation',
    model: 'claude-3-opus',
    system_prompt: '',
    classification: 'UNCLASSIFIED',
    folder_id: null,
    project_id: null,
    pinned: false,
    archived: false,
    deleted_at: null,
    tags: [],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    message_count: 0,
    total_tokens: 0,
    total_cost: 0,
    root_id: 'root-1',
    active_path: [],
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    conversation_id: 'conv-1',
    parent_id: null,
    active_child_id: null,
    role: 'user',
    content: { type: 'text', text: 'Hello' },
    model: null,
    tier: null,
    tokens_input: null,
    tokens_output: null,
    cost: null,
    created_at: '2026-01-01T00:00:00Z',
    edited_at: null,
    status: 'sent',
    metadata: null,
    ...overrides,
  };
}

function makeTextContent(text: string): MessageContent {
  return { type: 'text', text };
}

function makePagedResult<T>(
  items: T[],
  next_cursor: string | null = null,
): PagedResult<T> {
  return {
    items,
    next_cursor,
    prev_cursor: null,
    total: items.length,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('conversationStore — Zustand store for conversation/message state', () => {
  beforeEach(() => {
    useConversationStore.getState().reset();
    mockApiFetch.mockReset();
  });

  // --------------------------------------------------------------------------
  // 1. Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with empty conversations, no active conversation, no error, and not loading', () => {
      const state = useConversationStore.getState();
      expect(state.conversations).toEqual([]);
      expect(state.activeConversationId).toBeNull();
      expect(state.activeConversation).toBeNull();
      expect(state.messages).toEqual([]);
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
      expect(state.searchQuery).toBe('');
      expect(state.sortBy).toBe('updated');
      expect(state.sortOrder).toBe('desc');
      expect(state.hasMoreConversations).toBe(false);
      expect(state.nextConversationCursor).toBeNull();
      expect(state.loadingMoreConversations).toBe(false);
      expect(state.hasMoreMessages).toBe(false);
      expect(state.nextMessageCursor).toBeNull();
      expect(state.loadingMoreMessages).toBe(false);
      expect(state.pendingModel).toBe('auto');
    });
  });

  // --------------------------------------------------------------------------
  // 2. fetchConversations — success
  // --------------------------------------------------------------------------

  describe('fetchConversations', () => {
    it('should populate conversations array from API response', async () => {
      const c1 = makeConversationMeta({ id: 'conv-1', title: 'First' });
      const c2 = makeConversationMeta({ id: 'conv-2', title: 'Second' });
      mockApiFetch.mockResolvedValueOnce(makePagedResult([c1, c2]));

      await useConversationStore.getState().fetchConversations();

      const state = useConversationStore.getState();
      expect(state.conversations).toHaveLength(2);
      expect(state.conversations[0].id).toBe('conv-1');
      expect(state.conversations[1].id).toBe('conv-2');
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });

    // --------------------------------------------------------------------------
    // 3. fetchConversations — error
    // --------------------------------------------------------------------------

    it('should set error field on fetch failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Network error'));

      await useConversationStore.getState().fetchConversations();

      const state = useConversationStore.getState();
      expect(state.error).toBe('Network error');
      expect(state.isLoading).toBe(false);
      expect(state.conversations).toEqual([]);
    });

    it('should set hasMoreConversations when next_cursor is present', async () => {
      const items = [makeConversationMeta({ id: 'conv-1' })];
      mockApiFetch.mockResolvedValueOnce(makePagedResult(items, 'cursor-abc'));

      await useConversationStore.getState().fetchConversations();

      const state = useConversationStore.getState();
      expect(state.hasMoreConversations).toBe(true);
      expect(state.nextConversationCursor).toBe('cursor-abc');
    });
  });

  // --------------------------------------------------------------------------
  // 4. createConversation — success
  // --------------------------------------------------------------------------

  describe('createConversation', () => {
    it('should return conversation and prepend to list on success', async () => {
      const existing = makeConversationMeta({ id: 'conv-existing' });
      useConversationStore.setState({ conversations: [existing] });

      const created = makeConversation({ id: 'conv-new', title: 'New Chat' });
      mockApiFetch.mockResolvedValueOnce(created);

      const result = await useConversationStore
        .getState()
        .createConversation({ model: 'claude-3-opus', title: 'New Chat' });

      expect(result.id).toBe('conv-new');

      const state = useConversationStore.getState();
      // New conversation prepended to list
      expect(state.conversations[0].id).toBe('conv-new');
      expect(state.conversations[1].id).toBe('conv-existing');
      expect(state.activeConversationId).toBe('conv-new');
      expect(state.activeConversation?.id).toBe('conv-new');
      expect(state.messages).toEqual([]);
      expect(state.isLoading).toBe(false);
    });

    it('should set error and re-throw on creation failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Create failed'));

      await expect(
        useConversationStore
          .getState()
          .createConversation({ model: 'claude-3-opus' }),
      ).rejects.toThrow('Create failed');

      expect(useConversationStore.getState().error).toBe('Create failed');
      expect(useConversationStore.getState().isLoading).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // 5. setActiveConversation — sets activeConversationId and fetches messages
  // --------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Message window — data-loss regressions
  //
  // The 200-message in-memory cap evicts from the FRONT. Two ways that turned
  // into user-visible data loss, both fixed:
  //   * appending (send/regenerate) evicted history while leaving
  //     hasMoreMessages=false and no cursor, so it was unrecoverable
  //   * paging PREPENDED a page and then sliced the front, discarding exactly
  //     what had just been fetched
  // -------------------------------------------------------------------------
  describe('message window', () => {
    function manyMessages(n: number, prefix = 'm'): Message[] {
      return Array.from({ length: n }, (_, i) =>
        makeMessage({ id: `${prefix}-${i}`, conversation_id: 'conv-win' }),
      );
    }

    it('keeps evicted history reachable after an append that overflows the cap', async () => {
      // A fully-loaded long conversation: everything in memory, nothing more
      // on the server as far as the store knows.
      useConversationStore.setState({
        activeConversationId: 'conv-win',
        messages: manyMessages(300),
        hasMoreMessages: false,
        nextMessageCursor: null,
      });

      const appended = makeMessage({ id: 'brand-new', conversation_id: 'conv-win' });
      mockApiFetch.mockResolvedValueOnce(appended);

      await useConversationStore.getState().addMessage({
        conversation_id: 'conv-win',
        content: makeTextContent('hi'),
      } as never);

      const st = useConversationStore.getState();

      // The cap still applies.
      expect(st.messages.length).toBeLessThanOrEqual(200);

      // But the eviction must be RECOVERABLE. Before the fix these stayed
      // false/null, so the dropped turns were simply gone.
      expect(st.hasMoreMessages).toBe(true);
      expect(st.nextMessageCursor).toBe(st.messages[0]?.id);
      expect(st.nextMessageCursor).not.toBeNull();
    });

    it('does not discard a freshly paged-in page once at the cap', async () => {
      useConversationStore.setState({
        activeConversationId: 'conv-win',
        messages: manyMessages(200, 'recent'),
        hasMoreMessages: true,
        nextMessageCursor: 'recent-0',
        loadingMoreMessages: false,
      });

      const older = manyMessages(50, 'older');
      mockApiFetch.mockResolvedValueOnce(makePagedResult(older, null));

      await useConversationStore.getState().loadMoreMessages();

      const st = useConversationStore.getState();

      // The whole point: the page the user asked for is present.
      expect(st.messages.some((m) => m.id === 'older-0')).toBe(true);
      expect(st.messages.some((m) => m.id === 'older-49')).toBe(true);

      // And it grew. Before the fix this stayed at exactly 200 forever,
      // re-fetching and discarding the same page on every scroll-up.
      expect(st.messages.length).toBe(250);
    });
  });

  // --------------------------------------------------------------------------
  // FINISH.md P0-920, swept from `listAllConversationIds` into this file.
  //
  // `pageCursorState` states the rule for CONVERSATIONS: `next_cursor` is
  // absent on the last page because Go declares it `omitempty`, so an absent
  // key must read as "no more". Both MESSAGE paging paths re-derived it as
  // `next_cursor !== null || items.length >= PAGE_SIZE`, and `undefined !==
  // null` is true -- so `hasMoreMessages` latched true at the top of every
  // conversation and message-list.tsx's sentinel re-requested an empty page on
  // every scroll event, with no "beginning of conversation" ever shown.
  //
  // The fixture here OMITS the key, which is what the server marshals. A
  // fixture that writes `next_cursor: null` cannot see this defect, and the
  // one in this file did exactly that.
  // --------------------------------------------------------------------------
  describe('message paging ends where the server says it ends', () => {
    function manyMessages(n: number, prefix = 'm'): Message[] {
      return Array.from({ length: n }, (_, i) =>
        makeMessage({ id: `${prefix}-${i}`, conversation_id: 'conv-1' }),
      );
    }

    /** A page the way `handleListMessages` marshals the OLDEST one: no key. */
    function oldestPage(items: Message[]): unknown {
      return { items, prev_cursor: null, total: items.length };
    }

    it('loadMoreMessages stops on the oldest page even when it is exactly full', async () => {
      // Exactly PAGE_SIZE items is the case the `items.length >= PAGE_SIZE`
      // half of the old predicate got wrong on its own.
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        messages: manyMessages(10, 'recent'),
        hasMoreMessages: true,
        nextMessageCursor: 'recent-0',
        loadingMoreMessages: false,
      });
      mockApiFetch.mockResolvedValueOnce(oldestPage(manyMessages(50, 'older')));

      await useConversationStore.getState().loadMoreMessages();

      const st = useConversationStore.getState();
      expect(st.messages.some((m) => m.id === 'older-0')).toBe(true);
      expect(st.hasMoreMessages).toBe(false);
      expect(st.nextMessageCursor).toBeNull();
    });

    it('loadOlderMessages stops on the oldest page, so the sentinel disarms', async () => {
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        messages: manyMessages(10, 'recent'),
        hasMoreMessages: true,
        nextMessageCursor: 'recent-0',
        loadingMoreMessages: false,
      });
      mockApiFetch.mockResolvedValueOnce(oldestPage(manyMessages(50, 'older')));

      await useConversationStore.getState().loadOlderMessages('conv-1', 'recent-0');

      const st = useConversationStore.getState();
      expect(st.hasMoreMessages).toBe(false);
      expect(st.nextMessageCursor).toBeNull();
      // And a second sentinel fire issues NO request: the store's own guard
      // is what stops the loop, not the server answering an empty page.
      const before = mockApiFetch.mock.calls.length;
      await useConversationStore.getState().loadOlderMessages('conv-1', 'older-0');
      expect(mockApiFetch.mock.calls.length).toBe(before);
    });

    it('keeps paging when the server DID send a cursor, using the server value', async () => {
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        messages: manyMessages(10, 'recent'),
        hasMoreMessages: true,
        nextMessageCursor: 'recent-0',
        loadingMoreMessages: false,
      });
      mockApiFetch.mockResolvedValueOnce({
        items: manyMessages(50, 'older'),
        next_cursor: 'older-0',
        prev_cursor: null,
        total: 50,
      });

      await useConversationStore.getState().loadMoreMessages();

      const st = useConversationStore.getState();
      expect(st.hasMoreMessages).toBe(true);
      expect(st.nextMessageCursor).toBe('older-0');
    });
  });

  describe('setActiveConversation', () => {
    it('should set activeConversationId and populate messages from embedded response', async () => {
      const conv = makeConversation({ id: 'conv-1', title: 'Active' });
      const msg1 = makeMessage({ id: 'msg-1', conversation_id: 'conv-1' });
      const msg2 = makeMessage({
        id: 'msg-2',
        conversation_id: 'conv-1',
        role: 'assistant',
        content: makeTextContent('Hi there'),
      });

      mockApiFetch.mockResolvedValueOnce({ ...conv, messages: [msg1, msg2] });

      await useConversationStore.getState().setActiveConversation('conv-1');

      const state = useConversationStore.getState();
      expect(state.activeConversationId).toBe('conv-1');
      expect(state.activeConversation?.id).toBe('conv-1');
      expect(state.messages).toHaveLength(2);
      expect(state.messages[0].id).toBe('msg-1');
      expect(state.messages[1].id).toBe('msg-2');
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });

    it('should set error on fetch failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Not found'));

      await useConversationStore.getState().setActiveConversation('conv-bad');

      const state = useConversationStore.getState();
      expect(state.error).toBe('Not found');
      expect(state.isLoading).toBe(false);
    });

    it('rolls back to home state on 404 instead of stranding a dead view (PR#46 review)', async () => {
      const gone: Error & { status?: number } = new Error('The requested resource was not found.');
      gone.status = 404;
      mockApiFetch.mockRejectedValueOnce(gone);

      await useConversationStore.getState().setActiveConversation('conv-deleted');

      const state = useConversationStore.getState();
      // The pre-fetch commit of activeConversationId must be rolled back,
      // with no error banner — the empty home is the correct end state.
      expect(state.activeConversationId).toBeNull();
      expect(state.activeConversation).toBeNull();
      expect(state.messages).toEqual([]);
      expect(state.error).toBeNull();
      expect(state.isLoading).toBe(false);
    });

    // --------------------------------------------------------------------------
    // 6. setActiveConversation(null) equivalent — clearing active conversation
    // --------------------------------------------------------------------------
    // Note: The store's setActiveConversation takes a string (not null).
    // Clearing active state is done by deleteConversation or reset.
    // We test that switching conversations clears the previous one's messages.
    it('should clear previous messages when switching to a different conversation', async () => {
      // Set up first conversation as active
      useConversationStore.setState({
        activeConversationId: 'conv-old',
        messages: [
          makeMessage({ id: 'old-msg', conversation_id: 'conv-old' }),
        ],
        conversations: [
          makeConversationMeta({
            id: 'conv-old',
            title: 'Old Chat',
            message_count: 1,
          }),
        ],
      });

      const newConv = makeConversation({ id: 'conv-new' });
      mockApiFetch.mockResolvedValueOnce({ ...newConv, messages: [] });

      await useConversationStore.getState().setActiveConversation('conv-new');

      const state = useConversationStore.getState();
      expect(state.activeConversationId).toBe('conv-new');
      expect(state.messages).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // 7. deleteConversation
  // --------------------------------------------------------------------------

  describe('deleteConversation', () => {
    it('should remove conversation from list and clear active if it was the active one', async () => {
      const c1 = makeConversationMeta({ id: 'conv-del' });
      const c2 = makeConversationMeta({ id: 'conv-keep' });
      useConversationStore.setState({
        conversations: [c1, c2],
        activeConversationId: 'conv-del',
        activeConversation: makeConversation({ id: 'conv-del' }),
        messages: [makeMessage({ id: 'msg-1', conversation_id: 'conv-del' })],
      });

      mockApiFetch.mockResolvedValueOnce(undefined);

      await useConversationStore.getState().deleteConversation('conv-del');

      const state = useConversationStore.getState();
      expect(state.conversations).toHaveLength(1);
      expect(state.conversations[0].id).toBe('conv-keep');
      expect(state.activeConversationId).toBeNull();
      expect(state.activeConversation).toBeNull();
      expect(state.messages).toEqual([]);
    });

    it('should not clear active conversation if a different conversation is deleted', async () => {
      const c1 = makeConversationMeta({ id: 'conv-1' });
      const c2 = makeConversationMeta({ id: 'conv-2' });
      useConversationStore.setState({
        conversations: [c1, c2],
        activeConversationId: 'conv-1',
        activeConversation: makeConversation({ id: 'conv-1' }),
        messages: [makeMessage({ id: 'msg-1', conversation_id: 'conv-1' })],
      });

      mockApiFetch.mockResolvedValueOnce(undefined);

      await useConversationStore.getState().deleteConversation('conv-2');

      const state = useConversationStore.getState();
      expect(state.conversations).toHaveLength(1);
      expect(state.activeConversationId).toBe('conv-1');
      expect(state.activeConversation?.id).toBe('conv-1');
      expect(state.messages).toHaveLength(1);
    });

    it('should set error and re-throw on deletion failure', async () => {
      useConversationStore.setState({
        conversations: [makeConversationMeta({ id: 'conv-1' })],
      });
      mockApiFetch.mockRejectedValueOnce(new Error('Delete failed'));

      await expect(
        useConversationStore.getState().deleteConversation('conv-1'),
      ).rejects.toThrow('Delete failed');

      expect(useConversationStore.getState().error).toBe('Delete failed');
    });
  });

  // --------------------------------------------------------------------------
  // 8. updateConversation
  // --------------------------------------------------------------------------

  describe('updateConversation', () => {
    it('should update an existing conversation in the list', async () => {
      const original = makeConversationMeta({ id: 'conv-1', title: 'Original' });
      useConversationStore.setState({
        conversations: [original],
        activeConversationId: 'conv-1',
        activeConversation: makeConversation({ id: 'conv-1', title: 'Original' }),
      });

      const updated = makeConversation({
        id: 'conv-1',
        title: 'Updated Title',
        pinned: true,
      });
      mockApiFetch.mockResolvedValueOnce(updated);

      await useConversationStore
        .getState()
        .updateConversation('conv-1', { title: 'Updated Title', pinned: true });

      const state = useConversationStore.getState();
      expect(state.conversations[0].title).toBe('Updated Title');
      expect(state.conversations[0].pinned).toBe(true);
      // Active conversation should also be updated
      expect(state.activeConversation?.title).toBe('Updated Title');
    });

    it('should not update activeConversation if a different conversation is updated', async () => {
      const c1 = makeConversationMeta({ id: 'conv-1', title: 'Active' });
      const c2 = makeConversationMeta({ id: 'conv-2', title: 'Other' });
      useConversationStore.setState({
        conversations: [c1, c2],
        activeConversationId: 'conv-1',
        activeConversation: makeConversation({ id: 'conv-1', title: 'Active' }),
      });

      const updated = makeConversation({ id: 'conv-2', title: 'Other Updated' });
      mockApiFetch.mockResolvedValueOnce(updated);

      await useConversationStore
        .getState()
        .updateConversation('conv-2', { title: 'Other Updated' });

      const state = useConversationStore.getState();
      expect(state.conversations[1].title).toBe('Other Updated');
      expect(state.activeConversation?.title).toBe('Active');
    });

    it('should set error and re-throw on update failure', async () => {
      useConversationStore.setState({
        conversations: [makeConversationMeta({ id: 'conv-1' })],
      });
      mockApiFetch.mockRejectedValueOnce(new Error('Update failed'));

      await expect(
        useConversationStore
          .getState()
          .updateConversation('conv-1', { title: 'Bad' }),
      ).rejects.toThrow('Update failed');

      expect(useConversationStore.getState().error).toBe('Update failed');
    });
  });

  // --------------------------------------------------------------------------
  // 9. addMessage
  // --------------------------------------------------------------------------

  describe('addMessage', () => {
    it('should add an optimistic message and resolve with the real message from API', async () => {
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        activeConversation: makeConversation({ id: 'conv-1' }),
        messages: [],
        conversations: [makeConversationMeta({ id: 'conv-1', message_count: 0 })],
      });

      const realMsg = makeMessage({
        id: 'msg-real-1',
        conversation_id: 'conv-1',
        role: 'user',
        content: makeTextContent('Hello'),
        status: 'sent',
      });
      mockApiFetch.mockResolvedValueOnce(realMsg);

      const result = await useConversationStore.getState().addMessage({
        role: 'user',
        content: makeTextContent('Hello'),
      });

      expect(result.id).toBe('msg-real-1');

      const state = useConversationStore.getState();
      // The optimistic message should be replaced by the real one
      expect(state.messages.find((m) => m.id === 'msg-real-1')).toBeDefined();
      // message_count in conversations meta should be bumped
      expect(state.conversations[0].message_count).toBe(1);
    });

    it('a chat created in this session keeps a walkable tree after an edit', async () => {
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        activeConversation: makeConversation({ id: 'conv-1', root_id: 'root-1' }),
        messages: [],
        conversations: [makeConversationMeta({ id: 'conv-1', message_count: 0 })],
      });

      mockApiFetch.mockResolvedValueOnce(
        makeMessage({
          id: 'u1',
          conversation_id: 'conv-1',
          parent_id: 'root-1',
          role: 'user',
          content: makeTextContent('Why is the sky blue?'),
          status: 'delivered',
        }),
      );
      await useConversationStore.getState().addMessage({
        role: 'user',
        content: makeTextContent('Why is the sky blue?'),
      });

      mockApiFetch.mockResolvedValueOnce(
        makeMessage({
          id: 'u2',
          conversation_id: 'conv-1',
          parent_id: 'root-1',
          role: 'user',
          content: makeTextContent('Why is the sunset red?'),
          status: 'delivered',
        }),
      );
      await useConversationStore.getState().addMessage({
        parent_id: 'root-1',
        role: 'user',
        content: makeTextContent('Why is the sunset red?'),
      });

      const msgs = useConversationStore.getState().messages;
      expect(getActivePath(msgs, 'root-1').map((m) => m.id)).toEqual(['root-1', 'u2']);
      expect(
        conversationVisiblePath(msgs, 'root-1')
          .filter((m) => m.role === 'user')
          .map((m) => m.id),
      ).toEqual(['u2']);
    });

    it('should throw when no active conversation', async () => {
      useConversationStore.setState({ activeConversationId: null });

      await expect(
        useConversationStore.getState().addMessage({
          role: 'user',
          content: makeTextContent('Hello'),
        }),
      ).rejects.toThrow('No active conversation');
    });
  });

  // --------------------------------------------------------------------------
  // 10. deleteMessage
  // --------------------------------------------------------------------------

  describe('deleteMessage', () => {
    it('should remove message from the messages array', async () => {
      const msg1 = makeMessage({ id: 'msg-1' });
      const msg2 = makeMessage({ id: 'msg-2', role: 'assistant' });
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        messages: [msg1, msg2],
      });

      mockApiFetch.mockResolvedValueOnce(undefined);

      await useConversationStore.getState().deleteMessage('msg-1');

      const state = useConversationStore.getState();
      expect(state.messages).toHaveLength(1);
      expect(state.messages[0].id).toBe('msg-2');
    });

    it('should remove streaming placeholder locally without calling API', async () => {
      const streamMsg = makeMessage({ id: 'streaming-abc123' });
      const normalMsg = makeMessage({ id: 'msg-1' });
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        messages: [normalMsg, streamMsg],
      });

      await useConversationStore.getState().deleteMessage('streaming-abc123');

      expect(useConversationStore.getState().messages).toHaveLength(1);
      expect(useConversationStore.getState().messages[0].id).toBe('msg-1');
      // apiFetch should NOT be called for streaming placeholders
      expect(mockApiFetch).not.toHaveBeenCalled();
    });

    it('should throw when no active conversation', async () => {
      useConversationStore.setState({ activeConversationId: null });

      await expect(
        useConversationStore.getState().deleteMessage('msg-1'),
      ).rejects.toThrow('No active conversation');
    });
  });

  // --------------------------------------------------------------------------
  // 11. updateMessageContent
  // --------------------------------------------------------------------------

  describe('updateMessageContent', () => {
    it('should update message content via PUT and replace in messages array', async () => {
      const originalMsg = makeMessage({
        id: 'msg-1',
        conversation_id: 'conv-1',
        content: makeTextContent('Original'),
      });
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        messages: [originalMsg],
      });

      const updatedMsg = makeMessage({
        id: 'msg-1',
        conversation_id: 'conv-1',
        content: makeTextContent('Updated content'),
        edited_at: '2026-01-02T00:00:00Z',
      });
      mockApiFetch.mockResolvedValueOnce(updatedMsg);

      const result = await useConversationStore
        .getState()
        .updateMessageContent('msg-1', makeTextContent('Updated content'));

      expect(result.id).toBe('msg-1');
      expect((result.content as { type: 'text'; text: string }).text).toBe(
        'Updated content',
      );

      const state = useConversationStore.getState();
      expect(state.messages[0].id).toBe('msg-1');
      expect(
        (state.messages[0].content as { type: 'text'; text: string }).text,
      ).toBe('Updated content');
    });

    it('should throw when no active conversation', async () => {
      useConversationStore.setState({ activeConversationId: null });

      await expect(
        useConversationStore
          .getState()
          .updateMessageContent('msg-1', makeTextContent('test')),
      ).rejects.toThrow('No active conversation');
    });
  });

  // --------------------------------------------------------------------------
  // 12. setSearchQuery
  // --------------------------------------------------------------------------

  describe('setSearchQuery', () => {
    it('should set the search query string', () => {
      useConversationStore.getState().setSearchQuery('deployment');

      expect(useConversationStore.getState().searchQuery).toBe('deployment');
    });

    it('should allow clearing the search query', () => {
      useConversationStore.getState().setSearchQuery('something');
      useConversationStore.getState().setSearchQuery('');

      expect(useConversationStore.getState().searchQuery).toBe('');
    });
  });

  // --------------------------------------------------------------------------
  // 13. setSortBy
  // --------------------------------------------------------------------------

  describe('setSortBy', () => {
    it('should set sort field and default to desc order', () => {
      useConversationStore.getState().setSortBy('created');

      const state = useConversationStore.getState();
      expect(state.sortBy).toBe('created');
      expect(state.sortOrder).toBe('desc');
    });

    it('should toggle order to asc when clicking the same sort field twice', () => {
      // Initial state: sortBy='updated', sortOrder='desc'
      // Set to 'updated' again should toggle to 'asc'
      useConversationStore.getState().setSortBy('updated');

      const state = useConversationStore.getState();
      expect(state.sortBy).toBe('updated');
      expect(state.sortOrder).toBe('asc');
    });

    it('should reset to desc when switching to a different sort field', () => {
      // Toggle to asc first
      useConversationStore.getState().setSortBy('updated');
      expect(useConversationStore.getState().sortOrder).toBe('asc');

      // Switch to a different field — should reset to desc
      useConversationStore.getState().setSortBy('title');
      const state = useConversationStore.getState();
      expect(state.sortBy).toBe('title');
      expect(state.sortOrder).toBe('desc');
    });
  });

  // --------------------------------------------------------------------------
  // 14. reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      // Populate with data
      useConversationStore.setState({
        conversations: [makeConversationMeta({ id: 'conv-1' })],
        activeConversationId: 'conv-1',
        activeConversation: makeConversation({ id: 'conv-1' }),
        messages: [makeMessage({ id: 'msg-1' })],
        isLoading: true,
        error: 'some error',
        searchQuery: 'test',
        sortBy: 'title',
        sortOrder: 'asc',
        hasMoreConversations: true,
        nextConversationCursor: 'cursor-1',
        loadingMoreConversations: true,
        hasMoreMessages: true,
        nextMessageCursor: 'msg-cursor',
        loadingMoreMessages: true,
        pendingModel: 'gpt-4',
      });

      useConversationStore.getState().reset();

      const state = useConversationStore.getState();
      expect(state.conversations).toEqual([]);
      expect(state.activeConversationId).toBeNull();
      expect(state.activeConversation).toBeNull();
      expect(state.messages).toEqual([]);
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
      expect(state.searchQuery).toBe('');
      expect(state.sortBy).toBe('updated');
      expect(state.sortOrder).toBe('desc');
      expect(state.hasMoreConversations).toBe(false);
      expect(state.nextConversationCursor).toBeNull();
      expect(state.loadingMoreConversations).toBe(false);
      expect(state.hasMoreMessages).toBe(false);
      expect(state.nextMessageCursor).toBeNull();
      expect(state.loadingMoreMessages).toBe(false);
      expect(state.pendingModel).toBe('auto');
    });
  });

  // --------------------------------------------------------------------------
  // 15. isEmptyConversation
  // --------------------------------------------------------------------------

  describe('isEmptyConversation', () => {
    it('should return true for "New conversation" with 0 messages', () => {
      const meta = makeConversationMeta({
        title: 'New conversation',
        message_count: 0,
      });
      expect(isEmptyConversation(meta)).toBe(true);
    });

    it('should return true for "New Chat" with 0 messages (case-insensitive)', () => {
      const meta = makeConversationMeta({
        title: 'New Chat',
        message_count: 0,
      });
      expect(isEmptyConversation(meta)).toBe(true);
    });

    it('should return true for "Untitled" with 0 messages', () => {
      const meta = makeConversationMeta({
        title: 'Untitled',
        message_count: 0,
      });
      expect(isEmptyConversation(meta)).toBe(true);
    });

    it('should return false when message_count > 0 even with placeholder title', () => {
      const meta = makeConversationMeta({
        title: 'New conversation',
        message_count: 3,
      });
      expect(isEmptyConversation(meta)).toBe(false);
    });

    it('should return false for a custom title with 0 messages', () => {
      const meta = makeConversationMeta({
        title: 'My Custom Chat',
        message_count: 0,
      });
      expect(isEmptyConversation(meta)).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // 16. editMessageAsBranch -- DELETED (FINISH.md P3-58)
  //
  // Three tests lived here and all three were green, because they asserted
  // exactly what the action did: "should truncate messages from the edited
  // message onward", and, for a root edit, `expect(messages).toEqual([])` --
  // the whole transcript gone, written down as the expected result.
  //
  // The action was the P3-58 defect. An edit creates a SIBLING on the server;
  // the truncation deleted the other sibling out of the local store, so
  // BranchNavigator (which counts same-role siblings in that store) had nothing
  // to count and the user was left with a thread that had silently lost its own
  // history. Callers read `message.parent_id` instead, which was the only part
  // of the return value anyone used.
  //
  // The replacement coverage is behavioural rather than unit, because the bug
  // was never visible at this level -- it looked like a correct truncation:
  // features/chat/components/__tests__/p3-58-edit-creates-a-sibling.test.tsx
  // and hooks/__tests__/p3-58-prompt-follows-the-visible-branch.test.ts.
  // --------------------------------------------------------------------------

  // --------------------------------------------------------------------------
  // 17. setPendingModel
  // --------------------------------------------------------------------------

  describe('setPendingModel', () => {
    it('should set the pending model for new conversations', () => {
      useConversationStore.getState().setPendingModel('gpt-4o');

      expect(useConversationStore.getState().pendingModel).toBe('gpt-4o');
    });
  });

  // --------------------------------------------------------------------------
  // 18. regenerateMessage
  // --------------------------------------------------------------------------

  describe('regenerateMessage', () => {
    it('should append the regenerated message from the API', async () => {
      const existingMsg = makeMessage({
        id: 'msg-1',
        conversation_id: 'conv-1',
        role: 'assistant',
      });
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        messages: [existingMsg],
      });

      const regenerated = makeMessage({
        id: 'msg-regen',
        conversation_id: 'conv-1',
        role: 'assistant',
        content: makeTextContent('Regenerated response'),
      });
      mockApiFetch.mockResolvedValueOnce(regenerated);

      const result = await useConversationStore
        .getState()
        .regenerateMessage('msg-1');

      expect(result.id).toBe('msg-regen');
      const state = useConversationStore.getState();
      expect(state.messages).toHaveLength(2);
      expect(state.messages[1].id).toBe('msg-regen');
    });

    it('should throw for streaming placeholder messages', async () => {
      useConversationStore.setState({
        activeConversationId: 'conv-1',
        messages: [makeMessage({ id: 'streaming-abc' })],
      });

      await expect(
        useConversationStore.getState().regenerateMessage('streaming-abc'),
      ).rejects.toThrow('Cannot regenerate a message that is still being saved');
    });

    it('should throw when no active conversation', async () => {
      useConversationStore.setState({ activeConversationId: null });

      await expect(
        useConversationStore.getState().regenerateMessage('msg-1'),
      ).rejects.toThrow('No active conversation');
    });
  });
});
