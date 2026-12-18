// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Which typeface the app renders body text in.
 *
 * FINISH.md P3-115. The selector in settings-dialog.tsx wrote `rigrun:font` and
 * set `data-font` on the document in the same click, so it looked like it
 * worked. Nothing read the key at startup. After a restart the page rendered in
 * the default face while the settings card still showed "Dyslexic friendly"
 * ringed in accent — the control reported a preference the app was not
 * honouring, which is worse than a control that does nothing, because the user
 * has no reason to look.
 *
 * Same split as lib/chat-width.ts and for the same reason: `apply` is separate
 * from the setter so app start can apply the stored value without persisting
 * it again. A preference that needs a visit to the settings screen to take
 * effect is not a preference.
 *
 * The values match the `[data-font="…"]` selectors in src/app/globals.css.
 * `serif` is a selector that exists in the stylesheet with no card offering it;
 * it is accepted here so a profile that somehow holds it still renders, and it
 * is deliberately not in CHAT_FONTS, which is what the UI enumerates.
 */

export type ChatFont = 'default' | 'sans' | 'system' | 'dyslexic' | 'serif';

export const CHAT_FONT_STORAGE_KEY = 'rigrun:font';

export const DEFAULT_CHAT_FONT: ChatFont = 'default';

const VALID: readonly ChatFont[] = ['default', 'sans', 'system', 'dyslexic', 'serif'];

/** Read the stored preference. Anything unrecognised is the default. */
export function storedChatFont(): ChatFont {
  if (typeof window === 'undefined') return DEFAULT_CHAT_FONT;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(CHAT_FONT_STORAGE_KEY);
  } catch {
    return DEFAULT_CHAT_FONT;
  }
  return VALID.includes(raw as ChatFont) ? (raw as ChatFont) : DEFAULT_CHAT_FONT;
}

/** Apply a font to the document, without persisting it. */
export function applyChatFont(font: ChatFont): void {
  if (typeof document === 'undefined') return;
  document.documentElement.setAttribute('data-font', font);
}

/** Persist a font and apply it immediately. */
export function setChatFont(font: ChatFont): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(CHAT_FONT_STORAGE_KEY, font);
    } catch {
      // Storage unavailable. The face still changes for this session; the next
      // launch reads the default, which is what the selector will then show.
    }
  }
  applyChatFont(font);
}
