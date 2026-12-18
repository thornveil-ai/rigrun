// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import type {
  Conversation,
  ConversationMeta,
  Message,
  MessageContent,
  CreateConversationRequest,
  UpdateConversationRequest,
  AddMessageRequest,
  PagedResult,
} from '@rigrun/chat-engine';
import { describeEnvelopeDefect, ingestMessage, ingestMessages } from '@rigrun/chat-engine';
import { apiFetch, apiErrorStatus } from '@/lib/api';
import { sanitizeTextInput } from '@rigrun/shared/sanitize';
import { ClassificationLevel } from '@rigrun/shared';
import { dedupeById } from '@/lib/array-utils';
import { conversationPath, conversationIdFromPath, homePath } from '@/lib/url-utils';
import { registerStoreReset, registerStoreRef } from '@/lib/store-registry';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useResearchStore } from '@/stores/researchStore';
import { useArtifactStore } from '@/stores/artifactStore';

// ---------------------------------------------------------------------------
// SIDE-C03 FIX: Sanitize conversation titles at the ingestion boundary
// (when received from API). Strips bidi, control chars, null bytes.
// ---------------------------------------------------------------------------

function sanitizeConversationMeta(meta: ConversationMeta): ConversationMeta {
  return {
    ...meta,
    title: sanitizeTextInput(meta.title),
    preview: sanitizeTextInput(meta.preview),
    classification: fromStoredClassification(meta.classification),
  };
}

function sanitizeConversation(conv: Conversation): Conversation {
  return {
    ...conv,
    title: sanitizeTextInput(conv.title),
    classification: fromStoredClassification(conv.classification),
  };
}

// ---------------------------------------------------------------------------
// CLASSIFICATION WIRE FORM
// ---------------------------------------------------------------------------

/**
 * FINISH.md P3-168, resolved direction: **UPPERCASE inside the app, lowercase
 * on the wire**, with one named function per direction and both of them below.
 *
 * The row describes the defect: this store mapped classification
 * uppercase->lowercase on WRITE and never normalized on READ, so
 * `activeConversation.classification` was frequently the literal `'cui'` while
 * every enum member, every `CLASSIFICATION_ORDER` lookup and every comparison
 * in the app speaks `'CUI'`. Every client-side comparison therefore had to
 * remember to be case-insensitive, and "the next one written probably will not
 * be".
 *
 * The direction was chosen rather than assumed, and the evidence is countable:
 * `ClassificationLevel`, `CLASSIFICATION_ORDER`, `CLASSIFICATION_MARKINGS`,
 * `CLASSIFICATION_COLORS` and the disclaimer table are all keyed UPPERCASE, and
 * eight independent call sites -- `compliance-footer`, `conversation-header`,
 * `rich-input-container`, `web-search-policy`, `project-card` and
 * `classification-guard` (twice) -- each re-`toUpperCase()` defensively because
 * they could not trust what the store held. Making lowercase canonical inside
 * the app would mean rewriting all of those tables; making uppercase canonical
 * means those defensive calls become redundant instead of load-bearing. The
 * wire form is not negotiable in either case: Go's `chat.ValidClassifications`
 * is lowercase and rejects `"SECRET"` outright.
 *
 * So: `fromStoredClassification` at the ingestion boundary (the same one that
 * already sanitizes titles -- every `set()` in this store that writes a
 * conversation goes through `sanitizeConversation`/`sanitizeConversationMeta`),
 * and `toStoredClassification` on every request body that carries a marking.
 */

/**
 * Convert the server's stored lowercase marking to the app's canonical
 * UPPERCASE form.
 *
 * Unknown values are uppercased rather than replaced, matching
 * `toStoredClassification`'s deliberate passthrough: a marking this table has
 * not been taught is carried unchanged in case rather than rewritten into a
 * different marking (P0-99 is what rewriting looks like -- FOUO stamped
 * CONFIDENTIAL).
 *
 * An ABSENT marking stays absent. `undefined` in, `undefined` out -- it is not
 * turned into 'UNCLASSIFIED'. Empty means the server never recorded a marking,
 * which is a state 33B's export gate deliberately refuses rather than
 * backfills; fabricating one here would defeat that gate from the client side,
 * which is precisely the P3-192 shape.
 */
function fromStoredClassification<T extends string | undefined>(value: T): T {
  if (!value) return value;
  return value.toUpperCase() as T;
}

/**
 * The uppercase->lowercase half, DERIVED from the shared enum rather than
 * hand-listed.
 *
 * This table used to be a literal written inline inside createConversation.
 * P0-102 added a second caller (updateConversation) and the copies were merged;
 * this change removes the remaining hand-maintenance. The repo has three filed
 * instances of exactly this drift -- P3-126 (casing), P0-99 (FOUO mis-mapped to
 * CONFIDENTIAL), P3-158 (enum membership: this table was missing CONFIDENTIAL
 * for as long as the enum was) -- and all three share one root cause, "two
 * hand-maintained enums and no shared source". A table generated from
 * `ClassificationLevel` cannot be missing a member the enum has, so P3-158's
 * shape cannot recur here; adding a level to the enum adds it here.
 *
 * The mapping is `toLowerCase()` for every member, which is exactly Go's wire
 * vocabulary (`unclassified`, `cui`, `fouo`, `confidential`, `secret`,
 * `top_secret`). It is still a lookup rather than a bare `toLowerCase()` call
 * so that "known member" and "value this client has never heard of" stay
 * distinguishable at the one place that could tell them apart.
 */
const CLASSIFICATION_WIRE_FORM: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    Object.values(ClassificationLevel).map((level) => [level, level.toLowerCase()]),
  ),
);

function toStoredClassification(value: string): string {
  // Passthrough, not substitution: an unrecognised marking is lowercased and
  // sent for the server to accept or refuse on its own terms. It is never
  // rewritten into a marking this client DOES recognise, and it is never
  // replaced by a default -- P3-192 is what replacing looks like.
  return CLASSIFICATION_WIRE_FORM[value] ?? value.toLowerCase();
}

// ---------------------------------------------------------------------------
// STORES-F-V2-02: Message window cap to prevent OOM
// ---------------------------------------------------------------------------

const PAGE_SIZE = 50;
const MAX_MESSAGES_IN_MEMORY = 200;

