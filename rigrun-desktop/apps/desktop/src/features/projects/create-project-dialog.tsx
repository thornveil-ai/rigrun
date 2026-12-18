// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { useProjectStore } from '@/stores/projectStore';
import { HAS_DOD_POSTURE } from '@/lib/dod-posture';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import type { Project, ProjectSettings } from '@/stores/projectStore';

// ---------------------------------------------------------------------------
// CreateProjectDialog
//
// Modal dialog for creating or editing a project. Contains fields for name,
// description, icon picker, color picker, classification floor, custom
// instructions, system prompt prefix, default model, and toggle switches
// for thinking/tools.
// ---------------------------------------------------------------------------

const ICON_OPTIONS = [
  { id: 'folder', label: 'Folder' },
  { id: 'code', label: 'Code' },
  { id: 'book', label: 'Book' },
  { id: 'shield', label: 'Shield' },
  { id: 'globe', label: 'Globe' },
  { id: 'beaker', label: 'Beaker' },
  { id: 'lightning', label: 'Lightning' },
  { id: 'star', label: 'Star' },
];

const COLOR_OPTIONS = [
  '#6366f1', // indigo
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#ef4444', // red
  '#f97316', // orange
  '#eab308', // yellow
  '#22c55e', // green
  '#14b8a6', // teal
  '#3b82f6', // blue
  '#6b7280', // gray
];

/**
 * FINISH.md P3-126 -- PROJECTS COULD NOT BE CREATED AT ALL FROM THIS DIALOG.
 *
 * These three values used to be UPPERCASE. `storage.validClassificationFloors`
 * is a case-sensitive lowercase map, and there is no normalisation anywhere on
 * the path -- `Create` does a bare `validClassificationFloors[floor]` lookup.
 * So EVERY value this dialog could send was refused, and the row proved it by
 * executing the real code: `UNCLASSIFIED` rejected, `CUI` rejected, `FOUO`
 * rejected, `unclassified` accepted, `cui` accepted.
 *
 * The `value` is an IDENTIFIER the server owns; the `label` is ours. Only the
 * identifier moved. Editing an existing project also stops re-breaking on
 * touch: `editProject.classification_floor` arrives lowercase from the server
 * and now matches an option, where before it matched none and the selected
 * state silently reverted to the first card's uppercase value.
 *
 * WHY THIS SURVIVED, and it is the reason the test beside this file reads the
 * Go source rather than a copied list: each half was tested against its own
 * assumption and neither crossed the wire. The Go tests use lowercase; the
 * desktop tests used uppercase plus `CLASSIFIED`, which is valid on neither
 * side.
 */
export const CLASSIFICATION_OPTIONS = [
  { value: 'unclassified', label: 'Unclassified', description: 'No classification restrictions' },
  { value: 'cui', label: 'CUI', description: 'Controlled Unclassified Information - local routing only' },
  { value: 'fouo', label: 'FOUO', description: 'For Official Use Only - local routing only' },
];

const ICON_PATHS: Record<string, string> = {
  folder: 'M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z',
  code: 'M16 18l6-6-6-6M8 6l-6 6 6 6',
  book: 'M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253',
  shield: 'M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z',
  globe: 'M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9',
  beaker: 'M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z',
  lightning: 'M13 10V3L4 14h7v7l9-11h-7z',
  star: 'M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z',
};

interface CreateProjectDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** If provided, the dialog edits an existing project instead of creating. */
  editProject?: Project | null;
}

