// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { useTemplateStore, type Template } from './templateStore';
import { sanitizeTextInput, scanTemplateContent } from '@rigrun/shared/sanitize';
import { useAuth } from '@/hooks/useAuth';
import { isAppleKeyboard } from '@/lib/modifier-key';

/**
 * P3-1895. Template tags were one of the two free-text fields reaching the
 * server with no bound at all -- no per-tag length, no count cap, no bound on
 * the field. Title caps at 128 and description at 256 three lines away, so the
 * absence here was an inconsistency nobody chose rather than a decision.
 */
const TAG_MAX_LENGTH = 32;
const TAG_MAX_COUNT = 16;
const TAGS_FIELD_MAX = 256;

// ---------------------------------------------------------------------------
// TemplateEditor
//
// Create/edit template form dialog. Contains fields for title, description,
// system_prompt textarea, and a tags input (comma-separated). Save creates
// or updates the template via the template store; Cancel dismisses.
// ---------------------------------------------------------------------------

interface TemplateEditorProps {
  isOpen: boolean;
  /** When set, edit this template. Otherwise create a new one. */
  editTemplate?: Template | null;
  /** Pre-fill system prompt (e.g., when using "Use as Template" from a conversation). */
  defaultSystemPrompt?: string;
  onClose: () => void;
}

