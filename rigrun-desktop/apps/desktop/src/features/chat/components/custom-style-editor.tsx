// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { useTranslation } from '@/lib/use-translation';
import { useCustomStylesStore } from '../stores/customStylesStore';

// ---------------------------------------------------------------------------
// CustomStyleEditor
//
// Modal dialog for creating/editing custom response styles.
// Flow: name, description, and instruction fragment.
// ---------------------------------------------------------------------------

export const CustomStyleEditor = React.memo(function CustomStyleEditor() {
  const { t } = useTranslation('chat');
  const showEditor = useCustomStylesStore((s) => s.showEditor);
  const editingId = useCustomStylesStore((s) => s.editingId);
  const styles = useCustomStylesStore((s) => s.styles);
  const addStyle = useCustomStylesStore((s) => s.addStyle);
  const updateStyle = useCustomStylesStore((s) => s.updateStyle);
  const removeStyle = useCustomStylesStore((s) => s.removeStyle);
  const setShowEditor = useCustomStylesStore((s) => s.setShowEditor);

  const existing = editingId ? styles.find((s) => s.id === editingId) : null;

  const [label, setLabel] = useState('');
  const [description, setDescription] = useState('');
  const [fragment, setFragment] = useState('');
  const panelRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const handleClose = useCallback(() => {
    setShowEditor(false);
  }, [setShowEditor]);

  const layer = useFocusTrap(panelRef, showEditor);
  useModalEscape(showEditor, handleClose, layer);

  // Populate form when editing
  useEffect(() => {
    if (existing) {
      setLabel(existing.label);
      setDescription(existing.description);
      setFragment(existing.fragment);
    } else {
      setLabel('');
      setDescription('');
      setFragment('');
    }
  }, [existing, showEditor]);

  // Focus name field on open
  useEffect(() => {
    if (showEditor) {
      requestAnimationFrame(() => nameRef.current?.focus());
    }
  }, [showEditor]);

  const handleSave = useCallback(() => {
    const trimmedLabel = label.trim();
    const trimmedFragment = fragment.trim();
    if (!trimmedLabel || !trimmedFragment) return;

    if (editingId) {
      updateStyle(editingId, {
        label: trimmedLabel,
        description: description.trim(),
        fragment: trimmedFragment,
      });
    } else {
      addStyle({
        label: trimmedLabel,
        description: description.trim(),
        fragment: trimmedFragment,
      });
    }

    // FINISH.md P3-32 says this handler "never closes on save, so the user
    // clicks again and creates a duplicate". VERIFIED NOT TRUE at HEAD: both
    // store actions it calls already close the dialog themselves --
    // customStylesStore.addStyle and updateStyle each set
    // `showEditor: false, editingId: null` in the same `set`. Adding a
    // `setShowEditor(false)` here would be a no-op that looks like a fix.
    // Reported as a row inaccuracy rather than patched.
  }, [label, description, fragment, editingId, addStyle, updateStyle]);

  const handleDelete = useCallback(() => {
    if (editingId) {
      removeStyle(editingId);
      setShowEditor(false);
    }
  }, [editingId, removeStyle, setShowEditor]);

  const canSave = label.trim().length > 0 && fragment.trim().length > 0;

  if (!showEditor) return null;

  const dialog = (
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center"
      onClick={handleClose}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/60" />

      {/* Dialog */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="custom-style-editor-title"
        className="relative w-full max-w-md rounded-xl border p-6 shadow-2xl"
        style={{ backgroundColor: 'var(--c-bg-surface)', borderColor: 'var(--c-bg-hover)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <h2
          id="custom-style-editor-title"
          className="text-lg font-semibold"
          style={{ color: 'var(--c-text-primary)' }}
        >
          {editingId ? 'Edit style' : 'Create custom style'}
        </h2>
        <p className="mt-1 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          Define how the model should respond when this style is active.
        </p>

        {/* Existing custom styles list (when creating new) */}
        {!editingId && (
          <div className="mt-4">
            <p className="text-xs font-medium mb-2" style={{ color: 'var(--c-text-secondary)' }}>
              Your custom styles
            </p>
            {styles.length === 0 ? (
              <p className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
                {t('styles.noneYet')}
              </p>
            ) : (
              <div className="space-y-1">
                {styles.map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center justify-between rounded-lg px-3 py-2"
                    style={{ backgroundColor: 'var(--c-bg-primary)' }}
                  >
                    <span className="text-sm" style={{ color: 'var(--c-text-primary)' }}>
                      {s.label}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        className="rounded p-1 text-xs transition-colors"
                        style={{ color: 'var(--c-text-secondary)' }}
                        onClick={() => setShowEditor(true, s.id)}
                        onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--c-text-primary)'; }}
                        onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--c-text-secondary)'; }}
                        aria-label={`Edit ${s.label}`}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="rounded p-1 text-xs transition-colors"
                        style={{ color: 'var(--c-danger-hover)' }}
                        onClick={() => removeStyle(s.id)}
                        onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--c-danger)'; }}
                        onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--c-danger-hover)'; }}
                        aria-label={`Delete ${s.label}`}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div
              className="my-4"
              style={{ height: '0.5px', backgroundColor: 'var(--c-bg-hover)' }}
            />
          </div>
        )}

        {/* Form */}
        <div className="mt-4 space-y-3">
          <div>
            <label
              className="block text-xs font-medium mb-1"
              style={{ color: 'var(--c-text-secondary)' }}
              htmlFor="style-name"
            >
              Name
            </label>
            <input
              ref={nameRef}
              id="style-name"
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. Technical Writing"
              className="w-full rounded-lg border px-3 py-2 text-sm outline-none transition-colors"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                borderColor: 'var(--c-bg-hover)',
                color: 'var(--c-text-primary)',
                caretColor: 'var(--c-accent)',
              }}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-bg-hover)'; }}
            />
          </div>

          <div>
            <label
              className="block text-xs font-medium mb-1"
              style={{ color: 'var(--c-text-secondary)' }}
              htmlFor="style-description"
            >
              Description (optional)
            </label>
            <input
              id="style-description"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="e.g. Clear, precise technical documentation"
              className="w-full rounded-lg border px-3 py-2 text-sm outline-none transition-colors"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                borderColor: 'var(--c-bg-hover)',
                color: 'var(--c-text-primary)',
                caretColor: 'var(--c-accent)',
              }}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-bg-hover)'; }}
            />
          </div>

          <div>
            <label
              className="block text-xs font-medium mb-1"
              style={{ color: 'var(--c-text-secondary)' }}
              htmlFor="style-instructions"
            >
              Instructions
            </label>
            <textarea
              id="style-instructions"
              value={fragment}
              onChange={(e) => setFragment(e.target.value)}
              placeholder="e.g. Use precise technical language. Include code examples where relevant. Structure responses with clear headings."
              rows={4}
              className="w-full resize-none rounded-lg border px-3 py-2 text-sm leading-relaxed outline-none transition-colors"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                borderColor: 'var(--c-bg-hover)',
                color: 'var(--c-text-primary)',
                caretColor: 'var(--c-accent)',
              }}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-bg-hover)'; }}
            />
            <p className="mt-1 text-[11px]" style={{ color: 'var(--c-text-tertiary)' }}>
              These instructions are prepended to every message when this style is active.
            </p>
          </div>
        </div>

        {/* Actions */}
        <div className="mt-5 flex items-center justify-between">
          <div>
            {editingId && (
              <button
                type="button"
                className="rounded-lg px-3 py-1.5 text-sm font-medium transition-colors"
                style={{ color: 'var(--c-danger-hover)' }}
                onClick={handleDelete}
                onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'rgba(184, 115, 107, 0.1)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
              >
                Delete style
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="rounded-lg px-4 py-1.5 text-sm font-medium transition-colors rr-hover-bg"
              style={{ color: 'var(--c-text-secondary)' }}
              onClick={handleClose}
            >
              Cancel
            </button>
            <button
              type="button"
              className="rounded-lg px-4 py-1.5 text-sm font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              style={{
                backgroundColor: canSave ? 'var(--c-accent)' : 'var(--c-bg-hover)',
                color: canSave ? 'var(--c-bg-primary)' : 'var(--c-text-secondary)',
              }}
              onClick={handleSave}
              disabled={!canSave}
            >
              {editingId ? 'Save changes' : 'Create style'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(dialog, document.body);
});
