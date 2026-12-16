// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useTranslation } from 'react-i18next';

/**
 * The five user-facing strings this RENDERING package owns, and a translator
 * for them that does not require the consuming app's i18n bootstrap.
 *
 * FINISH.md P3-181. `CitationChip` and `CitationLink` render copy -- the
 * dead-citation placeholder and its labels -- so [[P3-169]] reached for
 * `react-i18next`, which was the right call for the immediate problem and made
 * a package whose job is turning markdown into DOM unable to render unless the
 * app had initialised i18next first. A future CLI renderer, an export path or a
 * test harness that mounts this package alone would crash on a hook, not on
 * anything to do with markdown.
 *
 * WHY A FALLBACK TABLE RATHER THAN PROPS. The row named two ways out. Props
 * move the strings to the consumer, which is honest and changes this package's
 * public API -- three new required strings on two components, threaded through
 * `MarkdownRenderer` from `message-bubble.tsx`, so every caller has to know
 * about citation copy in order to render a paragraph. The table keeps the API
 * at zero and still removes the hard requirement: **the app's translations win
 * whenever i18next is initialised, and English renders when it is not.**
 *
 * WHY `useTranslation` IS STILL CALLED, AND UNCONDITIONALLY. It is a hook;
 * calling it behind an `if` would break the rules of hooks the first time an
 * app initialised i18next between renders. `react-i18next` returns a `t` that
 * echoes the KEY when no resource is loaded, so the guard below is "did I get a
 * string back that is not simply the key I asked for" -- which is also what
 * catches a namespace the app forgot to register, a case the bootstrap-coupled
 * version rendered as the literal text `citation.unresolvedText`.
 */

/** The English this package falls back to. Keys match the app's `chat` namespace. */
export const CITATION_FALLBACKS: Record<string, string> = {
  // Copied from apps/desktop/src/locales/en/chat.json:222-224 so the two agree
  // word for word. They are not the SAME string by construction -- the app owns
  // its copy and this is a fallback -- but a fallback that says something
  // different from the shipped English would make "did i18next initialise?"
  // visible to the reader, which is the opposite of the point.
  'citation.unresolvedLabel': 'Citation {{id}}: source unavailable',
  'citation.unresolvedTitle':
    'Citation {{id}} — this source could not be resolved, so there is nothing to open.',
  'citation.unresolvedText': 'source unavailable',
};

function interpolate(template: string, vars?: Record<string, unknown>): string {
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole,
  );
}

export type CitationT = (key: string, vars?: Record<string, unknown>) => string;

/**
 * `t` for this package's own strings. Uses the app's translation when one is
 * available and this package's English when it is not.
 */
export function useCitationStrings(): CitationT {
  const { t } = useTranslation('chat');
  return (key: string, vars?: Record<string, unknown>): string => {
    const translated = t(key, vars as never) as unknown as string;
    // ONE condition, and it is the MEASURED one. With no i18next instance at
    // all, react-i18next v16 does not throw: `useTranslation` returns a `t`
    // that echoes the key and an `i18n` of `undefined` (probed against the real
    // library in this package's test environment, 2026-09-21). So "the key came
    // back" is the same signal for an absent bootstrap and for a namespace the
    // app forgot to register, and an `isInitialized` branch beside it would be
    // a second guard no test could tell from the first -- which is how a branch
    // nobody can falsify gets into a codebase.
    if (typeof translated !== 'string' || translated === key) {
      return interpolate(CITATION_FALLBACKS[key] ?? key, vars);
    }
    return translated;
  };
}