export const CreateProjectDialog = React.memo(function CreateProjectDialog({
  isOpen,
  onClose,
  editProject,
}: CreateProjectDialogProps) {
  // FINISH.md P3-126 / wave-68 close. This file is UNCONVERTED and carries a
  // recorded debt of 27 hardcoded sentences; the save-refusal sentence below
  // is the 28th and is new this wave, so it goes through t() rather than
  // being absorbed by a baseline regeneration. The rest of the file is a
  // funded conversion (P3-2844, owner), not this change.
  const { t } = useTranslation('chat');
  const [showExperimental] = useShowExperimentalFeatures();
  const dialogRef = useRef<HTMLDivElement>(null);
  const modalLayer = useFocusTrap(dialogRef, isOpen);

  // BUG FIX: Guard createPortal against SSR / unmounted state where document.body is null.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);

  const createProject = useProjectStore((s) => s.createProject);
  const updateProject = useProjectStore((s) => s.updateProject);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState('folder');
  const [color, setColor] = useState('#6366f1');
  const [classificationFloor, setClassificationFloor] = useState('unclassified');
  const [customInstructions, setCustomInstructions] = useState('');
  const [systemPromptPrefix, setSystemPromptPrefix] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const [thinkingEnabled, setThinkingEnabled] = useState(false);
  const [toolsEnabled, setToolsEnabled] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  /**
   * P3-126, second half. `catch` used to hold nothing but a `console.error`,
   * and this component had no error state at all: the button flickered
   * 'Saving...', returned to its idle label enabled, the dialog stayed open,
   * and nothing was created. Success and failure were byte-identical on
   * screen, so the user's only move was to click again, forever.
   */
  const [saveError, setSaveError] = useState<string | null>(null);

  // Populate fields when editing
  useEffect(() => {
    if (isOpen && editProject) {
      setName(editProject.name);
      setDescription(editProject.description);
      setIcon(editProject.icon);
      setColor(editProject.color);
      setClassificationFloor(editProject.classification_floor);
      setCustomInstructions(editProject.custom_instructions);
      setSystemPromptPrefix(editProject.system_prompt_prefix);
      setDefaultModel(editProject.settings.default_model ?? '');
      setThinkingEnabled(editProject.settings.thinking_enabled ?? false);
      setToolsEnabled(editProject.settings.tools_enabled ?? true);
    } else if (isOpen) {
      // Reset to defaults for new project
      setName('');
      setDescription('');
      setIcon('folder');
      setColor('#6366f1');
      setClassificationFloor('unclassified');
      setCustomInstructions('');
      setSystemPromptPrefix('');
      setDefaultModel('');
      setThinkingEnabled(false);
      setToolsEnabled(true);
    }
  }, [isOpen, editProject]);

  const handleSubmit = useCallback(async () => {
    if (!name.trim()) return;
    setSaveError(null);
    setIsSaving(true);

    // FINISH.md P3-130(3). BOTH BOOLEANS ARE ALWAYS SENT, AND THE ASYMMETRY
    // THEY REPLACE IS THE DEFECT.
    //
    // This used to omit a switch whenever it matched the default -- thinking
    // sent only when ON, tools sent only when OFF. The server's update handler
    // reads `if req.Settings.ThinkingEnabled != nil`, i.e. an omitted key means
    // LEAVE IT ALONE, not "set it to the default". So each switch moved in
    // exactly one direction and stuck: thinking could be turned on and never
    // off, tools turned off and never on. Reopening the dialog then showed the
    // stored value, so the control looked like it had simply ignored the click.
    //
    // `default_model` keeps its guard, and that is not an oversight: its server
    // field is a `*string` where empty and absent mean different things, and
    // sending "" would clear a model the user never touched.
    const settings: ProjectSettings = {
      thinking_enabled: thinkingEnabled,
      tools_enabled: toolsEnabled,
    };
    if (defaultModel.trim()) settings.default_model = defaultModel.trim();

    try {
      if (editProject) {
        await updateProject(editProject.id, {
          name: name.trim(),
          description: description.trim(),
          icon,
          color,
          classification_floor: classificationFloor,
          custom_instructions: customInstructions,
          system_prompt_prefix: systemPromptPrefix,
          settings,
        });
      } else {
        await createProject({
          name: name.trim(),
          description: description.trim(),
          icon,
          color,
          classification_floor: classificationFloor,
          custom_instructions: customInstructions,
          system_prompt_prefix: systemPromptPrefix,
          settings,
        });
      }
      onClose();
    } catch (err) {
      console.error('[CreateProjectDialog] Failed to save project:', err);
      // The server's own words, not a house sentence. A refusal that names the
      // rejected value is what turns "nothing happened" into something the
      // user or the next reader can act on.
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSaving(false);
    }
  }, [name, description, icon, color, classificationFloor, customInstructions, systemPromptPrefix, defaultModel, thinkingEnabled, toolsEnabled, editProject, createProject, updateProject, onClose]);

  // FINISH.md P3-180. A raw document listener that answered Escape whenever
  // this dialog was open, with no idea what was stacked above it. The layer
  // this dialog already registers -- `useFocusTrap`'s return value, never
  // consulted until now -- is what makes the key go to the topmost surface
  // instead of to whichever component bound it last.
  useModalEscape(isOpen, onClose, modalLayer);

  if (!isOpen || !mounted) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={editProject ? 'Edit project' : 'Create new project'}
    >
      {/* Backdrop */}
      <div className="absolute inset-0" style={{ backgroundColor: 'var(--c-overlay)' }} />

      {/* Dialog */}
      <div
        ref={dialogRef}
        className="relative z-10 w-full max-w-xl max-h-[85vh] flex flex-col rounded-xl shadow-large overflow-hidden"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-6 py-4"
          style={{ borderBottom: '1px solid var(--c-border)' }}
        >
          <h2 className="text-base font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            {editProject ? 'Edit Project' : 'New Project'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-md transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-secondary)' }}
            aria-label="Close"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {/* Body (scrollable) */}
        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-5">
          {/* Name */}
          <div>
            <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--c-text-secondary)' }}>
              Project Name <span style={{ color: 'var(--c-error)' }}>*</span>
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My Project"
              maxLength={100}
              className="w-full rounded-md px-3 py-2 text-sm outline-none transition-colors"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-border)'; }}
              autoFocus
            />
          </div>

          {/* Description */}
          <div>
            <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--c-text-secondary)' }}>
              Description
            </label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Brief description of the project..."
              maxLength={500}
              rows={2}
              className="w-full rounded-md px-3 py-2 text-sm outline-none resize-none transition-colors"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-border)'; }}
            />
          </div>

          {/* Icon + Color row */}
          <div className="flex gap-6">
            {/* Icon picker */}
            <div className="flex-1">
              <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--c-text-secondary)' }}>
                Icon
              </label>
              <div className="flex flex-wrap gap-1.5">
                {ICON_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className="flex h-8 w-8 items-center justify-center rounded-md transition-colors"
                    style={{
                      backgroundColor: icon === opt.id ? `${color}20` : 'var(--c-bg-primary)',
                      border: icon === opt.id ? `1px solid ${color}` : '1px solid var(--c-border)',
                    }}
                    onClick={() => setIcon(opt.id)}
                    title={opt.label}
                    aria-label={opt.label}
                    aria-pressed={icon === opt.id}
                  >
                    <svg
                      className="h-4 w-4"
                      fill="none"
                      stroke={icon === opt.id ? color : 'var(--c-text-secondary)'}
                      viewBox="0 0 24 24"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d={ICON_PATHS[opt.id] ?? ICON_PATHS.folder} />
                    </svg>
                  </button>
                ))}
              </div>
            </div>

            {/* Color picker */}
            <div>
              <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--c-text-secondary)' }}>
                Color
              </label>
              <div className="flex flex-wrap gap-1.5" style={{ maxWidth: 140 }}>
                {COLOR_OPTIONS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className="h-6 w-6 rounded-full transition-transform"
                    style={{
                      backgroundColor: c,
                      outline: color === c ? `2px solid ${c}` : 'none',
                      outlineOffset: 2,
                      transform: color === c ? 'scale(1.15)' : 'scale(1)',
                    }}
                    onClick={() => setColor(c)}
                    aria-label={`Color ${c}`}
                    aria-pressed={color === c}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* Classification floor. Gated: a public build creates every
              project at `unclassified`, which is the state field already
              defaults to, so nothing downstream changes. */}
          {HAS_DOD_POSTURE && showExperimental && (
          <div>
            <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--c-text-secondary)' }}>
              Classification Floor
            </label>
            <div className="flex gap-2">
              {CLASSIFICATION_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className="flex-1 rounded-md px-3 py-2 text-xs font-medium transition-colors"
                  style={{
                    backgroundColor: classificationFloor === opt.value ? 'var(--c-accent)' : 'var(--c-bg-primary)',
                    color: classificationFloor === opt.value ? 'white' : 'var(--c-text-secondary)',
                    border: classificationFloor === opt.value ? '1px solid var(--c-accent)' : '1px solid var(--c-border)',
                  }}
                  onClick={() => setClassificationFloor(opt.value)}
                  title={opt.description}
                  aria-pressed={classificationFloor === opt.value}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p className="mt-1 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              Minimum classification level for conversations in this project
            </p>
          </div>
          )}

          {/* Custom Instructions */}
          <div>
            <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--c-text-secondary)' }}>
              Custom Instructions
            </label>
            <textarea
              value={customInstructions}
              onChange={(e) => setCustomInstructions(e.target.value)}
              placeholder="Instructions added to every conversation in this project..."
              rows={4}
              className="w-full rounded-md px-3 py-2 text-xs font-mono outline-none resize-y transition-colors"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-border)'; }}
            />
            <p className="mt-1 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {customInstructions.length} characters
            </p>
          </div>

          {/* System Prompt Prefix */}
          <div>
            <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--c-text-secondary)' }}>
              System Prompt Prefix
            </label>
            <textarea
              value={systemPromptPrefix}
              onChange={(e) => setSystemPromptPrefix(e.target.value)}
              placeholder="Text prepended to the system prompt for all conversations..."
              rows={3}
              className="w-full rounded-md px-3 py-2 text-xs font-mono outline-none resize-y transition-colors"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-border)'; }}
            />
          </div>

          {/* Model + Toggles row */}
          <div className="flex items-start gap-6">
            {/* Default model */}
            <div className="flex-1">
              <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--c-text-secondary)' }}>
                Default Model
              </label>
              <input
                type="text"
                value={defaultModel}
                onChange={(e) => setDefaultModel(e.target.value)}
                placeholder="auto (inherit global)"
                className="w-full rounded-md px-3 py-2 text-sm outline-none transition-colors"
                style={{
                  backgroundColor: 'var(--c-bg-primary)',
                  border: '1px solid var(--c-border)',
                  color: 'var(--c-text-primary)',
                }}
                onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
                onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-border)'; }}
              />
            </div>

            {/* Toggles */}
            <div className="flex flex-col gap-3 pt-5">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={thinkingEnabled}
                  onChange={(e) => setThinkingEnabled(e.target.checked)}
                  className="h-4 w-4 rounded accent-[var(--c-accent)]"
                />
                <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>Extended thinking</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={toolsEnabled}
                  onChange={(e) => setToolsEnabled(e.target.checked)}
                  className="h-4 w-4 rounded accent-[var(--c-accent)]"
                />
                <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>Tools enabled</span>
              </label>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-end gap-3 px-6 py-4"
          style={{ borderTop: '1px solid var(--c-border)' }}
        >
          {saveError && (
            <span
              role="alert"
              className="mr-auto text-xs"
              style={{ color: 'var(--c-danger, #ef4444)' }}
            >
              {t('project.saveFailed')} {saveError}
            </span>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-4 py-2 text-xs font-medium transition-colors rr-hover-bg"
            style={{
              color: 'var(--c-text-secondary)',
              backgroundColor: 'transparent',
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!name.trim() || isSaving}
            className="rounded-md px-4 py-2 text-xs font-medium transition-colors"
            style={{
              backgroundColor: !name.trim() || isSaving ? 'var(--c-border)' : 'var(--c-accent)',
              color: !name.trim() || isSaving ? 'var(--c-text-tertiary)' : 'white',
              cursor: !name.trim() || isSaving ? 'not-allowed' : 'pointer',
            }}
          >
            {isSaving ? 'Saving...' : editProject ? 'Save Changes' : 'Create Project'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
});
