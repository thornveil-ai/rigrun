// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Canonical TypeScript types for the RigRun chat engine.
// These mirror the Go server-side types from Stage 7.
// ---------------------------------------------------------------------------

// -- Classification ----------------------------------------------------------
// VAL-C01 FIX: Import canonical ClassificationLevel from @rigrun/shared
// instead of defining a divergent local type.

import { type ClassificationLevel } from '@rigrun/shared';
// FINISH.md P0-1681 — door 3 of 3. See ingestMessage below.
import { sanitizeMessageText } from '@rigrun/shared/sanitize';

/**
 * @deprecated Use ClassificationLevel from @rigrun/shared directly.
 * Kept as alias for backward compatibility during migration.
 */
export type Classification = ClassificationLevel;

// -- Conversation ------------------------------------------------------------

export interface Conversation {
  id: string;
  user_id: string;
  title: string;
  model: string;
  system_prompt: string;
  classification: Classification;
  folder_id: string | null;
  project_id: string | null;
  pinned: boolean;
  archived: boolean;
  deleted_at: string | null;
  tags: string[];
  created_at: string;
  updated_at: string;
  message_count: number;
  total_tokens: number;
  total_cost: number;
  root_id: string;
  active_path: string[];
}

// -- Message -----------------------------------------------------------------

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';
export type MessageStatus = 'pending' | 'sent' | 'delivered' | 'failed' | 'cancelled';

/**
 * VAL-H04 FIX: Replace `unknown` with a constrained ToolInput type.
 * Tool inputs must be either a string, an object with string/number/boolean
 * values (max 3 levels deep), or an array of such values.
 */
export type ToolInputValue = string | number | boolean | null;
export type ToolInputObject = { [key: string]: ToolInputValue | ToolInputValue[] | ToolInputNested };
export type ToolInputNested = { [key: string]: ToolInputValue | ToolInputValue[] };
export type ToolInput = string | ToolInputObject | ToolInputValue[];

// ---------------------------------------------------------------------------
// FINISH.md [[P3-3162]] -- VAL-H04's LAST SCHEMA IS GONE, FOR THE REASON ITS
// SIBLINGS WENT.
//
// `ToolInputSchema` (a Zod union capping tool input at 5 levels of nesting
// and 100KB serialized), its private `ToolInputValueSchema`, the `checkDepth`
// walker and the two `MAX_TOOL_INPUT_*` constants stood here and were
// exported through the barrel. [[P3-1881]] measured them: ZERO production
// callers, for the whole of their life. The note that survived that pass
// kept this one because it was "a separate exported control with its own
// constraints", which describes it rather than saying why deleting it would
// be wrong -- and WAVES.md asks for the second thing.
//
// There is no such reason, and the same measurement that deleted the
// siblings applies verbatim: the schema is STRICTER THAN THE SERVER IT
// WOULD HAVE JUDGED, so adopting it would turn healthy traffic into error
// bubbles. Go sends `tool_input` two ways and bounds neither --
// `model/message.go:70` and `storage/conversations.go:96` send an
// uncapped `string`, and `server/agentic_handlers.go:53` and
// `cloud/stream_typed.go:200` send an arbitrarily deep
// `map[string]interface{}`. A 5-level cap and a 100KB cap exist on this
// side only.
//
// The TypeScript `ToolInput` union above is the live description of this
// contract and stays. What went is the runtime control nothing ran.
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// [[P3-1893]]/[[P3-1881]] -- THE VAL-H04 CONTENT SCHEMAS ARE GONE. Owner
// decision, 2026-09-21: DELETE `MessageContentSchema` and
// `validateMessageContent` rather than adopt them.
//
// They were a Zod discriminated union over the six `MessageContent` variants,
// exported through the barrel, and called by nothing in production for the
// whole of their life. The reason they could never be adopted is measured and
// is preserved in the ingestion-boundary note further down this file: the
// schema is STRICTER than the Go server it would have been judging -- three
// `omitempty` fields (`text`, `is_error`, and the 100_000-character text cap)
// mean healthy traffic would have become error bubbles.
//
// What was kept and why: the `MessageContent` TypeScript union below, which
// is the live description of this contract. `ToolInputSchema` was kept here
// too and should not have been -- see the [[P3-3162]] note above, which
// removed it on this same reasoning.
// The six private variant schemas went with the union they composed.
// ---------------------------------------------------------------------------

