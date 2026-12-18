// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useState, useEffect, useCallback, useRef } from 'react';
import DOMPurify from 'dompurify';
import { useHighlightedHtml } from './useHighlightedHtml';
import { saveBlob } from '@rigrun/shared/save-blob';
import { saveOutcomeNotice, saveFailureReason } from '@rigrun/shared/save-outcome';
import { codeFilename } from '@rigrun/shared/lang-extensions';
import type { CodeBlockProps } from '../types';

// The language -> extension table used to live here, and was the only copy in
// the repo — which is why content-panel-code.tsx, unable to import from this
// package, interpolated the language itself and saved `code.python`. It is now
// @rigrun/shared/lang-extensions and both call sites use it. FINISH.md P3-316.

/** DOMPurify config for Shiki syntax-highlighted output. */
const CODE_SANITIZE_CONFIG = {
  ALLOWED_TAGS: ['span', 'pre', 'code'],
  ALLOWED_ATTR: ['class', 'style'],
};

/** Decode common HTML entities that may leak through the parser pipeline. */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

const GENERIC_FENCE_LABELS = new Set([
  '',
  'artifact',
  'code',
  'snippet',
  'text',
  'plain',
  'plaintext',
  'txt',
]);

/**
 * Infer a canonical Shiki language name when the model omitted the fence
 * language or wrote a generic/protocol fence such as ```artifact.
 */
export function inferLanguageFromCode(code: string): string | null {
  const trimmed = code.trim();
  if (!trimmed) return null;

  if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<div\b|<section\b|<main\b|<script\b|<style\b|<svg\b)/i.test(trimmed)) {
    return 'html';
  }
  if (/^#!\s*\/(?:usr\/bin\/env\s+)?(?:ba|z)?sh\b/m.test(trimmed)) {
    return 'bash';
  }
  if (/^#!\s*\/(?:usr\/bin\/env\s+)?python/m.test(trimmed)) {
    return 'python';
  }
  if (/^#!\s*\/(?:usr\/bin\/env\s+)?node\b/m.test(trimmed)) {
    return 'javascript';
  }
  if (/^\s*package\s+[A-Za-z_]\w*\s*$/m.test(trimmed) || /\bfunc\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\(/.test(trimmed)) {
    return 'go';
  }
  if (
    /\bfn\s+[A-Za-z_]\w*\s*(?:<[^>]*>)?\s*\(/.test(trimmed) &&
    (/\blet\s+mut\b/.test(trimmed) || /\bprintln!\s*\(/.test(trimmed) || /->\s*[A-Za-z&]/.test(trimmed) || /^\s*use\s+\w+::/m.test(trimmed))
  ) {
    return 'rust';
  }
  if (
    /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\([^)]*\)\s*(?:->[^:]+)?\s*:/m.test(trimmed) ||
    /^\s*from\s+[A-Za-z_][\w.]*\s+import\s+/m.test(trimmed) ||
    /\bif\s+__name__\s*==\s*['"]__main__['"]\s*:/.test(trimmed)
  ) {
    return 'python';
  }
  if (
    /^\s*(?:export\s+)?(?:interface|type)\s+[A-Z]\w*/m.test(trimmed) ||
    /\bfunction\s+[A-Za-z_$][\w$]*\s*(?:<[^>]+>)?\s*\([^)]*:\s*(?:string|number|boolean|any|unknown|void|Record<|Array<)/.test(trimmed) ||
    /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*:\s*(?:string|number|boolean|any|unknown|Record<|Array<)/.test(trimmed)
  ) {
    return 'typescript';
  }
  if (
    /\b(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/.test(trimmed) ||
    /\b(?:const|let|var)\s+[A-Za-z_$[{]/.test(trimmed) ||
    /\bconsole\.(?:log|error|warn|info)\s*\(/.test(trimmed) ||
    /\b(?:module\.exports|export\s+(?:default|function|const|class))\b/.test(trimmed) ||
    /\([^)\n]*\)\s*=>\s*(?:\{|[^\n;]+)/.test(trimmed)
  ) {
    return 'javascript';
  }
  if (/^\s*(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|CREATE\s+TABLE|ALTER\s+TABLE)\b/im.test(trimmed)) {
    return 'sql';
  }
  if (
    ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))) &&
    /"[^"]+"\s*:/.test(trimmed)
  ) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      // Not valid JSON; continue to fallback.
    }
  }
  return null;
}

