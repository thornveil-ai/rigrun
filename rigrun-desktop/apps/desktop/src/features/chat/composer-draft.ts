// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Composer draft storage.
 *
 * Unsent composer text is kept per conversation in localStorage so switching
 * chats does not throw away what you were typing.
 *
 * The key was previously built inline in four separate places in
 * rich-input-container.tsx. That is fine until something OUTSIDE the composer
 * needs to write a draft — which the cancel path now does — at which point two
 * copies of the same ternary have to agree forever.
 */

import { sanitizeMessageText } from '@rigrun/shared/sanitize';

const PREFIX = 'rigrun:draft:';

/**
 * Storage key for a conversation's draft.
 *
 * A conversation that does not exist yet (the user is typing into a fresh
 * chat) shares the "new" slot, matching the composer's existing behaviour.
 */
export function draftKey(conversationId: string | null | undefined): string {
  return conversationId ? `${PREFIX}${conversationId}` : `${PREFIX}new`;
}

/**
 * Read a draft, or '' when there is none. localStorage may be unavailable.
 *
 * FINISH.md P3-1951, the other half of the owner's decision. Filtering at the
 * paste handler stops a spoofed run ENTERING the composer from now on; it does
 * nothing about a draft already sitting in localStorage, written before that
 * change or by anything else with access to this origin. Filtering on READ is
 * the boundary that matters, because reading is what puts those bytes back on
 * screen.
 *
 * On READ rather than on write, deliberately: a filter on write leaves every
 * existing stored draft untouched and trusts that nothing else ever writes the
 * key. This way the composer cannot display a run it would refuse to send, no
 * matter how the bytes got into storage.
 */
export function readDraft(conversationId: string | null | undefined): string {
  try {
    return sanitizeMessageText(localStorage.getItem(draftKey(conversationId)) ?? '');
  } catch {
    return '';
  }
}

/** Write a draft, or clear it when the text is blank. */
export function writeDraft(conversationId: string | null | undefined, text: string): void {
  try {
    const key = draftKey(conversationId);
    if (text.trim()) {
      localStorage.setItem(key, text);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable — a lost draft is not worth failing a send over */
  }
}

/** Remove a draft outright, e.g. once its text has actually been sent. */
export function clearDraft(conversationId: string | null | undefined): void {
  try {
    localStorage.removeItem(draftKey(conversationId));
  } catch {
    /* ignore */
  }
}

/**
 * Put text back into the composer draft without destroying what is already
 * there.
 *
 * Used when Stop discards queued messages. Those messages are text the user
 * typed and never got back, so throwing them away to honour the button would
 * trade one silent loss for another. Existing draft text wins the top position
 * because it is what the user is looking at right now; the recovered text is
 * appended below it.
 */
export function restoreDraft(conversationId: string | null | undefined, recovered: string[]): void {
  const texts = recovered.map((t) => t.trim()).filter(Boolean);
  if (texts.length === 0) return;

  const existing = readDraft(conversationId).trim();
  const combined = existing ? [existing, ...texts] : texts;
  writeDraft(conversationId, combined.join('\n\n'));
}

/**
 * Carry the conversation-less draft over to the conversation that just got
 * created. FINISH.md P3-18.
 *
 * WHAT `new` ACTUALLY IS
 * ---------------------
 * `rigrun:draft:new` is not "a conversation named new". It is the composer
 * BEFORE IT HAS A NAME. On a fresh page there is no conversation id, so the
 * draft goes there; the first send creates a real conversation and the composer
 * — the same React instance, kept alive by P3-17 — acquires an id.
 *
 * That transition is a RENAME, not a switch. Nothing about it should touch what
 * the user is typing. Treating it as a switch is the whole defect: the restore
 * effect looked up the brand-new id's slot, found it empty (a conversation
 * created two hundred milliseconds ago has never had a draft), and cleared the
 * editor. The text was on screen one frame and gone the next, and the copy left
 * behind in the `new` slot belonged to no conversation anyone would ever open.
 *
 * WHY THE ON-SCREEN TEXT WINS OVER THE STORED COPY
 * ------------------------------------------------
 * Saving is debounced by 500ms, so at the moment of the rename the stored copy
 * can be up to half a second stale — every character typed inside that window
 * exists only in the editor. `onScreenText` is therefore preferred when the
 * caller can supply it.
 *
 * It is OPTIONAL for a specific reason. TiptapEditor is created with
 * `immediatelyRender: false`, so on the first commit the editor handle is
 * `null` and every imperative call on it is a silent `editor?.…` no-op — the
 * mechanism Wave 15A documented. A caller that cannot read the editor passes
 * nothing and the stored copy is used, which is worse by up to 500ms and never
 * worse than losing the draft.
 *
 * The `new` slot is cleared either way. It has to be: a nameless draft that
 * outlives the naming is the next fresh chat opening with somebody else's
 * half-finished sentence in it.
 */
export function adoptNewDraft(conversationId: string, onScreenText?: string): void {
  // Without an id this would clear the `new` slot and then write straight back
  // into it, which is a no-op on a good day and data loss on a bad one.
  if (!conversationId) return;

  const stored = readDraft(null);
  const text = onScreenText && onScreenText.trim() ? onScreenText : stored;

  clearDraft(null);
  if (!text.trim()) return;

  const existing = readDraft(conversationId).trim();
  if (!existing) {
    writeDraft(conversationId, text);
    return;
  }
  if (existing === text.trim()) return;

  // The destination already holding a draft cannot happen from the only caller
  // — a conversation created moments ago has never had one — but if it ever
  // does, neither text is thrown away. Same rule and same reasoning as
  // restoreDraft above: silently discarding something the user typed in order
  // to make a transition tidy is the defect, not the fix for it.
  restoreDraft(conversationId, [text]);
}
