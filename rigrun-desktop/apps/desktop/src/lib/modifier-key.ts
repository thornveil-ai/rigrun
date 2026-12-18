// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1897 — one question, one answer, one place.
 *
 * "Which modifier key does this keyboard use" was asked FIVE times across the
 * renderer, by two different browser APIs, with two different regexes:
 *
 *   keyboard-shortcuts-overlay.tsx  `navigator.userAgent`  /Mac|iPod|iPhone|iPad/
 *   ConversationSearch.tsx          `navigator.userAgent`  /Mac|iPod|iPhone|iPad/
 *   sidebar-header.tsx              `navigator.platform`   /Mac|iPhone|iPad/
 *   settings-dialog.tsx             `navigator.platform`   /Mac|iPhone|iPad/
 *   template-editor.tsx             `navigator.platform`   /Mac|iPhone|iPad/
 *
 * `navigator.platform` is DEPRECATED, and the two regexes already disagree
 * about an iPod. On the shipping targets all five take the `Ctrl` branch, so no
 * test and no user will ever separate them — which is precisely why the drift
 * is free to grow, and why the audit finding that pointed here (`SHELL-M04`,
 * "a macOS glyph is shown on a Windows-only app") was WRONG about the symptom
 * and right to be looking.
 *
 * WHAT THIS DELIBERATELY DOES NOT UNIFY: the LABEL. A key-cap shows `⌘`, prose
 * shows `Cmd`, and a `Ctrl+`/`Ctrl` split is a matter of what follows it in the
 * markup. Those are three presentation choices and collapsing them would be a
 * regression dressed as consistency. What was never a choice is asking the
 * question five ways, so the DETECTION moves here and the labels stay at the
 * call sites, each now derived from one answer.
 *
 * (The labels also cannot move without changing the per-file hardcoded-string
 * counts that `i18n-baseline.json` pins, and this wave forbids regenerating a
 * shared baseline. That constraint did not decide the design above, but it is
 * the reason a future reader should not "finish the job" casually.)
 */

/**
 * True when the platform's primary shortcut modifier is Command rather than
 * Control.
 *
 * `userAgentData.platform` first: it is the non-deprecated answer and Chromium
 * — the only engine this product ships on — provides it. `userAgent` is the
 * fallback, chosen over `platform` because `platform` is deprecated and is the
 * one of the two the spec advises against. The `iPod` arm from the userAgent
 * regex is kept; dropping it would silently change behaviour for one of the
 * five call sites, which is the sort of quiet difference this module exists to
 * remove.
 *
 * SSR-safe: no `navigator` means no keyboard, and Control is the right default
 * for the platform this product ships on.
 */
export function isAppleKeyboard(): boolean {
  if (typeof navigator === 'undefined') return false;
  const withData = navigator as Navigator & { userAgentData?: { platform?: string } };
  const modern = withData.userAgentData?.platform;
  if (typeof modern === 'string' && modern.length > 0) {
    return /mac/i.test(modern);
  }
  return /Mac|iPod|iPhone|iPad/.test(navigator.userAgent);
}