export function resolveCodeBlockLanguage(rawLanguage: string, code: string): string {
  const normalized = rawLanguage.trim().toLowerCase();
  if (!GENERIC_FENCE_LABELS.has(normalized)) {
    return rawLanguage;
  }
  const inferred = inferLanguageFromCode(code);
  if (inferred) {
    return inferred;
  }
  if (normalized === 'artifact' || normalized === 'code' || normalized === 'snippet' || normalized === '') {
    return 'text';
  }
  return rawLanguage;
}

/**
 * Code block component with syntax highlighting via @rigrun/syntax-highlighter,
 * a copy-to-clipboard button, language badge, and optional line numbers.
 */
export const CodeBlock: React.FC<CodeBlockProps> = ({
  code,
  language = 'text',
  showLineNumbers = true,
  className,
}) => {
  const [copied, setCopied] = useState(false);
  const [wordWrap, setWordWrap] = useState(false);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // What the last Save did, and why the last Copy did not. Declared here rather
  // than beside their handlers so no closure reads a `const` before its line.
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const effectiveLanguage = resolveCodeBlockLanguage(language, code);

  const { html: highlightedHtml, grammarLoaded } = useHighlightedHtml({
    code,
    language: effectiveLanguage,
    showLineNumbers,
  });

  /** Show "Copied!" for two seconds. Only ever called when a copy SUCCEEDED. */
  const announceCopied = useCallback(() => {
    setCopied(true);
    if (copyTimeoutRef.current) {
      clearTimeout(copyTimeoutRef.current);
    }
    copyTimeoutRef.current = setTimeout(() => {
      setCopied(false);
      copyTimeoutRef.current = null;
    }, 2000);
  }, []);

  // ---------------------------------------------------------------------------
  // Copy — FINISH.md P0-203, found by the same `packages/` sweep.
  //
  // The `execCommand` fallback below IGNORED its return value and called
  // `setCopied(true)` unconditionally. `document.execCommand('copy')` returns a
  // boolean and returns FALSE when the command is unsupported or the browser
  // refuses it without a user gesture — which is the situation the fallback
  // exists for, since it only runs after the async Clipboard API has already
  // thrown. So the one path that most needed to report failure was the one that
  // could not: the button said "Copied!", the clipboard still held whatever it
  // held before, and the user pasted the wrong thing.
  //
  // Same class as the download this row is named for — a success announced by a
  // mechanism that never checked — so it is fixed here rather than left because
  // it is "only" the clipboard.
  // ---------------------------------------------------------------------------
  const handleCopy = useCallback(async () => {
    const decoded = decodeHtmlEntities(code);
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(decoded);
      announceCopied();
      return;
    } catch {
      // Clipboard API unavailable or refused. Fall through to the legacy path.
    }

    // Fallback: a hidden textarea plus the legacy command.
    const textarea = document.createElement('textarea');
    textarea.value = decoded;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    } finally {
      document.body.removeChild(textarea);
    }

    if (ok) {
      announceCopied();
      return;
    }
    // Loud, not quiet. The alternative is a button that lies.
    setCopyError('The code could not be copied to the clipboard. Select it and copy manually.');
  }, [code, announceCopied]);

  // -------------------------------------------------------------------------
  // Save code as file — FINISH.md P0-203.
  //
  // This was `URL.createObjectURL` + a synthetic `<a download>` + `click()`:
  // the exact mechanism P0-160 and P0-167 removed from every other download in
  // the app. On the packaged renderer's `app://` origin the blob URL is minted
  // as `blob:app://localhost/…`, the click throws nothing, Electron's
  // `will-download` never fires, and NOTHING IS WRITTEN. Measured in the
  // packaged app twice: pressing Save produced zero `showSaveDialog` calls,
  // zero bytes on disk, and a transient `.tmp` that vanished — while the
  // converted content-panel download, in the same conversation and over the
  // same code, wrote a file.
  //
  // It survived because P0-167's sweep scoped itself to `apps/desktop/src`,
  // `src` and `electron/main`. `packages/` was not one of the roots, so this
  // button was never enumerated and the gate that was meant to catch the next
  // one could not see it either.
  //
  // Three outcomes now, none of them silence. A cancel is its own answer: not
  // a success, not an error, and NOT nothing — rendering nothing on cancel is
  // indistinguishable, to the person looking at the screen, from the no-op
  // being fixed.
  // -------------------------------------------------------------------------
  const handleDownload = useCallback(() => {
    setSaveNotice(null);
    setSaveError(null);
    const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
    saveBlob(blob, codeFilename(effectiveLanguage))
      .then((outcome) => setSaveNotice(saveOutcomeNotice(outcome)))
      .catch((err: unknown) => setSaveError(saveFailureReason(err)));
  }, [code, effectiveLanguage]);

  // Cleanup timeout on unmount.
  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current) {
        clearTimeout(copyTimeoutRef.current);
      }
    };
  }, []);

  const displayLanguage = grammarLoaded ? effectiveLanguage : `${effectiveLanguage} (plain)`;

  return (
    <div
      className={`rigrun-code-block${className ? ` ${className}` : ''}`}
      style={{
        position: 'relative',
        borderRadius: '8px',
        overflow: 'hidden',
        background: '#0D1B1C',
        fontSize: '13px',
        lineHeight: '1.5',
      }}
    >
      {/* Header bar with language badge and copy button */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          padding: '6px 12px',
          background: 'rgba(77, 172, 176, 0.06)',
          borderBottom: '1px solid rgba(77, 172, 176, 0.1)',
        }}
      >
        <span
          style={{
            fontSize: '11px',
            color: '#8BADB0',
            fontFamily: 'monospace',
            textTransform: 'uppercase',
            letterSpacing: '0.5px',
          }}
        >
          {displayLanguage}
        </span>
        <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
          {/* Preview button for HTML code blocks */}
          {effectiveLanguage === 'html' && (
            <HeaderBtn
              onClick={() => {
                // Pass raw code to the preview panel. The sandboxed iframe
                // (sandbox="allow-scripts") provides security isolation —
                // DOMPurify is not needed here and strips <style>/<head> tags
                // which breaks CSS rendering in the preview.
                window.dispatchEvent(
                  new CustomEvent('rigrun:preview-html', {
                    detail: { html: code },
                  })
                );
              }}
              label="Preview HTML"
              accent
            >
              Preview
            </HeaderBtn>
          )}
          {/* Wrap toggle */}
          <HeaderBtn
            onClick={() => setWordWrap((w) => !w)}
            label={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
          >
            {wordWrap ? 'Unwrap' : 'Wrap'}
          </HeaderBtn>
          {/* Save as file */}
          <HeaderBtn onClick={handleDownload} label="Save as file">
            Save
          </HeaderBtn>
          {/* Copy */}
          <HeaderBtn
            onClick={handleCopy}
            label={copied ? 'Copied!' : 'Copy code'}
            success={copied}
          >
            {copied ? 'Copied!' : 'Copy'}
          </HeaderBtn>
        </div>
      </div>

      {/* Code content */}
      <div
        style={{
          padding: '12px 16px',
          overflow: 'auto',
          maxHeight: '600px',
          ...(wordWrap ? { whiteSpace: 'pre-wrap' as const, wordBreak: 'break-word' as const } : {}),
        }}
      >
        {highlightedHtml ? (
          <pre
            style={{ margin: 0 }}
            dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(highlightedHtml, CODE_SANITIZE_CONFIG) }}
          />
        ) : (
          <pre
            style={{
              margin: 0,
              color: '#E0EAEB',
              fontFamily: 'monospace',
            }}
          >
            <code>{code}</code>
          </pre>
        )}
      </div>

      {/* What the last Save did. P0-203: three outcomes, and none of them is
          silence. `role="status"` for written and cancelled, `role="alert"`
          only for a real failure — a user who dismissed the native dialog did
          not hit a bug and must not be told they did. */}
      {(saveNotice || saveError || copyError) && (
        <div
          style={{
            padding: '6px 12px',
            borderTop: '1px solid rgba(77, 172, 176, 0.1)',
            fontSize: '11px',
          }}
        >
          {saveError && (
            <p role="alert" style={{ margin: 0, color: '#EF5350' }}>
              {saveError}
            </p>
          )}
          {copyError && (
            <p role="alert" style={{ margin: 0, color: '#EF5350' }}>
              {copyError}
            </p>
          )}
          {saveNotice && (
            <p role="status" style={{ margin: 0, color: '#8BADB0' }}>
              {saveNotice}
            </p>
          )}
        </div>
      )}
    </div>
  );
};