// ---------------------------------------------------------------------------
// FINISH.md P3-45 -- the conversation cursor, and why the old one could not
// have worked even once a caller existed.
//
// Two separate defects, both invisible to `tsc`:
//
// 1. **WRONG PARAMETER NAME.** `loadMoreConversations` sent
//    `?limit=50&cursor=<id>`. The handler that serves this route is
//    `handleChatListConversations` (go-server/internal/server/server.go:1033 ->
//    chat_handlers.go:104), and its cursor parser reads `after` and `before`
//    ONLY (chat_handlers.go:39-55). `cursor` is not a parameter the server has
//    ever had. So every "load more" request was byte-for-byte the FIRST page
//    request, `dedupeById` discarded all 50 duplicates, and the cursor advanced
//    to the same id it already held -- an unbounded no-op loop that grows the
//    list by zero and never terminates. Joining the existing store function to
//    a scroll handler without fixing this would have shipped exactly that.
//
// 2. **`omitempty` vs a non-optional TypeScript field.** Go declares
//    `NextCursor string \`json:"next_cursor,omitempty"\`` (internal/chat/types.go:209),
//    so on the LAST page the key is absent from the JSON entirely. The client
//    type declares `next_cursor: string | null` -- non-optional
//    (packages/chat-engine/src/types.ts:400) -- so the old predicate
//    `result.next_cursor !== null` evaluated `undefined !== null`, which is
//    `true`, and `hasMoreConversations` was therefore true on a single-page
//    corpus of three conversations. This is the same contract break as P3-138.
//
// The server's own signal is exact and needs no heuristic: `paginateMetas`
// (internal/chat/store.go:674-677) sets `NextCursor` if and only if
// `endIdx < total`. So a truthy `next_cursor` means "there are more", full
// stop. The `items.length >= PAGE_SIZE` guess this replaces was wrong in both
// directions -- it claimed more at exactly 50 total, and it was the only thing
// masking defect 2 above.
// ---------------------------------------------------------------------------

/** The query parameter this backend uses for forward cursor pagination. */
export const CONVERSATION_CURSOR_PARAM = 'after';

/**
 * The server's forward cursor, or null when it said there is no more.
 *
 * Truthiness, not `!== null`: the key is ABSENT (undefined) on the last page
 * because of `omitempty`, and Go's zero value for the string is `""`, which is
 * also "no more". Both must read as false.
 *
 * FINISH.md P0-920 swept this. The rule was stated in `pageCursorState` and
 * applied to CONVERSATIONS only; `loadMoreMessages` and `loadOlderMessages`
 * each re-derived it as
 *
 *     msgResult.next_cursor !== null || items.length >= PAGE_SIZE
 *
 * -- the exact predicate the comment above was written to replace, still live
 * two functions down in the same file. `handleListMessages` sets `NextCursor`
 * if and only if `start > 0 && len(page) > 0` (message_handlers.go:142), so on
 * the OLDEST page the key is absent and `undefined !== null` is TRUE.
 * `hasMoreMessages` therefore latched true the first time a user scrolled up
 * and never cleared: `message-list.tsx`'s top sentinel stayed armed at the
 * beginning of every conversation and re-issued `loadOlderMessages` on every
 * scroll event, each answering with an empty page, and the view never said
 * "this is the start". It is one function now, so there is nothing to
 * re-derive.
 */
function serverNextCursor(result: PagedResult<unknown>): string | null {
  return result.next_cursor ? String(result.next_cursor) : null;
}

function pageCursorState(result: PagedResult<unknown>): {
  hasMoreConversations: boolean;
  nextConversationCursor: string | null;
} {
  const cursor = serverNextCursor(result);
  return { hasMoreConversations: cursor !== null, nextConversationCursor: cursor };
}

/**
 * Evict oldest messages if the window exceeds MAX_MESSAGES_IN_MEMORY.
 *
 * Eviction is a memory guard and is fine ON ITS OWN. What is not fine is
 * evicting without telling the caller, which is how this produced two
 * user-visible data-loss bugs:
 *
 *  1. APPEND (send / regenerate). setActiveConversation loads every message
 *     and sets hasMoreMessages=false when the count matches. Sending one
 *     message into a 500-message conversation then dropped 301 of them with
 *     hasMoreMessages still false and no cursor — the root was evicted, so
 *     getActivePath() returned [] and there was no path back. The LLM history
 *     built from the same array was truncated to match.
 *
 *  2. PREPEND (paging). "Load older" fetched a page, put it at the FRONT, and
 *     then sliced from the front — discarding exactly what was just fetched.
 *     Past 200 messages, scrolling up re-fetched the same page forever.
 *
 * Returns whether anything was dropped so callers can keep the conversation
 * recoverable.
 */
function enforceMessageWindow(msgs: Message[]): { messages: Message[]; evicted: boolean } {
  if (msgs.length <= MAX_MESSAGES_IN_MEMORY) return { messages: msgs, evicted: false };
  return { messages: msgs.slice(msgs.length - MAX_MESSAGES_IN_MEMORY), evicted: true };
}

/**
 * State patch for an append that may have evicted history.
 *
 * When eviction happens, older messages exist on the server but are no longer
 * in memory — so paging must be re-armed, pointing at the oldest message we
 * still hold. Without this the evicted turns are simply gone from the UI.
 */
function appendWithWindow(
  msgs: Message[],
): { messages: Message[]; hasMoreMessages?: boolean; nextMessageCursor?: string | null } {
  const { messages, evicted } = enforceMessageWindow(msgs);
  if (!evicted) return { messages };
  return {
    messages,
    hasMoreMessages: true,
    nextMessageCursor: messages[0]?.id ?? null,
  };
}

// ---------------------------------------------------------------------------
// STORES-F-V2-08: Message send queue for sequential processing
// ---------------------------------------------------------------------------

interface QueueItem {
  id: string;
  req: AddMessageRequest;
  resolve: (msg: Message) => void;
  reject: (err: Error) => void;
}

const sendQueues = new Map<string, QueueItem[]>();
const sendInProgress = new Map<string, boolean>();

// ---------------------------------------------------------------------------
// Store types
// ---------------------------------------------------------------------------

type SortField = 'updated' | 'created' | 'title' | 'cost';
type SortOrder = 'asc' | 'desc';

export interface ConversationStore {
  // State
  conversations: ConversationMeta[];
  activeConversationId: string | null;
  activeConversation: Conversation | null;
  messages: Message[];
  isLoading: boolean;
  error: string | null;
  searchQuery: string;
  sortBy: SortField;
  sortOrder: SortOrder;

  /** Model selected before a conversation exists (used when creating new chats). */
  pendingModel: string;
  setPendingModel: (model: string) => void;

  // STORES-F-V2-03: Pagination state for conversations
  hasMoreConversations: boolean;
  nextConversationCursor: string | null;
  loadingMoreConversations: boolean;
  /**
   * FINISH.md P3-45/P3-54. The server's count of ALL of this user's
   * conversations, not just the loaded page (`PagedResult.total`, which has no
   * `omitempty`, so it is always present). Two things need it: the list has to
   * be able to say "50 of 1,594" rather than implying 50 is all there is, and
   * client-side sort has to be able to say it is sorting a subset.
   * `null` means "not fetched yet" — never 0, which is a real answer.
   */
  totalConversations: number | null;

