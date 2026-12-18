// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useRef, useState } from 'react';
import { highlight } from '@rigrun/syntax-highlighter';

/** Above either limit the code is shown as plain text; highlighting it can freeze the window. */
export const HIGHLIGHT_MAX_CHARS = 200_000;
export const HIGHLIGHT_MAX_LINES = 3_000;
/** Minimum quiet time before a changed string is re-highlighted. */
export const HIGHLIGHT_DEBOUNCE_MS = 250;

export function exceedsHighlightCap(code: string): boolean {
  if (code.length > HIGHLIGHT_MAX_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10 && ++lines > HIGHLIGHT_MAX_LINES) return true;
  }
  return false;
}

const EMPTY_HIGHLIGHT = { html: '', grammarLoaded: false };

interface HighlightInput {
  code: string;
  language: string;
  showLineNumbers: boolean;
  /** While true the code is still arriving: show plain text, highlight once it stops. */
  isStreaming?: boolean;
}

/**
 * Highlights `code` without running on every render or streamed chunk: nothing
 * runs past the size cap or while streaming, an unchanged input is never
 * highlighted twice, and changes after the first highlight are debounced.
 */
export function useHighlightedHtml({
  code,
  language,
  showLineNumbers,
  isStreaming = false,
}: HighlightInput): { html: string; grammarLoaded: boolean } {
  const [state, setState] = useState<{ key: string | null; html: string; grammarLoaded: boolean }>({
    key: null,
    html: '',
    grammarLoaded: false,
  });
  const lastKeyRef = useRef<string | null>(null);
  const startedRef = useRef(false);
  const skip = isStreaming || exceedsHighlightCap(code);
  const key = skip ? null : `${language}\u0000${showLineNumbers ? 1 : 0}\u0000${code}`;

  useEffect(() => {
    if (key === null) {
      lastKeyRef.current = null;
      startedRef.current = false;
      return;
    }
    if (lastKeyRef.current === key) return;

    let cancelled = false;
    const run = () => {
      highlight({ code, language, theme: 'rigrun-dark', showLineNumbers })
        .then((result) => {
          if (cancelled) return;
          lastKeyRef.current = key;
          setState({ key, html: result.html, grammarLoaded: result.grammarLoaded });
        })
        .catch(() => {
          if (cancelled) return;
          lastKeyRef.current = key;
          setState({ key, html: '', grammarLoaded: false });
        });
    };

    if (!startedRef.current) {
      startedRef.current = true;
      run();
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(run, HIGHLIGHT_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [code, language, showLineNumbers, key]);

  // A result is shown only for the input it was computed from, so skipped or
  // changed input falls back to plain text until its own highlight arrives.
  if (key === null || state.key !== key) return EMPTY_HIGHLIGHT;
  return { html: state.html, grammarLoaded: state.grammarLoaded };
}