export const TemplateEditor = React.memo(function TemplateEditor({
  isOpen,
  editTemplate = null,
  defaultSystemPrompt = '',
  onClose,
}: TemplateEditorProps) {
  const createTemplate = useTemplateStore((s) => s.createTemplate);
  const updateTemplate = useTemplateStore((s) => s.updateTemplate);

  // SIDE-C04 FIX: Get current user session for role-based template restrictions
  const { session } = useAuth();

  const dialogRef = useRef<HTMLDivElement>(null);
  const modalLayer = useFocusTrap(dialogRef, isOpen);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Initialize form values
  useEffect(() => {
    if (!isOpen) return;

    if (editTemplate) {
      setTitle(editTemplate.title);
      setDescription(editTemplate.description);
      setSystemPrompt(editTemplate.system_prompt);
      setTagsInput(editTemplate.tags.join(', '));
    } else {
      setTitle('');
      setDescription('');
      setSystemPrompt(defaultSystemPrompt);
      setTagsInput('');
    }
    setError(null);
    setIsSaving(false);
  }, [isOpen, editTemplate, defaultSystemPrompt]);

  const parseTags = useCallback((): string[] => {
    // P3-1895. This split on commas with no per-tag length, no count cap
    // and no bound on the field -- the only other unbounded input in the
    // product besides conversation search. The `maxLength` on the field
    // bounds what a human can type; these two bound what arrives by paste
    // or by a value restored from an edited template, which the attribute
    // does not reach.
    return tagsInput
      .split(',')
      .map((t) => t.trim().slice(0, TAG_MAX_LENGTH))
      .filter((t) => t.length > 0)
      .slice(0, TAG_MAX_COUNT);
  }, [tagsInput]);

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();

      // CHAT-H02 FIX: Sanitize all template fields before storing
      const trimmedTitle = sanitizeTextInput(title.trim());
      if (!trimmedTitle) {
        setError('Title is required');
        return;
      }

      const trimmedPrompt = sanitizeTextInput(systemPrompt.trim());
      if (!trimmedPrompt) {
        setError('System prompt is required');
        return;
      }

      const sanitizedDescription = sanitizeTextInput(description.trim());
      const sanitizedTags = parseTags().map(sanitizeTextInput);

      // SIDE-C04 FIX: Scan template content for classification markers,
      // CUI keywords, and prompt injection attempts before saving.
      const scanResult = scanTemplateContent(trimmedPrompt);
      if (!scanResult.allowed) {
        setError(scanResult.reason ?? 'Template content rejected by security scan');
        return;
      }

      // Also scan title and description
      const titleScan = scanTemplateContent(trimmedTitle);
      if (!titleScan.allowed) {
        setError(`Title rejected: ${titleScan.reason}`);
        return;
      }

      const descScan = scanTemplateContent(sanitizedDescription);
      if (!descScan.allowed) {
        setError(`Description rejected: ${descScan.reason}`);
        return;
      }

      // SIDE-C04 FIX: Require elevated role (admin or operator) for templates
      // that reference restricted security-framework terms or sensitive system configurations.
      const IL5_TERMS_RE = /\b(IL5|impact\s+level\s+5|NIST\s+800-171|DFARS|CMMC|FedRAMP\s+High)\b/i;
      const hasIL5Content = IL5_TERMS_RE.test(trimmedPrompt) ||
        IL5_TERMS_RE.test(trimmedTitle) ||
        IL5_TERMS_RE.test(sanitizedDescription);

      if (hasIL5Content) {
        const userRole = session?.role?.toLowerCase() ?? '';
        const elevatedRoles = ['admin', 'administrator', 'operator', 'security_officer'];
        if (!elevatedRoles.includes(userRole)) {
          setError('Templates referencing restricted security-framework content require an elevated role (admin or operator)');
          return;
        }
      }

      setIsSaving(true);
      setError(null);

      try {
        if (editTemplate) {
          await updateTemplate(editTemplate.id, {
            title: trimmedTitle,
            description: sanitizedDescription,
            system_prompt: trimmedPrompt,
            tags: sanitizedTags,
          });
        } else {
          await createTemplate({
            title: trimmedTitle,
            description: sanitizedDescription,
            system_prompt: trimmedPrompt,
            tags: sanitizedTags,
          });
        }
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to save template');
      } finally {
        setIsSaving(false);
      }
    },
    [title, description, systemPrompt, parseTags, editTemplate, createTemplate, updateTemplate, onClose],
  );

  // P3-148: Escape used to be a React `onKeyDown` on the overlay div, so it
  // only worked while focus was still inside that subtree. Click anything the
  // dialog itself does not focus -- the preview pane, a heading, the backdrop --
  // and focus moves to `body`, the event never reaches the div, and Escape
  // silently stops closing the dialog. Dismissal is bound at the document now
  // and gated to the topmost modal layer, so it works from anywhere without
  // stealing the key from a dialog stacked above this one.
  useModalEscape(isOpen, onClose, modalLayer);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // Cmd/Ctrl+Enter to save
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handleSubmit(e as unknown as React.FormEvent);
      }
    },
    [handleSubmit],
  );

  if (!isOpen) return null;

  const isEditing = editTemplate !== null;

  const dialog = (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center"
      onKeyDown={handleKeyDown}
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0"
        style={{ backgroundColor: 'rgba(0, 0, 0, 0.6)' }}
        onClick={onClose}
      />

      {/* Dialog */}
      <div
        ref={dialogRef}
        className="relative z-10 flex w-full max-w-lg flex-col rounded-xl shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
          maxHeight: '85vh',
        }}
        role="dialog"
        aria-label={isEditing ? 'Edit template' : 'Create template'}
        aria-modal="true"
        data-testid="template-editor"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-6 pb-4">
          <h2
            className="text-base font-semibold"
            style={{ color: 'var(--c-text-primary)' }}
          >
            {isEditing ? 'Edit Template' : 'Create Template'}
          </h2>
          <button
            type="button"
            className="rounded p-1 transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={onClose}
            onMouseEnter={(e) => {
              e.currentTarget.style.color = 'var(--c-text-primary)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color = 'var(--c-text-secondary)';
            }}
            aria-label="Close"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="flex flex-1 flex-col overflow-y-auto px-6 pb-6">
          {/* Title */}
          <div className="mb-4">
            <label
              className="mb-1 block text-xs font-medium"
              style={{ color: 'var(--c-text-secondary)' }}
              htmlFor="template-title"
            >
              Title
            </label>
            <input
              id="template-title"
              type="text"
              className="w-full rounded-lg px-3 py-2 text-sm outline-none focus:ring-2"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
                border: '1px solid var(--c-border)',
              }}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g., Code Review Assistant"
              maxLength={128}
              autoFocus
              data-testid="template-title-input"
            />
          </div>

          {/* Description */}
          <div className="mb-4">
            <label
              className="mb-1 block text-xs font-medium"
              style={{ color: 'var(--c-text-secondary)' }}
              htmlFor="template-description"
            >
              Description
            </label>
            <input
              id="template-description"
              type="text"
              className="w-full rounded-lg px-3 py-2 text-sm outline-none focus:ring-2"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
                border: '1px solid var(--c-border)',
              }}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Brief description of this template's purpose"
              maxLength={256}
              data-testid="template-description-input"
            />
          </div>

          {/* System Prompt */}
          <div className="mb-4 flex-1">
            <label
              className="mb-1 block text-xs font-medium"
              style={{ color: 'var(--c-text-secondary)' }}
              htmlFor="template-system-prompt"
            >
              System Prompt
            </label>
            <textarea
              id="template-system-prompt"
              className="h-40 w-full resize-y rounded-lg px-3 py-2 text-sm outline-none focus:ring-2"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
                border: '1px solid var(--c-border)',
                fontFamily: "'JetBrains Mono', monospace",
                // FINISH.md P3-61, same reason as customize-page's body field:
                // the global ligature rule selects `code, pre, kbd, samp`, and
                // a <textarea> is none of them. This is where a system prompt
                // is authored, so a substituted `!=` is shown back to the
                // person who typed it.
                fontVariantLigatures: 'none',
                fontFeatureSettings: "'calt' 0, 'liga' 0, 'clig' 0",
                minHeight: '120px',
              }}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="You are a helpful assistant that..."
              data-testid="template-system-prompt-input"
            />
          </div>

          {/* Tags */}
          <div className="mb-6">
            <label
              className="mb-1 block text-xs font-medium"
              style={{ color: 'var(--c-text-secondary)' }}
              htmlFor="template-tags"
            >
              Tags (comma-separated)
            </label>
            <input
              id="template-tags"
              type="text"
              className="w-full rounded-lg px-3 py-2 text-sm outline-none focus:ring-2"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
                border: '1px solid var(--c-border)',
              }}
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              maxLength={TAGS_FIELD_MAX}
              placeholder="coding, review, debugging"
              data-testid="template-tags-input"
            />
            {/* Tag preview */}
            {parseTags().length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {parseTags().map((tag) => (
                  <span
                    key={tag}
                    data-testid="template-tag-chip"
                    className="rounded-full px-2 py-0.5 text-xs"
                    style={{
                      backgroundColor: 'var(--c-bg-hover)',
                      color: 'var(--c-text-secondary)',
                      fontSize: '0.625rem',
                    }}
                  >
                    {tag}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Error */}
          {error && (
            <p className="mb-4 text-xs" style={{ color: 'var(--c-danger)' }} role="alert">
              {error}
            </p>
          )}

          {/* Actions */}
          <div className="flex items-center justify-between">
            <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {isAppleKeyboard() ? '\u2318' : 'Ctrl'}+Enter to save
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                className="rounded-lg px-4 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg"
                style={{
                  color: 'var(--c-text-secondary)',
                  border: '1px solid var(--c-border)',
                }}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
                style={{
                  backgroundColor: 'var(--c-accent)',
                  color: 'var(--c-bg-primary)',
                  opacity: isSaving ? 0.6 : 1,
                }}
                disabled={isSaving}
                onMouseEnter={(e) => {
                  if (!isSaving) e.currentTarget.style.backgroundColor = 'var(--c-accent-hover)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'var(--c-accent)';
                }}
                data-testid="template-save-button"
              >
                {isSaving ? 'Saving...' : isEditing ? 'Update' : 'Create'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
});