  // STORES-F-V2-02: Pagination state for messages
  hasMoreMessages: boolean;
  nextMessageCursor: string | null;
  loadingMoreMessages: boolean;

  // Conversation actions
  fetchConversations: () => Promise<void>;
  fetchArchivedConversations: () => Promise<ConversationMeta[]>;
  loadMoreConversations: () => Promise<void>;
  createConversation: (req: CreateConversationRequest) => Promise<Conversation>;
  setActiveConversation: (id: string) => Promise<void>;
  /**
   * Return to the "no active conversation" home state with the SAME
   * bookkeeping setActiveConversation performs when switching away
   * (streaming-message cache snapshot, research snapshot, panel close).
   * updateUrl replaces a /c/{id}/ location with home — used when the
   * conversation is gone (delete, 404); popstate callers pass false
   * because the browser already moved the URL.
   */
  clearActiveConversation: (opts?: { updateUrl?: boolean }) => void;
  updateConversation: (id: string, req: UpdateConversationRequest) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  setSearchQuery: (query: string) => void;
  setSortBy: (sort: SortField) => void;

  // Message actions
  addMessage: (req: AddMessageRequest) => Promise<Message>;
  loadMoreMessages: () => Promise<void>;
  /**
   * Lazy-load older messages for a conversation by ID, anchored BEFORE the
   * given message ID (or created_at timestamp). Unlike loadMoreMessages(),
   * this takes explicit args so callers (e.g. MessageList) do not have to
   * round-trip through store state to determine the anchor.
   *
   * Prepends results into the active conversation's messages array when
   * conversationId matches the active conversation. No-ops otherwise.
   */
  loadOlderMessages: (
    conversationId: string,
    before: string | number,
  ) => Promise<number>;
  /**
   * Updates the message content in-place via PUT. Useful for admin/metadata
   * corrections where branching is not desired.
   */
  updateMessageContent: (msgId: string, content: MessageContent) => Promise<Message>;
  // FINISH.md P3-58: `editMessageAsBranch(msgId)` was removed from here. It
  // claimed to "prepare a branching edit"; its body truncated the local message
  // array from the edited message onward and returned that message's
  // `parent_id`. Only the return value was ever used, and the truncation
  // deleted one of the two siblings an edit creates -- which is what left
  // BranchNavigator with nothing to count and made an edit read as data loss.
  // Callers read `message.parent_id` directly now, which destroys nothing.
  deleteMessage: (msgId: string) => Promise<void>;
  regenerateMessage: (msgId: string) => Promise<Message>;

  // STORES-F-V2-01: Reset action
  reset: () => void;
}

// ---------------------------------------------------------------------------
// Initial state (extracted for reset)
// ---------------------------------------------------------------------------

const initialState = {
  conversations: [] as ConversationMeta[],
  activeConversationId: null as string | null,
  activeConversation: null as Conversation | null,
  messages: [] as Message[],
  isLoading: false,
  error: null as string | null,
  searchQuery: '',
  sortBy: 'updated' as SortField,
  sortOrder: 'desc' as SortOrder,
  hasMoreConversations: false,
  nextConversationCursor: null as string | null,
  loadingMoreConversations: false,
  totalConversations: null as number | null,
  hasMoreMessages: false,
  nextMessageCursor: null as string | null,
  loadingMoreMessages: false,
  pendingModel: 'auto',
};

// ---------------------------------------------------------------------------
// ORPHAN-FIX: Regex matching placeholder titles assigned to new conversations.
// Conversations with these titles and message_count === 0 are considered
// orphaned / empty and will be auto-cleaned when the user navigates away.
// ---------------------------------------------------------------------------

const PLACEHOLDER_TITLE_RE = /^(New (conversation|Chat)|Untitled)$/i;

/** Returns true if a conversation meta entry is an empty/orphaned placeholder. */
export function isEmptyConversation(c: ConversationMeta): boolean {
  return c.message_count === 0 && PLACEHOLDER_TITLE_RE.test(c.title);
}

// ---------------------------------------------------------------------------
// Zustand store
// ---------------------------------------------------------------------------

// BUG-016 FIX: Per-conversation message cache.
// When switching conversations during streaming, messages are cached so the
// streaming response is preserved. Without this, setActiveConversation
// overwrites the messages array and the streaming response is lost.
//
// MEM-HYGIENE: This cache is bounded by a small LRU (MAX_CACHED_CONVERSATIONS)
// so that hopping through many conversations does not retain an unbounded
// amount of message content (important for 1.1M-token conversations). Entries
// are pruned in insertion order; Map preserves insertion order natively.
const _messageCache = new Map<string, Message[]>();
const MAX_CACHED_CONVERSATIONS = 3;

/**
 * Touches the cache entry for `convId` so it becomes the most-recently-used
 * entry, and evicts the oldest entries beyond MAX_CACHED_CONVERSATIONS.
 * Intentionally ignores the currently-active conversation, which lives in the
 * store itself rather than the cache.
 */
function _cacheTouch(convId: string, messages: Message[]): void {
  // Re-insert to move to end (most recent)
  _messageCache.delete(convId);
  _messageCache.set(convId, messages);
  while (_messageCache.size > MAX_CACHED_CONVERSATIONS) {
    const oldestKey = _messageCache.keys().next().value;
    if (oldestKey === undefined) break;
    _messageCache.delete(oldestKey);
  }
}

/**
 * Update messages for a specific conversation, routing to the active store
 * or the background cache depending on which conversation is currently active.
 * Used by useSendMessage to ensure streaming tokens reach the right place.
 */
export function updateMessagesForConv(
  convId: string,
  updater: (msgs: Message[]) => Message[],
): void {
  const state = useConversationStore.getState();
  if (state.activeConversationId === convId) {
    // Active conversation — update store directly
    useConversationStore.setState((s) => ({
      messages: updater(s.messages),
    }));
  } else {
    // Background conversation — update cache
    // FIX: Initialize cache entry if missing so streaming tokens are not dropped
    const cached = _messageCache.get(convId) ?? [];
    _messageCache.set(convId, updater(cached));
  }
}

/**
 * Read messages for a specific conversation from the active store or cache.
 * Used by onComplete to read metadata for backend persistence when the user
 * may have switched away from the streaming conversation.
 */
export function getMessagesForConv(convId: string): Message[] {
  const state = useConversationStore.getState();
  if (state.activeConversationId === convId) {
    return state.messages;
  }
  return _messageCache.get(convId) ?? [];
}

// F-76: Request ID tracker for setActiveConversation race condition prevention.
// Only the most recent request's results will be applied to the store.
let _latestSetActiveRequestId = '';