/** Small header bar button used in code block toolbar. */
function HeaderBtn({
  onClick,
  label,
  accent,
  success,
  children,
}: {
  onClick: () => void;
  label: string;
  accent?: boolean;
  success?: boolean;
  children: React.ReactNode;
}) {
  const color = success ? '#66BB6A' : accent ? '#4DACB0' : '#8BADB0';
  const borderColor = accent ? 'rgba(77, 172, 176, 0.3)' : 'rgba(255,255,255,0.15)';
  return (
    <button
      onClick={onClick}
      aria-label={label}
      style={{
        background: 'none',
        border: `1px solid ${borderColor}`,
        borderRadius: '4px',
        color,
        cursor: 'pointer',
        padding: '2px 8px',
        fontSize: '11px',
        fontFamily: 'inherit',
        transition: 'color 0.15s, border-color 0.15s, background 0.15s',
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = accent
          ? 'rgba(77, 172, 176, 0.1)'
          : 'rgba(255,255,255,0.05)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = 'none';
      }}
    >
      {children}
    </button>
  );
}

export interface HighlightedCodeProps {
  code: string;
  language?: string;
  showLineNumbers?: boolean;
  className?: string;
  style?: React.CSSProperties;
  trailing?: React.ReactNode;
  /** Plain text until streaming stops, then highlighted once. */
  isStreaming?: boolean;
}