export type MessageContent =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; tool_id: string; tool_name: string; input: ToolInput }
  | { type: 'tool_result'; tool_use_id: string; output: string; is_error: boolean }
  | { type: 'image'; url: string; alt_text?: string }
  | {
      type: 'file';
      file_id: string;
      filename: string;
      mime_type: string;
      size_bytes: number;
    }
  | {
      type: 'error';
      error_type: string;
      message: string;
      retryable: boolean;
      /** P0-194: what RigRun offers to do about it. Absent on pre-P0-194 errors. */
      offers?: string[];
      /** P0-542: the operands those offers need. Absent when the server sent none. */
      offer_context?: { model?: string; requested_model?: string };
    };

// ---------------------------------------------------------------------------
// FINISH.md P3-20 — the ingestion boundary for messages off the wire.
// ---------------------------------------------------------------------------
//
// THE DEFECT THIS CLOSES
// ----------------------
// `apiFetch` ends in `return res.json() as Promise<T>`. A cast. Whatever the
// socket produced becomes a `Message` by assertion, and conversationStore puts
// it straight into `messages`. Everything downstream then reads `content.type`
// with no guard — the history filter in useSendMessage, the group splitter in
// message-grouping.ts, the bubble itself — because the TYPE says `content` is
// always there. One response without a `content` field and the nearest of those
// throws `Cannot read properties of undefined (reading 'type')`. The per-row
// ErrorBoundary in message-list.tsx does not catch it, because grouping runs in
// the LIST's own render, outside those boundaries; it reaches the app-level
// boundary in src/app/page.tsx and replaces the entire window with "Something
// went wrong". A truncated response from a local model is enough.
//
// So the guard goes where the data enters, once, rather than at each of the
// dozen places that read it. Guarding line 1936 of useSendMessage would have
// fixed the instance and left message-grouping.ts, BranchTree.tsx and
// message-bubble.tsx holding the same loaded gun.
//
// WHY NOT MessageContentSchema, WHICH USED TO BE RIGHT THERE
// ----------------------------------------------------------
// It was the first thing tried, and it is a trap. VAL-H04 built that Zod
// discriminated union and, in the way this repo keeps rediscovering, never
// wired it to anything — `validateMessageContent` had ZERO callers for its
// whole life, and [[P3-1881]] is the owner decision that DELETED it (see the
// note above `MessageContent`). The reason it could never simply be plugged
// in here is why, and it is kept because the measurement outlives the code:
// it was stricter than the server it would have been judging.
//
//   TextContentSchema       requires `text` with `.min(1)`, while the Go struct
//                           is `Text string json:"text,omitempty"` — an
//                           assistant turn that produced only a thinking block
//                           arrives with no `text` at all. That is BUG-027, and
//                           message-bubble.tsx already coalesces for it.
//   ToolResultContentSchema requires `is_error: z.boolean()`, and that field is
//                           `omitempty` too, so every successful tool result
//                           omits it.
//   TextContentSchema       caps text at 100_000 characters. Long answers exist.
//
// Wiring it would have converted healthy traffic into error bubbles — a fix
// strictly worse than the crash. That schema validates content this app is
// about to SEND, or that a user authored; it is not a description of what the
// backend emits. The boundary below checks exactly the invariant the consumers
// actually rely on: content is an object, and its `type` is one this app knows
// how to render. Nothing more, because nothing more is true.

/** The discriminants every `content.type` switch in the app handles. */
const RENDERABLE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'text',
  'tool_use',
  'tool_result',
  'image',
  'file',
  'error',
]);

/**
 * Describe why `content` cannot be rendered, or null when it can.
 *
 * The description is written to be shown to a person — it ends up inside the
 * error bubble — so it names what arrived rather than quoting a schema path.
 */
