// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * How wide a line of chat is allowed to get.
 *
 * The default, 680px, is about 75 characters at the 15px body size — the
 * comfortable reading measure, and the reason every serious chat app caps this
 * rather than letting prose run the full width of the window. That part was
 * never wrong.
 *
 * What was wrong is that it was a fixed literal repeated across eight
 * components. A measure that suits a 1200px window leaves a 5120px ultrawide
 * showing a narrow strip of text in four thousand pixels of empty space, and
 * there was no setting, no variable, and nothing a user could do about it.
 *
 * So the measure stays the default and becomes a preference. Wide is for large
 * displays where the reading loss is worth reclaiming the space; Full is for
 * tables, wide code, and side-by-side diffs, where the content is not prose and
 * the measure argument does not apply.
 */

export type ChatWidth = 'comfortable' | 'wide' | 'full';

export const CHAT_WIDTH_STORAGE_KEY = 'rigrun:appearance:chatWidth';

export const CHAT_WIDTHS: {
  value: ChatWidth;
  label: string;
  /** What the reader gets, in their terms — not a pixel count. */
  hint: string;
  measure: string;
}[] = [
  { value: 'comfortable', label: 'Comfortable', hint: 'Easiest to read', measure: '820px' },
  { value: 'wide', label: 'Wide', hint: 'More on screen', measure: '1120px' },
  { value: 'full', label: 'Full width', hint: 'Best for tables and code', measure: '100%' },
];

export const DEFAULT_CHAT_WIDTH: ChatWidth = 'comfortable';

function measureFor(width: ChatWidth): string {
  return CHAT_WIDTHS.find((w) => w.value === width)?.measure ?? '820px';
}

/** Read the stored preference, falling back to the default. */
export function storedChatWidth(): ChatWidth {
  if (typeof window === 'undefined') return DEFAULT_CHAT_WIDTH;
  const raw = window.localStorage.getItem(CHAT_WIDTH_STORAGE_KEY);
  return CHAT_WIDTHS.some((w) => w.value === raw) ? (raw as ChatWidth) : DEFAULT_CHAT_WIDTH;
}

/**
 * Apply a width to the document, without persisting it.
 *
 * Separate from the setter so the app can apply the stored value at startup.
 * The previous appearance preference in this app (theme) is only applied from
 * inside the settings dialog, which means it does not take effect until the
 * user opens settings — a preference that needs a visit to the settings screen
 * to work is not a preference.
 */
export function applyChatWidth(width: ChatWidth): void {
  if (typeof document === 'undefined') return;
  document.documentElement.style.setProperty('--chat-measure', measureFor(width));
}

/** Persist a width and apply it immediately. */
export function setChatWidth(width: ChatWidth): void {
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, width);
  }
  applyChatWidth(width);
}