/**
 * Chromeless Shiki syntax-highlighted code surface for dedicated panels
 * (e.g. ContentPanelArtifact / ContentPanelCode) that supply their own
 * toolbar chrome (BB9). Shares the exact same highlighter, language
 * inference, and DOMPurify allowlist as CodeBlock.
 */
export const HighlightedCode: React.FC<HighlightedCodeProps> = ({
  code,
  language = 'text',
  showLineNumbers = true,
  className,
  style,
  trailing,
  isStreaming = false,
}) => {
  const effectiveLanguage = resolveCodeBlockLanguage(language, code);

  const { html: highlightedHtml } = useHighlightedHtml({
    code,
    language: effectiveLanguage,
    showLineNumbers,
    isStreaming,
  });

  return (
    <div
      data-testid="highlighted-code"
      data-language={effectiveLanguage}
      data-highlighted={highlightedHtml ? 'true' : 'false'}
      className={className}
      style={{
        backgroundColor: 'var(--c-bg-surface)',
        color: 'var(--c-text-primary)',
        fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
        fontSize: '13px',
        lineHeight: '1.6',
        ...style,
      }}
    >
      {highlightedHtml ? (
        <pre
          style={{ margin: 0 }}
          dangerouslySetInnerHTML={{
            __html: DOMPurify.sanitize(highlightedHtml, CODE_SANITIZE_CONFIG),
          }}
        />
      ) : (
        <pre style={{ margin: 0, color: 'inherit', fontFamily: 'inherit' }}>
          <code className={`language-${effectiveLanguage}`}>{code}</code>
        </pre>
      )}
      {trailing}
    </div>
  );
};

export default CodeBlock;