export function describeContentDefect(content: unknown): string | null {
  if (content === undefined) return 'no content field';
  if (content === null) return 'a null content field';
  if (typeof content !== 'object') return `content as a bare ${typeof content}`;
  if (Array.isArray(content)) return 'content as an array';
  const type: unknown = (content as { type?: unknown }).type;
  if (typeof type !== 'string' || type === '') return 'content with no type';
  if (!RENDERABLE_CONTENT_TYPES.has(type)) return `content of unknown type "${type}"`;
  return null;
}

/**
 * Prefix on an id this client minted because the server did not supply one.
 *
 * FINISH.md P3-26. It is a REAL prefix with a reader, not decoration: nothing
 * may address such a message on the server — there is nothing there to address —
 * and `visible-path.ts` uses it to keep the resulting error bubble on screen.
 * Exported so there is exactly one spelling of it in the product.
 */
export const CLIENT_MINTED_ID_PREFIX = 'unidentified-';

let mintedIdCounter = 0;

/**
 * Describe why a message ENVELOPE cannot be used, or null when it can.
 *
 * FINISH.md P3-26 / P3-65. `describeContentDefect` above checks what a message
 * SAYS; this checks that it is a message at all. The two were not the same gap:
 * `POST /api/v1/conversations/{id}/messages` answers 200 with
 * `CodeModeStatusResponse{state, active, summary}` whenever the text is a
 * `/code` command, and `ingestMessage` repaired the missing `content` while
 * returning `{...raw}` — so the undefined `id` went straight into the store.
 *
 * Every `.id.startsWith()` in the app is then a landmine. `visible-path.ts`
 * throws first, above the per-row ErrorBoundary, so the whole transcript
 * unmounts; `conversationStore` throws again on re-open and the caller swallows
 * it, so the conversation just silently refuses to open; and
 * `findIndex(m => m.id === msgId)` with an undefined id matches the FIRST
 * undefined-id message, so editing one message slices a different one.
 *
 * The id is the only envelope field checked here, deliberately. It is the one
 * the app treats as a primary key — `role`, `created_at` and the rest have
 * readers that already tolerate absence, and widening this into a schema check
 * is the mistake `describeContentDefect`'s own comment documents.
 */
export function describeEnvelopeDefect(raw: unknown): string | null {
  if (raw === undefined) return 'nothing at all';
  if (raw === null) return 'a null message';
  if (typeof raw !== 'object') return `a message as a bare ${typeof raw}`;
  const id: unknown = (raw as { id?: unknown }).id;
  if (id === undefined || id === null || id === '') return 'a message with no id';
  if (typeof id !== 'string') return `a message whose id is a ${typeof id}`;
  return null;
}

/**
 * Make one message off the wire safe to render.
 *
 * A message whose content this app cannot render comes back with that content
 * REPLACED by an `error` content and `status: 'failed'` — the shape
 * message-bubble.tsx already renders as a red `role="alert"` bubble, in the
 * slot the message would have occupied.
 *
 * The substitution is deliberate and is not a silent fallback. Dropping the
 * message, or defaulting it to empty text, would let a backend that is emitting
 * garbage look healthy: the user sees a blank bubble, reports nothing, and the
 * next person to debug it has no trace. Here the user is told that this message
 * failed and what arrived instead, and the rest of the conversation is
 * untouched.
 *
 * Well-formed messages are returned by reference, unchanged, so this costs one
 * set lookup on the overwhelmingly common path and cannot perturb it.
 */
