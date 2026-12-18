// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';

// ---------------------------------------------------------------------------
// InlineMessageEditor
//
// Replaces the message bubble content when the user clicks "Edit." Renders
// an auto-expanding textarea with a branch warning banner, Save/Cancel
// buttons, and a character count. Matches Claude's edit UX: editing creates
// a new branch while preserving the original message.
// ---------------------------------------------------------------------------

interface InlineMessageEditorProps {
  /** The ID of the message being edited. */
  messageId: string;
  /** The current text content of the message. */
  initialContent: string;
  /** Called when the user confirms the edit. */
  onSave: (newContent: string) => void;
  /** Called when the user cancels editing. */
  onCancel: () => void;
}

const MAX_LENGTH = 32_000;

export const InlineMessageEditor = React.memo(function InlineMessageEditor({
  messageId,
  initialContent,
  onSave,
  onCancel,
}: InlineMessageEditorProps) {
  const [value, setValue] = useState(initialContent);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Auto-focus and select all text when entering edit mode
  useEffect(() => {
    const ta = textareaRef.current;
    if (ta) {
      ta.focus();
      ta.setSelectionRange(0, ta.value.length);
    }
  }, []);

  // Auto-resize textarea to fit content
  const adjustHeight = useCallback(() => {
    const ta = textareaRef.current;
    if (ta) {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(ta.scrollHeight, 400)}px`;
    }
  }, []);

  useEffect(() => {
    adjustHeight();
  }, [value, adjustHeight]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      if (e.target.value.length <= MAX_LENGTH) {
        setValue(e.target.value);
      }
    },
    [],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      } else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const trimmed = value.trim();
        if (trimmed && trimmed !== initialContent) {
          onSave(trimmed);
        } else if (trimmed === initialContent) {
          // No changes — just cancel
          onCancel();
        }
      }
    },
    [value, initialContent, onSave, onCancel],
  );

  const handleSave = useCallback(() => {
    const trimmed = value.trim();
    if (trimmed && trimmed !== initialContent) {
      onSave(trimmed);
    } else {
      onCancel();
    }
  }, [value, initialContent, onSave, onCancel]);

  const isChanged = value.trim() !== initialContent;
  const charCount = value.length;

  return (
    <div
      className="w-full"
      data-editing-message={messageId}
    >
      {/* Branch warning banner */}
      <div
        className="mb-2 flex items-center gap-2 rounded-md px-3 py-2 text-xs"
        style={{
          backgroundColor: 'color-mix(in srgb, var(--c-accent) 10%, transparent)',
          border: '1px solid color-mix(in srgb, var(--c-accent) 20%, transparent)',
          color: 'var(--c-accent)',
        }}
        role="alert"
        id={`edit-warning-${messageId}`}
      >
        <svg
          className="h-3.5 w-3.5 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
        <span>Editing this message will create a new conversation branch. You can switch between branches using the arrow navigation buttons.</span>
      </div>

      {/* Editor textarea */}
      <textarea
        ref={textareaRef}
        value={value}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        className="w-full resize-none rounded-lg px-3 py-2 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-offset-0"
        style={{
          backgroundColor: 'var(--c-border)',
          border: '1px solid var(--c-accent)',
          color: 'var(--c-text-primary)',
          minHeight: '60px',
          maxHeight: '400px',
        }}
        aria-label="Edit message"
        aria-describedby={`edit-warning-${messageId}`}
        maxLength={MAX_LENGTH}
        rows={1}
      />

      {/* Footer: character count + Save/Cancel */}
      <div className="mt-1.5 flex items-center justify-between">
        <span
          className="text-[10px] tabular-nums"
          style={{ color: charCount > MAX_LENGTH * 0.9 ? 'var(--c-danger)' : 'var(--c-text-tertiary)' }}
        >
          {charCount.toLocaleString()} / {MAX_LENGTH.toLocaleString()}
        </span>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            Cancel
          </button>

          <button
            type="button"
            onClick={handleSave}
            disabled={!isChanged || !value.trim()}
            className="rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:opacity-40 disabled:cursor-not-allowed"
            style={{
              backgroundColor: isChanged ? 'var(--c-accent)' : 'var(--c-bg-hover)',
              color: isChanged ? 'var(--c-bg-primary)' : 'var(--c-text-secondary)',
            }}
            onMouseEnter={(e) => {
              if (isChanged && value.trim()) {
                e.currentTarget.style.backgroundColor = 'var(--c-accent-hover)';
              }
            }}
            onMouseLeave={(e) => {
              if (isChanged) {
                e.currentTarget.style.backgroundColor = 'var(--c-accent)';
              }
            }}
          >
            Save
          </button>
        </div>
      </div>

      {/* Keyboard hint */}
      <div
        className="mt-1 text-[10px]"
        style={{ color: 'var(--c-text-tertiary)' }}
      >
        Enter to save · Shift+Enter for new line · Escape to cancel
      </div>
    </div>
  );
});
