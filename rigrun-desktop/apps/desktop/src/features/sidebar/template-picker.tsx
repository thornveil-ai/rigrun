// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { useTemplateStore, type Template } from './templateStore';
import { TemplateEditor } from './template-editor';
import { useConversationStore } from '@/stores/conversationStore';
import { useProjectStore } from '@/stores/projectStore';
import { useToastStore } from '@/stores/toastStore';
import { useTranslation } from '@/lib/use-translation';
import { classificationForNewConversation } from '@/lib/default-classification';

// ---------------------------------------------------------------------------
// TemplatePicker
//
// Grid of template cards shown in a dialog. Provides a search/filter bar
// at the top. Each card displays the template title, description, and a
// truncated system prompt preview. Clicking a card creates a new
// conversation using that template's system prompt.
// ---------------------------------------------------------------------------

interface TemplatePickerProps {
  isOpen: boolean;
  onClose: () => void;
}

export const TemplatePicker = React.memo(function TemplatePicker({
  isOpen,
  onClose,
}: TemplatePickerProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const { t } = useTranslation('sidebar');

  // Editor state.
  //
  // Templates could be listed but never written: the only creation path was the
  // conversation context menu's "Use as template", which saves a hardcoded
  // placeholder prompt ("You are a helpful assistant..."), and nothing in the
  // app called templateStore.updateTemplate at all. So a user could accumulate
  // templates and never fix one. The editor that does this was already built
  // and had no caller.
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<Template | null>(null);

  // Only one focus trap at a time. Both dialogs cycling Tab against each other
  // leaves the keyboard stuck between them.
  const modalLayer = useFocusTrap(dialogRef, isOpen && !editorOpen);

  const templates = useTemplateStore((s) => s.templates);
  const searchQuery = useTemplateStore((s) => s.searchQuery);
  const setSearchQuery = useTemplateStore((s) => s.setSearchQuery);
  const filteredTemplates = useTemplateStore((s) => s.filteredTemplates);
  const fetchTemplates = useTemplateStore((s) => s.fetchTemplates);
  const deleteTemplate = useTemplateStore((s) => s.deleteTemplate);
  const createConversation = useConversationStore((s) => s.createConversation);

  const [isCreating, setIsCreating] = useState<string | null>(null);
  // P3-147: templateStore.deleteTemplate had ZERO callers, so a template could
  // be created (including by "Use as Template", which created them without
  // saying so) and never removed. Two clicks rather than a confirm dialog: the
  // picker already stacks a focus trap for the editor, and a third layer for a
  // yes/no is worse than an armed button that disarms on blur or Escape.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState<string | null>(null);

  const handleDeleteTemplate = useCallback(
    async (template: Template) => {
      if (confirmDeleteId !== template.id) {
        setConfirmDeleteId(template.id);
        return;
      }
      setConfirmDeleteId(null);
      setIsDeleting(template.id);
      try {
        await deleteTemplate(template.id);
        useToastStore.getState().addToast('success', t('templates.deleted', { title: template.title }));
      } catch {
        useToastStore.getState().addToast('error', t('templates.deleteFailed', { title: template.title }));
      } finally {
        setIsDeleting(null);
      }
    },
    [confirmDeleteId, deleteTemplate, t],
  );

  const openNewTemplate = useCallback(() => {
    setEditing(null);
    setEditorOpen(true);
  }, []);

  const openEditTemplate = useCallback((template: Template) => {
    setEditing(template);
    setEditorOpen(true);
  }, []);

  const closeEditor = useCallback(() => {
    setEditorOpen(false);
    setEditing(null);
    // The store updates itself on save; re-fetch so a template edited here and
    // elsewhere in the same session cannot show stale text.
    fetchTemplates().catch(() => {});
  }, [fetchTemplates]);

  // Fetch templates on open
  useEffect(() => {
    if (isOpen) {
      setSearchQuery('');
      setConfirmDeleteId(null);
      fetchTemplates().catch(() => {});
    }
  }, [isOpen, fetchTemplates, setSearchQuery]);

  const filtered = useMemo(() => filteredTemplates(), [filteredTemplates, searchQuery, templates]);

  const handleUseTemplate = useCallback(
    async (template: Template) => {
      setIsCreating(template.id);
      try {
        const projectId = useProjectStore.getState().activeProjectId;
        await createConversation({
          title: `${template.title} - ${new Date().toLocaleDateString()}`,
          // P3-147: the template's model, then 'auto'. This was hardcoded to
          // 'auto', so a template made from a conversation pinned to a
          // particular model silently started on a different one.
          model: template.model || 'auto',
          system_prompt: template.system_prompt,
          ...(projectId ? { project_id: projectId } : {}),
          // P3-147: THE CLASSIFICATION. With Settings -> Privacy -> Default
          // classification set to CUI, New Conversation produced `cui` and this
          // path produced `unclassified` -- and an unclassified conversation is
          // then shareable and exportable with no passphrase, because the
          // export gate keys on the marking. The template's own marking wins
          // over the account default: a marking that travelled with the content
          // is a stronger statement than a preference.
          ...classificationForNewConversation(template.classification),
        });
        onClose();
      } catch {
        // Error handled in conversation store
      } finally {
        setIsCreating(null);
      }
    },
    [createConversation, onClose],
  );

  // P3-148: Escape used to be a React `onKeyDown` on the overlay div, so it
  // only worked while focus was still inside that subtree. Click anything the
  // dialog itself does not focus -- the preview pane, a heading, the backdrop --
  // and focus moves to `body`, the event never reaches the div, and Escape
  // silently stops closing the dialog. Dismissal is bound at the document now
  // and gated to the topmost modal layer, so it works from anywhere without
  // stealing the key from a dialog stacked above this one.
  useModalEscape(isOpen, onClose, modalLayer);

  if (!isOpen) return null;

  const dialog = (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center"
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
        className="relative z-10 flex w-full max-w-2xl flex-col rounded-xl shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
          maxHeight: '80vh',
        }}
        role="dialog"
        aria-label="Choose a template"
        aria-modal="true"
        data-testid="template-picker"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-6 pb-4">
          <div>
            <h2
              className="text-base font-semibold"
              style={{ color: 'var(--c-text-primary)' }}
            >
              Start from Template
            </h2>
            <p
              className="mt-1 text-xs"
              style={{ color: 'var(--c-text-secondary)' }}
            >
              Choose a template to start a new conversation
            </p>
          </div>
          <div className="flex items-center gap-2">
          <button
            type="button"
            className="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{
              backgroundColor: 'var(--c-accent)',
              color: 'var(--c-bg-primary)',
            }}
            onClick={openNewTemplate}
            data-testid="template-new-button"
          >
            New template
          </button>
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
        </div>

        {/* Search */}
        <div className="px-6 pb-4">
          <div className="relative">
            <svg
              className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
              style={{ color: 'var(--c-text-secondary)' }}
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
            <input
              type="text"
              className="w-full rounded-lg py-2 pl-9 pr-3 text-sm outline-none focus:ring-2"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
                border: '1px solid var(--c-border)',
              }}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search templates..."
              aria-label="Search templates"
              autoFocus
              data-testid="template-search-input"
            />
          </div>
        </div>

        {/* Template grid */}
        <div className="flex-1 overflow-y-auto px-6 pb-6">
          {filtered.length === 0 ? (
            <div className="flex items-center justify-center py-12">
              <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                {searchQuery ? 'No templates match your search' : 'No templates available'}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3" data-testid="template-grid">
              {filtered.map((template) => (
                // The card itself is a button, so Edit cannot be nested inside
                // it — it sits over the corner instead.
                <div key={template.id} className="relative">
                <button
                  type="button"
                  className="flex h-full w-full flex-col items-start rounded-lg p-4 pr-24 text-left transition-colors focus-visible:outline-none focus-visible:ring-2"
                  style={{
                    backgroundColor: 'var(--c-bg-primary)',
                    border: '1px solid var(--c-border)',
                    opacity: isCreating === template.id || isDeleting === template.id ? 0.6 : 1,
                  }}
                  disabled={isCreating !== null || isDeleting !== null}
                  onClick={() => handleUseTemplate(template)}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.borderColor = 'var(--c-accent)';
                    e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.borderColor = 'var(--c-border)';
                    e.currentTarget.style.backgroundColor = 'var(--c-bg-primary)';
                  }}
                  data-testid={`template-card-${template.id}`}
                >
                  {/* Title */}
                  <h3
                    className="text-sm font-medium"
                    style={{ color: 'var(--c-text-primary)' }}
                  >
                    {template.title}
                  </h3>

                  {/* Description */}
                  <p
                    className="mt-1 text-xs line-clamp-2"
                    style={{ color: 'var(--c-text-secondary)' }}
                  >
                    {template.description}
                  </p>

                  {/* System prompt preview */}
                  <div
                    className="mt-2 w-full rounded px-2 py-1"
                    style={{ backgroundColor: 'var(--c-bg-surface)' }}
                  >
                    <p
                      className="line-clamp-2 font-mono text-xs"
                      style={{ color: 'var(--c-text-secondary)', fontSize: '0.625rem' }}
                    >
                      {template.system_prompt}
                    </p>
                  </div>

                  {/* P3-147: what this template will actually DO — the model
                      the conversation starts on and the marking it is created
                      at. Both were invisible, which is how "Start from
                      Template" produced an unclassified conversation under a
                      CUI default without anyone noticing. */}
                  {(template.model || template.classification) && (
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      {template.classification && (
                        <span
                          className="rounded px-1.5 py-0.5 font-semibold uppercase"
                          style={{
                            backgroundColor: 'rgba(224,162,60,0.15)',
                            color: '#E0A23C',
                            fontSize: '0.625rem',
                          }}
                        >
                          {template.classification}
                        </span>
                      )}
                      {template.model && (
                        <span
                          className="rounded px-1.5 py-0.5 font-mono"
                          style={{
                            backgroundColor: 'var(--c-bg-hover)',
                            color: 'var(--c-text-secondary)',
                            fontSize: '0.625rem',
                          }}
                        >
                          {template.model}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Tags */}
                  {(template.tags ?? []).length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {(template.tags ?? []).map((tag) => (
                        <span
                          key={tag}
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
                </button>

                <button
                  type="button"
                  className="absolute right-2 top-2 rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
                  style={{
                    backgroundColor: 'var(--c-bg-surface)',
                    color: 'var(--c-text-secondary)',
                    border: '1px solid var(--c-border)',
                  }}
                  onClick={() => openEditTemplate(template)}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.color = 'var(--c-text-primary)';
                    e.currentTarget.style.borderColor = 'var(--c-accent)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.color = 'var(--c-text-secondary)';
                    e.currentTarget.style.borderColor = 'var(--c-border)';
                  }}
                  aria-label={`Edit template ${template.title}`}
                  data-testid={`template-edit-${template.id}`}
                >
                  Edit
                </button>

                {/* P3-147: deleteTemplate finally has a caller. */}
                <button
                  type="button"
                  className="absolute right-14 top-2 rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
                  style={confirmDeleteId === template.id
                    ? { backgroundColor: 'rgba(217,83,79,0.15)', color: '#D9534F', border: '1px solid #D9534F' }
                    : { backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-secondary)', border: '1px solid var(--c-border)' }}
                  onClick={() => { void handleDeleteTemplate(template); }}
                  onBlur={() => setConfirmDeleteId((id) => (id === template.id ? null : id))}
                  disabled={isDeleting === template.id}
                  aria-label={confirmDeleteId === template.id
                    ? t('templates.deleteConfirmAria', { title: template.title })
                    : t('templates.deleteAria', { title: template.title })}
                  data-testid={`template-delete-${template.id}`}
                >
                  {confirmDeleteId === template.id ? t('templates.deleteConfirm') : t('templates.delete')}
                </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <TemplateEditor
        isOpen={editorOpen}
        editTemplate={editing}
        onClose={closeEditor}
      />
    </div>
  );

  return createPortal(dialog, document.body);
});