/**
 * FINISH.md P0-1681 — DOOR 3 of 3: messages that are ALREADY STORED.
 *
 * Doors 1 and 2 (`useSendMessage.sendMessage` and the streaming hook) stop new
 * bidi overrides entering. Neither does anything for the conversations already
 * on disk, and this product ships with a one-way migration behind it — there
 * are 1,547 conversations in the owner's store alone. Filtering at the RENDER
 * layer would hide the characters from the user while leaving them in the text
 * the model is sent on the next turn; filtering at the READ boundary means the
 * store's in-memory copy, the transcript and `llmContentForMessage`'s prompt
 * all see the same clean string, from one call.
 *
 * WHAT THIS DOES NOT DO, said plainly: it does not rewrite anything. The bytes
 * on the server stay exactly as they were, there is no migration, and a second
 * client reading the same conversation over the API still gets the raw text.
 * This closes the DESKTOP RENDERER's exposure to stored data, not the data.
 *
 * Returns `raw` by reference when nothing changed, so the "well-formed messages
 * are returned unchanged" promise above still holds for the common path.
 */
/**
 * FINISH.md P0-2040 -- EVERY ARM, NOT THE ONE THE ATTACK WAS DEMONSTRATED ON.
 *
 * This function used to read `content.type !== 'text'` and return everything
 * else by reference, untouched. `MessageContent` has six arms and five of them
 * carry strings:
 *
 *   tool_result.output   model-adjacent text the user never authored
 *   file.filename        the archetypal target of this exact attack --
 *                        `invoice<U+202E>gnp.exe` reads as `invoiceexe.png`
 *   image.alt_text       read by a screen reader, shown when the image 404s
 *   error.message        RENDERED TODAY, message-bubble.tsx:163
 *   tool_use.input       a string or a nested object of strings
 *
 * MEASURED AT HEAD, and it corrects [[P0-1750]] rather than restating it: of
 * those five, only `error.message` has a reader in this renderer right now.
 * There is no `content.type === 'file'` anywhere, `alt_text` appears only in
 * the type and its Zod schema, and `content-panel-file.tsx` renders
 * `FileContentData` from `contentPanelStore` -- a DIFFERENT type that this
 * union never feeds. So `error.message` is a live hole and the other four are
 * latent: they become live the day someone writes the switch arm, which is
 * exactly the moment nobody re-reads this file.
 *
 * WHY A WALK AND NOT FIVE CASES. Five cases is the shape that rots. A seventh
 * arm, or a new string field on an existing one, is added by someone who has
 * never read [[P0-1681]], and the list silently stops covering the union. The
 * walk has no allow-list: every string value inside `content`, at any depth,
 * crosses the filter. The only way to add an unfiltered string to a message is
 * to stop putting it in `content`.
 *
 * The filter is `sanitizeMessageText`, NOT `sanitizeTextInput`. [[P0-1752]]
 * measured the difference: the older function strips all of U+200B-U+200F,
 * which contains ZWJ and ZWNJ, and destroys every multi-person emoji, the
 * Persian ZWNJ prefix and Hindi conjuncts. This one removes only what can
 * REVERSE a strong run. The calibration arm in the test file is there because a
 * filter that passes every attack case by destroying everything is the vacuous
 * pass inverted.
 *
 * DEPTH. A content object is a plain JSON value off the wire, so `JSON.parse`
 * cannot produce a cycle and this recursion terminates. That is the whole of
 * the guarantee, and the previous version of this paragraph claimed more: it
 * said depth was "bounded by the contract" because a Zod schema capped
 * nesting at 5 levels. [[P3-1881]] measured that schema and it had ZERO
 * callers -- nothing validated an inbound message against it, so it bounded
 * nothing here, and [[P3-3162]] deleted it. The correction is recorded
 * rather than quietly dropped, because a limit a reader believes in is
 * worse than one they do not.
 *
 * WHAT THIS CONTROL DOES NOT REACH -- FINISH.md [[P3-2040]]
 * --------------------------------------------------------
 * `Message.metadata` is OUTSIDE `content` and is NOT filtered. That is a door
 * that was measured and deliberately left, not an oversight:
 * `metadata.research.reportMarkdown` is read by `research-card.tsx` and
 * rendered, and `llmContentForMessage` inlines it into the next prompt. A
 * blanket walk over it would be a different decision with a different cost --
 * `metadata` is an open `Record<string, unknown>` carrying structured data
 * this filter would flatten, not a message body.
 *
 * So the honest scope of this remediation, in one place:
 *   WHICH CLIENT   the desktop renderer, on READ. Nothing is rewritten; a
 *                  second client, `curl`, or a server-side export still gets
 *                  the raw text.
 *   WHICH ARMS     five of six content arms carry strings; only
 *                  `error.message` has a reader at HEAD. The other four are
 *                  defence for the day an arm is written.
 *   WHICH FIELD    `content`, and only `content`. `metadata` is not reached,
 *                  and `p0-2040-every-content-arm-crosses-the-filter.test.ts`
 *                  asserts that directly so the limit cannot drift into a
 *                  claim nobody checks.
 *
 * Returns the SAME REFERENCE, to the leaf, when nothing had to be removed.
 */
