// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Message } from '@rigrun/chat-engine';
import { CLIENT_MINTED_ID_PREFIX, getActivePath } from '@rigrun/chat-engine';

// ---------------------------------------------------------------------------
// conversationVisiblePath
//
// FINISH.md P3-58. Messages form a TREE. Which of its paths the user is looking
// at was resolved in exactly one place -- MessageList -- and the LLM prompt was
// built somewhere else, from the flat `messages` array, with no path resolution
// at all:
//
//     const messages = useConversationStore.getState().messages;
//     const chatMessages = messages.filter(m => m.content.type === 'text')...
//
// That was survivable only because the client DELETED every sibling the instant
// one was created (`editMessageAsBranch` truncated the array), so the flat array
// and the visible path were the same list and the difference could not show.
// Once editing creates a real branch and the store keeps both halves of it, the
// flat array is a transcript that never happened: both versions of an edited
// question, plus the answer to the one the user threw away.
//
// So the resolution lives here and both callers use it. THE MODEL IS SENT THE
// TRANSCRIPT THE USER IS LOOKING AT -- not a superset of it, and not a subset.
// A second copy of this walk is the bug, not the fix.
// ---------------------------------------------------------------------------

/** True for a message that exists only on the client so far. */
function isProvisional(m: Message): boolean {
  // FINISH.md P3-26. This read `m.id.startsWith(...)` on an id the ingestion
  // boundary allowed to be `undefined`, and it is the FIRST of the app's many
  // `.id.startsWith()` calls that a `/code` response reached — above the
  // per-row ErrorBoundary, so a single bad response unmounted the entire
  // transcript. The id is now guaranteed a string by `ingestMessage`; the
  // typeof check stays as the local statement of that invariant, so this
  // function can never again be the place the application dies.
  if (typeof m.id !== 'string') return true;
  return (
    m.id.startsWith('optimistic-') ||
    m.id.startsWith('streaming-') ||
    // A message the client had to name itself is by definition not in the
    // server's tree, so the `active_child_id` walk can never reach it. Without
    // this it would be silently dropped from the visible path — turning the
    // loud error bubble P3-20 built back into the silence P3-26 is about.
    m.id.startsWith(CLIENT_MINTED_ID_PREFIX) ||
    m.status === 'pending'
  );
}

/**
 * The messages on the branch currently being displayed, in order.
 *
 * Walks `active_child_id` from the conversation root, then appends any
 * provisional message the walk could not reach yet. System and tool messages
 * are RETAINED -- callers that do not render them filter them out themselves,
 * because the prompt builders need the system root and the list does not.
 *
 * @param messages   The full flat message array from the store.
 * @param rootId     `activeConversation.root_id`, when it is known.
 */
export function conversationVisiblePath(
  messages: Message[],
  rootId: string | null | undefined,
): Message[] {
  if (messages.length === 0) return messages;

  // BUG-024, preserved verbatim in intent: `getActivePath` produces nothing
  // usable in two real situations -- a brand-new conversation whose `root_id`
  // is not on the client yet, and a tree whose `active_child_id` chain has not
  // been repaired after a reload. Rendering a blank transcript over a
  // conversation that has messages is worse than rendering the flat array, so
  // the flat array is what an unresolvable path falls back to.
  //
  // This is NOT a fallback that invents an answer: it is the same list the
  // caller already had. What it must never do is silently return a *different*
  // branch, which is why the emptiness test below looks for any renderable
  // message rather than for a non-empty path (a path of just the system root
  // renders nothing).
  let path: Message[] = [];
  if (rootId) {
    if (messages.some((m) => m.id === rootId)) {
      path = getActivePath(messages, rootId);
    } else {
      // B7: When the root message is not in the client's array yet (or scrolled
      // out of the 200-message window), start the walk at the newest message
      // whose parent_id is rootId or null and follow active_child_id from there.
      for (let i = messages.length - 1; i >= 0; i--) {
        const candidate = messages[i];
        if (candidate && (candidate.parent_id === rootId || candidate.parent_id === null)) {
          path = getActivePath(messages, candidate.id);
          break;
        }
      }
    }
  }
  const resolved = path.some((m) => m.role !== 'system' && m.role !== 'tool')
    ? path
    : messages;

  if (resolved === messages) return messages;

  // BUG-025: during streaming, optimistic and streaming messages may not be
  // linked into the `active_child_id` chain yet. They belong to the branch on
  // screen by construction -- they were created on it.
  const onPath = new Set(resolved.map((m) => m.id));
  const provisional = messages.filter((m) => !onPath.has(m.id) && isProvisional(m));
  return provisional.length > 0 ? [...resolved, ...provisional] : resolved;
}