// ORPHAN-DEDUP: Track recently deleted empty conversation IDs to prevent
// double-DELETE when createConversation + setActiveConversation both trigger
// cleanup of the same empty conversation in quick succession.
const _recentlyDeletedOrphans = new Set<string>();

export const useConversationStore = create<ConversationStore>((set, get) => ({
  ...initialState,

  setPendingModel: (model: string) => set({ pendingModel: model }),

  // -- Conversation actions --------------------------------------------------

  // STORES-F-V2-03: Fetch conversations with pagination (limit=50)
  fetchConversations: async () => {
    set({ isLoading: true, error: null });
    try {
      const result = await apiFetch<PagedResult<ConversationMeta>>(
        `/conversations?limit=${PAGE_SIZE}`,
      );
      // SIDE-C03: Sanitize titles at ingestion boundary
      // DUMB-USER B2: Dedupe by id — backend has been observed returning
      // duplicates (audit 2026-06-15 showed "Direct Alpha Response" and
      // "phase9 verify" each rendered twice). Defensive guard.
      set({
        conversations: dedupeById(result.items.map(sanitizeConversationMeta)),
        ...pageCursorState(result),
        totalConversations: typeof result.total === 'number' ? result.total : null,
        isLoading: false,
      });
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      });
    }
  },

  fetchArchivedConversations: async () => {
    const collected: ConversationMeta[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const qs = cursor
        ? `/conversations?limit=100&include_archived=true&${CONVERSATION_CURSOR_PARAM}=${encodeURIComponent(cursor)}`
        : '/conversations?limit=100&include_archived=true';
      const rawResult: unknown = await apiFetch(qs);
      const result =
        typeof rawResult === 'object' && rawResult !== null
          ? (rawResult as PagedResult<ConversationMeta>)
          : ({ items: [] } as unknown as PagedResult<ConversationMeta>);
      const rawItems = Array.isArray(result.items) ? result.items : [];
      for (const raw of rawItems) {
        const item = sanitizeConversationMeta(raw);
        if (item.archived) collected.push(item);
      }
      const next = serverNextCursor(result);
      if (!next || next === cursor) break;
      cursor = next;
    }
    return dedupeById(collected);
  },

  // STORES-F-V2-03: Load more conversations (infinite scroll)
  loadMoreConversations: async () => {
    // FIX: Read guard fields in a single get() to minimize window for TOCTOU,
    // and use the captured cursor value consistently through the async operation.
    const state = get();
    if (!state.hasMoreConversations || state.loadingMoreConversations || state.isLoading || !state.nextConversationCursor) return;
    const cursor = state.nextConversationCursor;

    set({ loadingMoreConversations: true, error: null });
    try {
      const result = await apiFetch<PagedResult<ConversationMeta>>(
        `/conversations?limit=${PAGE_SIZE}&${CONVERSATION_CURSOR_PARAM}=${encodeURIComponent(cursor)}`,
      );
      const newItems = result.items.map(sanitizeConversationMeta);
      set((state) => {
        const merged = dedupeById([...state.conversations, ...newItems]);
        const next = pageCursorState(result);
        // FAIL LOUDLY RATHER THAN SPIN. If the server said "there is more" but
        // the merge added nothing, the cursor did not advance — the exact
        // signature of defect 1 above, and of any future parameter-name drift.
        // Refusing here turns a silent infinite loop into a visible message
        // naming the request that produced it.
        if (next.hasMoreConversations && merged.length === state.conversations.length) {
          return {
            ...next,
            hasMoreConversations: false,
            error: `Pagination stalled: the server reported more conversations but returned ${newItems.length} already-known items for ${CONVERSATION_CURSOR_PARAM}=${cursor}. Not retrying.`,
            loadingMoreConversations: false,
          };
        }
        return {
          // DUMB-USER B2: Dedupe-by-id on merge — backend cursor pagination can
          // overlap when items shift across page boundaries between requests.
          conversations: merged,
          ...next,
          totalConversations: typeof result.total === 'number' ? result.total : state.totalConversations,
          loadingMoreConversations: false,
        };
      });
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        loadingMoreConversations: false,
      });
    }
  },

  createConversation: async (req) => {
    set({ isLoading: true, error: null });
    try {
      // BUG-032 FIX: Backend expects lowercase classification values
      // (unclassified, cui, confidential, secret, top_secret) but frontend
      // uses uppercase (UNCLASSIFIED, CUI, FOUO). Map before sending.
      const apiReq = {
        ...req,
        ...(req.classification
          ? { classification: toStoredClassification(req.classification) }
          : {}),
      };
      const rawConv = await apiFetch<Conversation>('/conversations', {
        method: 'POST',
        body: JSON.stringify(apiReq),
      });
      // SIDE-C03: Sanitize title at ingestion
      const conv = sanitizeConversation(rawConv);
      const { activeConversationId: prevId, messages: prevMessages } = get();
      if (prevId && prevId !== conv.id) {
        if (prevMessages.length > 0) {
          _cacheTouch(prevId, prevMessages);
        }
        useResearchStore.getState().snapshotForConversation(prevId);
      }
      // T4: Close any right-hand panel belonging to the previous conversation
      // (Research Report, Artifact, etc.) when creating a new conversation,
      // mirroring setActiveConversation and clearActiveConversation. Keep an
      // in-progress Build draft open only when starting from the home screen
      // (prevId === null).
      if (prevId !== conv.id) {
        const panel = useContentPanelStore.getState();
        if (panel.isOpen && (prevId !== null || panel.contentType !== 'build')) {
          panel.close();
        }
      }
      set((state) => ({
        conversations: [
          {
            id: conv.id,
            title: conv.title,
            model: conv.model,
            preview: '',
            project_id: conv.project_id ?? null,
            pinned: conv.pinned,
            archived: conv.archived,
            message_count: conv.message_count,
            total_tokens: conv.total_tokens,
            total_cost: conv.total_cost,
            created_at: conv.created_at,
            updated_at: conv.updated_at,
            // P3-168/P3-193 (client-side instance of the same shape): this
            // hand-built sidebar row is a SECOND, lossier copy of the
            // Conversation -> ConversationMeta conversation, and it omitted the
            // marking. A conversation created as SECRET therefore appeared in
            // the sidebar with no classification at all until the next full
            // `loadConversations()` -- the list rendered an unmarked row for a
            // record the server had marked. `conv` is already normalized by
            // `sanitizeConversation`, so this carries the canonical UPPERCASE
            // form like every other row in this list.
            classification: conv.classification,
          },
          ...state.conversations,
        ],
        activeConversationId: conv.id,
        activeConversation: conv,
        messages: [],
        isLoading: false,
      }));
      // A3 URL-sync (PR#46 sweep #6/#14): a new conversation activates here
      // WITHOUT going through setActiveConversation, so (a) push its /c/{id}/
      // URL so reload/back restores THIS conversation, and (b) invalidate any
      // in-flight setActiveConversation whose late response would otherwise
      // clobber the just-created active state.
      _latestSetActiveRequestId = crypto.randomUUID();
      if (
        typeof window !== 'undefined' &&
        conversationIdFromPath(window.location.pathname) !== conv.id
      ) {
        window.history.pushState(null, '', conversationPath(conv.id));
      }
      return conv;
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      });
      throw err;
    }
  },

  // STORES-F-V2-02: Load conversation with embedded messages
  // The /api/v1/conversations/{id} endpoint returns conversation + messages
  // in a single response, eliminating the need for a separate messages fetch.
  setActiveConversation: async (id) => {
    // F-76: Generate a unique request ID and only apply results if this
    // request is still the latest one when the async call completes.
    const requestId = crypto.randomUUID();
    _latestSetActiveRequestId = requestId;

    // BUG-016 FIX: Save current messages to per-conversation cache before
    // switching. This preserves streaming responses when switching away.
    // MEM-HYGIENE: Use the LRU helper so we cap total cached conversations.
    const { activeConversationId: prevId, messages: prevMessages, conversations } = get();
    if (prevId && prevId !== id && prevMessages.length > 0) {
      _cacheTouch(prevId, prevMessages);
    }

    // ORPHAN-FIX: Auto-delete empty/orphaned conversations when switching
    // away. If the previous conversation has no messages (the user created
    // it but never sent anything), silently remove it from the backend and
    // the local list to prevent ghost entries in the sidebar.
    if (prevId && prevId !== id && prevMessages.length === 0) {
      const prevConv = conversations.find((c) => c.id === prevId);
      if (prevConv && isEmptyConversation(prevConv) && !_recentlyDeletedOrphans.has(prevId)) {
        // ORPHAN-DEDUP: Mark as deleted before firing to prevent double-DELETE
        _recentlyDeletedOrphans.add(prevId);
        setTimeout(() => _recentlyDeletedOrphans.delete(prevId), 10_000);

        // Remove from local list immediately (fire-and-forget backend delete)
        set((state) => ({
          conversations: state.conversations.filter((c) => c.id !== prevId),
        }));
        apiFetch<void>(`/conversations/${prevId}`, { method: 'DELETE' }).catch(
          (e) => {
            console.warn('Conversation cleanup failed:', e instanceof Error ? e.message : String(e));
          },
        );
      }
    }

    // Snapshot the outgoing conversation's research state BEFORE switching
    // so in-progress research survives the context swap. Then hydrate the
    // incoming conversation's snapshot (or start fresh if none exists).
    // The content panel is closed because its layout is conversation-agnostic
    // and auto-reopens on the next SSE event or on explicit user action.
    if (prevId && prevId !== id) {
      useResearchStore.getState().snapshotForConversation(prevId);
    }
    useContentPanelStore.getState().close();
    useResearchStore.getState().hydrateForConversation(id);

    set({ isLoading: true, error: null, activeConversationId: id });

    // URL-SYNC (dumb-user audit A3): keep the URL in sync with active
    // conversation so deep-links + browser back/forward navigation work.
    // Use the History API directly — Zustand stores can't import
    // next/navigation. /c/{id} is a virtual route (no filesystem page —
    // static export can't enumerate runtime ids); the root page syncs
    // store state from the URL on mount/popstate. Compare by extracted id
    // so canonical trailing-slash / basePath variants don't double-push.
    if (typeof window !== 'undefined' && id) {
      if (conversationIdFromPath(window.location.pathname) !== id) {
        window.history.pushState(null, '', conversationPath(id));
      }
    }

    try {
      const response = await apiFetch<Conversation & { messages?: Message[] }>(
        `/conversations/${id}`,
      );

      // F-76: Only apply results if this is still the latest request.
      // A newer setActiveConversation call may have been issued while
      // this one was in-flight; in that case we discard stale results.
      if (_latestSetActiveRequestId !== requestId) return;

      // SIDE-C03: Sanitize title at ingestion
      const conv = sanitizeConversation(response);
      // P3-20: every consumer downstream reads content.type unguarded, and
      // this is the only place the embedded thread enters the store.
      const serverMessages = ingestMessages(response.messages ?? []);

      // BUG-016 FIX: If we have cached messages for this conversation
      // (e.g. from a streaming response), prefer the cache over the server
      // response — the cache has the most up-to-date streaming state.
      //
      // RESEARCH-PERSIST: Prefer the cache only when server HASN'T caught up.
      // Once the backend has the assistant message (research completed +
      // persisted via addMessage), the server response is authoritative and
      // cache is discarded. This prevents stale cached placeholders from
      // a prior session bleeding into the loaded conversation.
      const cached = _messageCache.get(id);
      const hasStreamingInCache = cached?.some((m) => m.id.startsWith('streaming-'));
      const hasInProgressResearchInCache = cached?.some((m) => {
        const r = (m.metadata as Record<string, unknown> | null | undefined)?.research as
          | Record<string, unknown>
          | undefined;
        return r && r.phase !== 'complete' && r.phase !== 'error';
      });
      const hasPersistedAssistantOnServer = serverMessages.some(
        (m) => m.role === 'assistant' && !m.id.startsWith('optimistic-'),
      );
      // Cache wins ONLY if: actively streaming OR (in-progress research in
      // cache AND server doesn't have a persisted assistant message yet).
      const preferCache = !!(
        hasStreamingInCache ||
        (hasInProgressResearchInCache && !hasPersistedAssistantOnServer)
      );
      const messages = preferCache ? cached! : serverMessages;
      // Always clear cache on re-entry. If we needed preferCache semantics
      // (in-flight stream), the re-entered session will re-populate via
      // fresh SSE events. Stale cache never wins on subsequent visits.
      if (cached) _messageCache.delete(id);

      // LAZY-LOAD: The backend embeds messages with setActiveConversation,
      // but may have truncated to the most recent window. If the stored
      // message_count exceeds what we received, older messages exist and
      // the UI should offer to load them when the user scrolls up.
      // We also set hasMore=true when messages were evicted by the in-memory
      // cap (enforceMessageWindow) so lazy-load works even after long sessions.
      const loadedCount = messages.length;
      const totalCount = conv.message_count ?? loadedCount;
      const hasOlderOnServer = totalCount > loadedCount;

      set({
        activeConversation: conv,
        messages,
        hasMoreMessages: hasOlderOnServer,
        // Cursor is the oldest loaded message's ID; loadOlderMessages uses
        // it via the `before` query parameter on the messages endpoint.
        nextMessageCursor: hasOlderOnServer && messages.length > 0
          ? messages[0].id
          : null,
        isLoading: false,
      });

      // Rehydrate artifacts for this conversation.
      //
      // artifactStore is an in-memory Map populated only by live SSE, so after
      // a restart (or any conversation switch) it is empty — while the inline
      // artifact CARDS still render, because they come from persisted
      // `metadata.artifacts` on the message. Clicking one looked up an id the
      // store had never seen and rendered "Artifact not found." Every artifact
      // from every previous session was a dead card.
      //
      // loadArtifacts was already written, already tested, and had ZERO
      // production callers — the backend endpoint works. It just was never
      // invoked. Fire-and-forget: it is best-effort inside, and a failure to
      // rehydrate must not block opening the conversation.
      void useArtifactStore.getState().loadArtifacts(id);

      // Reconstruct research state from any message with a persisted
      // `metadata.research`. Always runs on conversation switch, overriding
      // any stale snapshot with the authoritative message metadata.
      //
      // Guard: only hydrate if the conversation isn't the one currently
      // receiving live SSE events — detected via the snapshot presence
      // (a fresh start sets conversationId on startResearch, and
      // hydrateForConversation uses it to pick snapshots). If the snapshot
      // phase is already 'complete' or 'error', skip to avoid redundancy.
      const rsAfterSwitch = useResearchStore.getState();
      const shouldRehydrate =
        rsAfterSwitch.phase === 'idle' ||
        rsAfterSwitch.phase === 'complete' ||
        rsAfterSwitch.phase === 'error' ||
        rsAfterSwitch.conversationId !== id;
      if (shouldRehydrate) {
        // Scan newest→oldest for the most recent research payload.
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i];
          const meta = m.metadata as Record<string, unknown> | null | undefined;
          const r = meta?.research;
          if (r && typeof r === 'object') {
            useResearchStore.getState().hydrateFromMessageMetadata(id, m.id, r);
            break;
          }
        }
      }
    } catch (err) {
      if (_latestSetActiveRequestId !== requestId) return;
      // DEAD-CONV ROLLBACK (PR#46 review): activeConversationId was
      // committed before the fetch. If the conversation no longer exists
      // (deleted elsewhere, stale history entry, bad deep link), don't
      // strand the user in an errored dead view at /c/{gone}/ — roll back
      // to home and repair the URL so refresh/back behave sanely.
      if (apiErrorStatus(err) === 404) {
        set({
          activeConversationId: null,
          activeConversation: null,
          messages: [],
          isLoading: false,
          error: null,
        });
        if (
          typeof window !== 'undefined' &&
          conversationIdFromPath(window.location.pathname) === id
        ) {
          window.history.replaceState(null, '', homePath());
        }
        return;
      }
      set({
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      });
    }
  },

  clearActiveConversation: (opts) => {
    const { activeConversationId: prevId, messages: prevMessages } = get();

    // Mirror setActiveConversation's switch-away bookkeeping so nothing is
    // lost on back-to-home: snapshot streaming messages (BUG-016 cache) and
    // in-progress research, close the conversation-agnostic content panel.
    if (prevId && prevMessages.length > 0) {
      _cacheTouch(prevId, prevMessages);
    }
    if (prevId) {
      useResearchStore.getState().snapshotForConversation(prevId);
    }
    useContentPanelStore.getState().close();

    // Invalidate any in-flight setActiveConversation so a late response
    // can't resurrect the conversation we just cleared (F-76 pattern).
    _latestSetActiveRequestId = crypto.randomUUID();

    set({
      activeConversationId: null,
      activeConversation: null,
      messages: [],
      hasMoreMessages: false,
      nextMessageCursor: null,
      isLoading: false,
      error: null,
    });

    if (
      opts?.updateUrl &&
      typeof window !== 'undefined' &&
      conversationIdFromPath(window.location.pathname) !== null
    ) {
      window.history.replaceState(null, '', homePath());
    }
  },

  // STORES-F-V2-02: Load older messages with cursor-based pagination
  loadMoreMessages: async () => {
    // FIX: Capture guard fields and cursor in a single get() snapshot to prevent
    // TOCTOU: cursor could change between guard check and fetch call
    const state = get();
    if (!state.hasMoreMessages || state.loadingMoreMessages || !state.nextMessageCursor || !state.activeConversationId) return;
    const convId = state.activeConversationId;
    const messageCursor = state.nextMessageCursor;

    set({ loadingMoreMessages: true, error: null });
    try {
      const msgResult = await apiFetch<PagedResult<Message>>(
        `/conversations/${convId}/messages?limit=${PAGE_SIZE}&cursor=${encodeURIComponent(messageCursor)}`,
      );

      // P0-920: the server's own signal, read by the one rule that understands
      // `omitempty`. The `|| items.length >= PAGE_SIZE` guess this replaces was
      // wrong in both directions -- it claimed more at exactly one full page,
      // and it was what let `undefined !== null` stand as a permanent "yes".
      const nextCursor = serverNextCursor(msgResult);

      set((state) => ({
        // Prepend older messages. NO window cap here: the cap evicts from the
        // front, which is precisely where the page just landed — applying it
        // would discard the fetch and make scroll-up a permanent no-op. The
        // user explicitly asked for this history; holding it is the point.
        messages: [...ingestMessages(msgResult.items), ...state.messages],
        hasMoreMessages: nextCursor !== null,
        nextMessageCursor: nextCursor,
        loadingMoreMessages: false,
      }));
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        loadingMoreMessages: false,
      });
    }
  },

  // LAZY-LOAD: Explicit anchor-based older-message fetcher used by MessageList.
  // Returns the number of messages prepended so the caller can compute
  // scroll compensation and avoid a visual jump. Safe to call repeatedly —
  // bails out if already loading or if the conversation has switched.
  loadOlderMessages: async (conversationId, before) => {
    const state = get();
    if (state.loadingMoreMessages) return 0;
    if (state.activeConversationId !== conversationId) return 0;
    if (!state.hasMoreMessages) return 0;

    set({ loadingMoreMessages: true, error: null });
    try {
      // NOTE: The shared conversation-messages endpoint uses `cursor` for
      // pagination; we pass the anchor as the cursor. If the backend
      // eventually exposes a `before_id` / `before_ts` param, switch here.
      const msgResult = await apiFetch<PagedResult<Message>>(
        `/conversations/${conversationId}/messages?limit=${PAGE_SIZE}&cursor=${encodeURIComponent(String(before))}`,
      );

      // Abort if the active conversation changed while the request was in-flight.
      if (get().activeConversationId !== conversationId) {
        set({ loadingMoreMessages: false });
        return 0;
      }

      const older = ingestMessages(msgResult.items);
      // Guard: if the server returned something overlapping or empty, don't
      // prepend duplicates. We de-dupe by ID against current messages.
      const existingIds = new Set(get().messages.map((m) => m.id));
      const fresh = older.filter((m) => !existingIds.has(m.id));

      // P0-920, the same rule as loadMoreMessages above. This used to be
      // `next_cursor !== null || fresh.length >= PAGE_SIZE`, which is TRUE on
      // the oldest page because the key is absent there -- and this is the
      // path the top-of-list scroll sentinel calls, so the sentinel stayed
      // armed and re-requested an empty page on every scroll, forever.
      //
      // The cursor is the SERVER's, not `fresh[0].id`. When a page arrives
      // that the store already holds, `fresh` is empty and the old expression
      // produced a null cursor -- stranding the walk at the overlap instead of
      // stepping past it.
      const nextCursor = serverNextCursor(msgResult);
      const hasMore = nextCursor !== null;

      set((s) => ({
        // No window cap on prepend — see loadMoreMessages above.
        messages: [...fresh, ...s.messages],
        hasMoreMessages: hasMore,
        nextMessageCursor: nextCursor,
        loadingMoreMessages: false,
      }));

      return fresh.length;
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        loadingMoreMessages: false,
      });
      return 0;
    }
  },

  updateConversation: async (id, req) => {
    set({ error: null });
    try {
      // P0-102: a classification correction goes over the wire in the stored
      // (lowercase) form, exactly as createConversation already does. The two
      // representations are the client-side sibling of P3-126/P3-158 and are
      // not reconciled here -- this call just refuses to be the third place
      // that sends the wrong one.
      //
      // NOTE: no fallback. An absent classification stays absent so the field
      // is omitted from the body and the server leaves the marking alone;
      // substituting a default here would silently reclassify a conversation
      // on every unrelated PATCH, such as a title rename.
      const apiReq = req.classification
        ? { ...req, classification: toStoredClassification(req.classification) }
        : req;
      const rawConv = await apiFetch<Conversation>(`/conversations/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(apiReq),
      });
      // SIDE-C03: Sanitize title at ingestion
      const conv = sanitizeConversation(rawConv);
      set((state) => ({
        conversations: state.conversations.map((c) =>
          c.id === id
            ? {
                ...c,
                title: conv.title,
                model: conv.model,
                pinned: conv.pinned,
                archived: conv.archived,
                // The corrected marking has to reach the list too. Without
                // this, the sidebar keeps rendering the OLD classification --
                // and the whole point of the correction is that the badge was
                // wrong.
                classification: conv.classification,
                updated_at: conv.updated_at,
              }
            : c,
        ),
        activeConversation:
          state.activeConversationId === id ? conv : state.activeConversation,
      }));
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  deleteConversation: async (id) => {
    set({ error: null });
    try {
      await apiFetch<void>(`/conversations/${id}`, { method: 'DELETE' });
      const wasActive = get().activeConversationId === id;
      set((state) => {
        const remaining = state.conversations.filter((c) => c.id !== id);
        const removed = remaining.length !== state.conversations.length;
        return {
          conversations: remaining,
          // FINISH.md P3-54: "every delete permanently shrinks what you can see
          // until you reload". The corpus total has to shrink with it, or the
          // list's "N of M" caption starts over-reporting by one per delete and
          // the load-more row promises pages that no longer exist.
          totalConversations:
            removed && typeof state.totalConversations === 'number'
              ? Math.max(0, state.totalConversations - 1)
              : state.totalConversations,
        };
      });
      if (wasActive) {
        // PR#46 review: the URL-sync block pushed /c/{id}/ when this
        // conversation was opened — clear state AND repair the URL, or a
        // refresh/back lands on a deep link to a deleted conversation.
        get().clearActiveConversation({ updateUrl: true });
        // The clear snapshots messages into the LRU cache; a deleted
        // conversation must not be resurrectable from it.
        _messageCache.delete(id);
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  setSearchQuery: (query) => set({ searchQuery: query }),

  setSortBy: (sort) =>
    set((state) => ({
      sortBy: sort,
      // Toggle order when clicking the same column
      sortOrder:
        state.sortBy === sort && state.sortOrder === 'desc' ? 'asc' : 'desc',
    })),

  // -- Message actions -------------------------------------------------------

  // STORES-F-V2-08: Sequential message queue to prevent interleaving
  // CHAT-H04: crypto.randomUUID() for placeholder IDs (already applied in F-77)
  addMessage: async (req) => {
    const { activeConversationId: convId } = get();
    if (!convId) throw new Error('No active conversation');

    // CHAT-H04 / F-77: Use crypto.randomUUID() for collision-resistant optimistic IDs
    const optimisticId = `optimistic-${crypto.randomUUID()}`;
    const optimisticMsg: Message = {
      id: optimisticId,
      conversation_id: convId,
      parent_id: req.parent_id ?? null,
      active_child_id: null,
      role: req.role,
      content: req.content,
      model: null,
      tier: null,
      tokens_input: null,
      tokens_output: null,
      cost: null,
      created_at: new Date().toISOString(),
      edited_at: null,
      status: 'pending',
      metadata: null,
    };

    // STORES-F-V2-02: Enforce message window cap
    // ORPHAN-FIX: Bump message_count in conversations meta so the sidebar
    // filter stops hiding this conversation once the first message is sent.
    // Also update preview text so the sidebar shows the latest message snippet.
    const previewText = req.content.type === 'text'
      ? req.content.text.slice(0, 80)
      : '';
    // BUG-025 FIX: Also update the parent message's active_child_id so that
    // getActivePath() can walk the chain and include the new message in the
    // visible branch. Without this, new messages are orphaned from the branch
    // tree and don't render until the conversation is reloaded from the backend.
    const parentId = req.parent_id ?? null;
    set((state) => {
      const seedRootId =
        state.messages.length === 0 &&
        state.activeConversation?.id === convId &&
        state.activeConversation.root_id
          ? state.activeConversation.root_id
          : null;
      const baseMessages: Message[] = seedRootId
        ? [
            {
              id: seedRootId,
              conversation_id: convId,
              parent_id: null,
              active_child_id:
                parentId === null || parentId === seedRootId ? optimisticId : null,
              role: 'system',
              content: {
                type: 'text',
                text: state.activeConversation!.system_prompt ?? '',
              },
              model: null,
              tier: null,
              tokens_input: null,
              tokens_output: null,
              cost: null,
              created_at: state.activeConversation!.created_at,
              edited_at: null,
              status: 'delivered',
              metadata: null,
            },
          ]
        : state.messages.map((m) =>
            parentId && m.id === parentId
              ? { ...m, active_child_id: optimisticId }
              : m,
          );
      const nextOptimistic =
        seedRootId && parentId === null
          ? { ...optimisticMsg, parent_id: seedRootId }
          : optimisticMsg;
      return {
        ...appendWithWindow(baseMessages.concat(nextOptimistic)),
        conversations: state.conversations.map((c) =>
          c.id === convId
            ? {
                ...c,
                message_count: c.message_count + 1,
                preview: previewText,
                updated_at: new Date().toISOString(),
              }
            : c,
        ),
      };
    });

    // STORES-F-V2-08: Enqueue and process sequentially per conversation
    return new Promise<Message>((resolve, reject) => {
      const queue = sendQueues.get(convId) ?? [];
      queue.push({ id: optimisticId, req, resolve, reject });
      sendQueues.set(convId, queue);
      processMessageQueue(convId);
    });
  },

  updateMessageContent: async (msgId, content) => {
    const { activeConversationId: convId } = get();
    if (!convId) throw new Error('No active conversation');

    const msg = ingestMessage(
      await apiFetch<Message>(
        `/conversations/${convId}/messages/${msgId}`,
        { method: 'PUT', body: JSON.stringify({ content }) },
      ),
    );

    set((state) => ({
      messages: state.messages.map((m) => (m.id === msgId ? msg : m)),
    }));

    return msg;
  },

  deleteMessage: async (msgId) => {
    const { activeConversationId: convId } = get();
    if (!convId) throw new Error('No active conversation');

    // Guard: streaming placeholder IDs haven't been persisted to the backend
    if (msgId.startsWith('streaming-')) {
      set((state) => ({
        messages: state.messages.filter((m) => m.id !== msgId),
      }));
      return;
    }

    await apiFetch<void>(
      `/conversations/${convId}/messages/${msgId}`,
      { method: 'DELETE' },
    );

    set((state) => ({
      messages: state.messages.filter((m) => m.id !== msgId),
    }));
  },

  regenerateMessage: async (msgId) => {
    const { activeConversationId: convId } = get();
    if (!convId) throw new Error('No active conversation');

    // Guard: streaming placeholder IDs haven't been persisted to the backend
    if (msgId.startsWith('streaming-')) {
      throw new Error('Cannot regenerate a message that is still being saved');
    }

    const msg = ingestMessage(
      await apiFetch<Message>(
        `/conversations/${convId}/messages/${msgId}/regenerate`,
        { method: 'POST' },
      ),
    );

    // STORES-F-V2-02: Enforce message window cap when adding regenerated message
    set((state) => appendWithWindow([...state.messages, msg]));

    return msg;
  },

  // STORES-F-V2-01: Reset action for centralized logout cleanup
  reset: () => {
    // Clear all pending send queues
    sendQueues.clear();
    sendInProgress.clear();
    _latestSetActiveRequestId = '';
    // FIX: Clear message cache to prevent CUI data leaking after logout
    _messageCache.clear();
    // FIX: Clear orphan tracking set
    _recentlyDeletedOrphans.clear();
    // FIX: Create fresh arrays instead of reusing shared initialState refs.
    // Prevents any in-place mutations from corrupting initialState across
    // logout/login cycles.
    set({
      conversations: [],
      activeConversationId: null,
      activeConversation: null,
      messages: [],
      isLoading: false,
      error: null,
      searchQuery: '',
      sortBy: 'updated' as SortField,
      sortOrder: 'desc' as SortOrder,
      hasMoreConversations: false,
      nextConversationCursor: null,
      loadingMoreConversations: false,
      totalConversations: null,
      hasMoreMessages: false,
      nextMessageCursor: null,
      loadingMoreMessages: false,
      pendingModel: 'auto',
    });
  },
}));

// ---------------------------------------------------------------------------
// STORES-F-V2-08: Sequential queue processor
// ---------------------------------------------------------------------------

async function processMessageQueue(convId: string): Promise<void> {
  // Guard: if processing is already in progress for this conversation, bail out.
  // The active processor will drain the queue via its while-loop.
  if (sendInProgress.get(convId)) return;

  const queue = sendQueues.get(convId);
  if (!queue || queue.length === 0) return;

  sendInProgress.set(convId, true);

  try {
    // Use a while-loop instead of recursion to eliminate the race window
    // between clearing sendInProgress and the recursive call where a second
    // invocation could slip in and double-process queue items.
    while (true) {
      const currentQueue = sendQueues.get(convId);
      if (!currentQueue || currentQueue.length === 0) break;

      const item = currentQueue[0];

      try {
        // P3-20. THE path. This response replaces the optimistic message in
        // the store, so a body with no `content` becomes a store entry with no
        // `content`, and the next render of the list throws before any
        // per-message ErrorBoundary can contain it.
        const raw = await apiFetch<Message>(
          `/conversations/${convId}/messages`,
          { method: 'POST', body: JSON.stringify(item.req) },
        );

        // P3-26 / P3-65. A 200 whose body is not a message means the POST did
        // NOT create the message it reported creating — the `/code`
        // interception in `handleChatAddMessage` returns
        // `CodeModeStatusResponse` before `svc.AddMessage` ever runs, so the
        // user's text was never persisted server-side.
        //
        // So this is a FAILED SEND and is reported as one. Rendering the
        // client-minted error bubble here instead would replace the user's
        // optimistic message with an error attributed to the assistant, and
        // quietly lose the text they typed for the second time. The catch
        // below keeps the optimistic message on screen marked `failed` and
        // puts the reason in `state.error`, which is the honest outcome and
        // the one that leaves the text recoverable.
        const envelopeDefect = describeEnvelopeDefect(raw);
        if (envelopeDefect) {
          throw new Error(
            `The server accepted this message but answered with ${envelopeDefect}. ` +
              'It was not saved.',
          );
        }

        const msg = ingestMessage(raw);

        // Replace the optimistic message with the real one, and update any
        // parent/child active_child_id pointers that referenced the optimistic ID.
        // BUG-025 FIX: Without this, active_child_id still points to the old
        // optimistic-* ID after the real ID arrives, breaking getActivePath().
        useConversationStore.setState((state) => ({
          messages: state.messages.map((m) => {
            if (m.id === item.id) return msg;
            if (m.active_child_id === item.id) return { ...m, active_child_id: msg.id };
            return m;
          }),
        }));

        item.resolve(msg);
      } catch (err) {
        // Mark optimistic message as failed
        useConversationStore.setState((state) => ({
          messages: state.messages.map((m) =>
            m.id === item.id ? { ...m, status: 'failed' as const } : m,
          ),
          error: err instanceof Error ? err.message : String(err),
        }));

        item.reject(err instanceof Error ? err : new Error(String(err)));
      }

      // Dequeue processed item
      currentQueue.shift();
      if (currentQueue.length === 0) {
        sendQueues.delete(convId);
      }
    }
  } finally {
    sendInProgress.set(convId, false);
  }
}

// STORES-F-V2-01: Self-register for centralized reset
registerStoreReset('conversation', () => useConversationStore.getState().reset());
registerStoreRef('conversationStore', useConversationStore);