function sanitizeDeep(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeMessageText(value);
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => {
      const c = sanitizeDeep(v);
      if (c !== v) changed = true;
      return c;
    });
    return changed ? out : value;
  }
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src)) {
      const c = sanitizeDeep(src[key]);
      if (c !== src[key]) changed = true;
      out[key] = c;
    }
    return changed ? out : value;
  }
  return value;
}

function sanitizeTextContent(raw: Message): Message {
  const content: unknown = raw.content;
  if (content === null || typeof content !== 'object') return raw;
  const clean = sanitizeDeep(content);
  if (clean === content) return raw;
  return { ...raw, content: clean as Message['content'] };
}

export function ingestMessage(raw: Message): Message {
  // P3-26: the envelope is checked BEFORE the content, because a message with
  // no id cannot be repaired into the store at all — the repair would be the
  // thing that crashes. The id is minted locally and marked as such; it is NOT
  // a fabricated server id and nothing may send it back.
  //
  // This path is for READS of stored messages. The SEND path rejects instead:
  // see `processMessageQueue` in conversationStore.ts, where a POST that
  // answers with a non-message is a failed send, not a message to render.
  const envelopeDefect = describeEnvelopeDefect(raw);
  if (envelopeDefect) {
    const contentDefect = describeContentDefect((raw as Message | undefined)?.content);
    return {
      ...(raw as Message),
      id: `${CLIENT_MINTED_ID_PREFIX}${++mintedIdCounter}`,
      content: {
        type: 'error',
        error_type: 'malformed_response',
        message:
          `This message could not be read — the server sent ${envelopeDefect}` +
          `${contentDefect ? ` and ${contentDefect}` : ''}.`,
        retryable: false,
      },
      status: 'failed',
    } as Message;
  }

  const defect = describeContentDefect(raw?.content);
  if (!defect) return sanitizeTextContent(raw);
  return {
    ...raw,
    content: {
      type: 'error',
      error_type: 'malformed_response',
      message: `This message could not be read — the server sent ${defect}.`,
      // Not re-runnable from here: this is a persistence response, not a
      // generation, so re-asking would duplicate the turn rather than repair it.
      retryable: false,
    },
    status: 'failed',
  };
}

/** `ingestMessage` across a list, for the paged and embedded message routes. */
export function ingestMessages(raw: readonly Message[]): Message[] {
  return raw.map(ingestMessage);
}

export interface Message {
  id: string;
  conversation_id: string;
  parent_id: string | null;
  active_child_id: string | null;
  role: MessageRole;
  content: MessageContent;
  model: string | null;
  tier: string | null;
  tokens_input: number | null;
  tokens_output: number | null;
  cost: number | null;
  created_at: string;
  edited_at: string | null;
  status: MessageStatus;
  metadata: Record<string, unknown> | null;
}

// -- List / meta views -------------------------------------------------------

export interface ConversationMeta {
  id: string;
  title: string;
  model: string;
  preview: string;
  /**
   * The conversation's marking, as the server recorded it.
   *
   * FINISH.md P3-168 / P3-158, found while normalizing the marking at the
   * ingestion boundary. Go carries this field on BOTH of its ConversationMeta
   * types (chat and storage) and documents exactly why: so a client "can
   * distinguish an UNCLASSIFIED conversation from one whose marking was never
   * recorded (empty) BEFORE the user attempts an export and is refused". This
   * type did not have it, so the list the sidebar renders from discarded the
   * field on arrival and the capability the server deliberately shipped could
   * not be used from the client at all. Built, never joined.
   *
   * Optional because the server tags it `omitempty`: an ABSENT marking arrives
   * as `undefined` and must STAY `undefined`. It is not 'UNCLASSIFIED' -- see
   * P3-192 for what happens when a layer converts that absence into the one
   * value the egress gates permit.
   */
  classification?: Classification;
  /**
   * The folder this conversation is in, as the server recorded it.
   *
   * FINISH.md P3-1890, and the same shape as `classification` directly above.
   * Go sends `folder_id,omitempty` on BOTH the handler response and its
   * storage twin; this type did not declare it, so the sidebar's list
   * discarded it on arrival. The visible cost was that a conversation dragged
   * from folder A to folder B decremented nothing, because the store's
   * `sourceFolderId` parameter had no surface that could supply it -- the
   * capability was built on the server and never joined to the client.
   *
   * Optional and nullable for the same reason as `classification`: the server
   * tags it `omitempty`, so "not in a folder" arrives as an ABSENT key, and a
   * layer that turns that absence into a value invents a folder membership.
   */
  folder_id?: string | null;
  project_id: string | null;
  pinned: boolean;
  archived: boolean;
  message_count: number;
  total_tokens: number;
  total_cost: number;
  created_at: string;
  updated_at: string;
}

// -- Pagination --------------------------------------------------------------

export interface PagedResult<T> {
  items: T[];
  next_cursor: string | null;
  prev_cursor: string | null;
  total: number;
}

// -- API request types -------------------------------------------------------

export interface CreateConversationRequest {
  title?: string;
  model: string;
  system_prompt?: string;
  classification?: Classification;
  project_id?: string;
}

export interface UpdateConversationRequest {
  title?: string;
  model?: string;
  system_prompt?: string;
  pinned?: boolean;
  archived?: boolean;
  tags?: string[];
  /**
   * Project assignment. Empty string = clear (remove from project). Non-empty
   * string = set to that project id. Omitted = no change.
   */
  project_id?: string;
  /**
   * Folder assignment. Same empty-string-sentinel convention as `project_id`:
   * omitted = no change, `''` = back to sidebar root, `'<id>'` = move into
   * that folder.
   *
   * P0-1121. `chat.UpdateConversationRequest` has carried `FolderID` since
   * P3-46 and this type did not, so the one caller that needs it --
   * `folderStore.moveConversationToFolder` -- writes the body by hand:
   *
   *     body: JSON.stringify({ folder_id: folderId })
   *
   * at folderStore.ts:433, bypassing this type entirely. That is not a style
   * point. The whole purpose of a request type is that a field the server
   * cannot accept is a compile error rather than a silent 200, and a field
   * missing HERE does not fail loudly -- it pushes the call site out of the
   * type system, which is the state P3-46 was found in on the Go side and
   * fixed on the Go side only.
   */
  folder_id?: string;
  /**
   * Correct the conversation's marking.
   *
   * P0-102: this field existed on neither side. The server's
   * UpdateConversationRequest had no Classification field, so a PATCH carrying
   * one decoded cleanly, answered HTTP 200, and discarded the value -- a
   * conversation misfiled at creation was misfiled forever. That matters
   * because P3-147 found "Start from Template" produces `unclassified`
   * regardless of the configured default, and those conversations already
   * exist on disk.
   *
   * There is no "clear" sentinel and deliberately so: sending an empty string
   * is REJECTED by the server (400) rather than treated as a reset. A marking
   * can be corrected, never erased. The server audits the change as
   * conversation.reclassify, carrying both the old and the new value.
   */
  classification?: Classification;
}

export interface AddMessageRequest {
  parent_id?: string;
  role: MessageRole;
  content: MessageContent;
  file_ids?: string[];
  metadata?: Record<string, unknown>;
}
