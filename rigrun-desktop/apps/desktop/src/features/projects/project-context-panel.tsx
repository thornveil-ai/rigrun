// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useProjectStore } from '@/stores/projectStore';
import { apiFetch, apiErrorServerMessage } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
import type { ProjectDocument } from '@/stores/projectStore';
import { ProjectDocumentUploader } from './project-document-uploader';
import { ProjectInstructionsEditor } from './project-instructions-editor';
import { useArmedTarget } from '@/lib/use-armed-action';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// ProjectContextPanel
//
// Shown in the content panel when managing project context. Lists all
// documents with name, type, and size. Provides an upload button, inline
// editor for text/markdown, and an "Assembled Context Preview" to see
// what gets injected into conversations.
// ---------------------------------------------------------------------------

interface ProjectContextPanelProps {
  projectId: string;
}

type Tab = 'documents' | 'instructions' | 'preview';

/**
 * The shape `GET /projects/{id}/context` returns.
 *
 * Only `assembled_context` is read. The response also carries the OPERANDS --
 * `custom_instructions`, `system_prompt_prefix`, `document_context` -- and
 * joining those here is precisely the third implementation P3-141 removed.
 */
/**
 * The assembled context the server returned, or '' when it said nothing.
 *
 * Only `assembled_context` is read. The response also carries the OPERANDS --
 * `custom_instructions`, `system_prompt_prefix`, `document_context` -- and
 * joining those here is precisely the third implementation P3-141 removed.
 */
function readAssembledContext(v: unknown): string {
  if (typeof v !== 'object' || v === null) return '';
  const text = (v as { assembled_context?: unknown }).assembled_context;
  return typeof text === 'string' ? text : '';
}

/**
 * `idle` before the tab has been opened; `error` is a real state and is shown
 * as one, because the alternative -- a client-side number -- is the defect.
 */
type PreviewState =
  | { status: 'idle'; text: '' }
  | { status: 'loading'; text: '' }
  | { status: 'ready'; text: string }
  | { status: 'error'; text: ''; reason?: string };

/** Format bytes to human-readable string. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Map content_type to display label. */
function contentTypeLabel(ct: string): string {
  switch (ct) {
    case 'markdown': return 'MD';
    case 'code': return 'Code';
    case 'text': return 'Text';
    default: return ct;
  }
}

export const ProjectContextPanel = React.memo(function ProjectContextPanel({
  projectId,
}: ProjectContextPanelProps) {
  // Only the string this row ADDED goes through t(). The rest of this panel
  // is recorded debt in i18n-baseline.json; the rule the gate enforces is
  // that the number does not grow.
  const { t } = useTranslation('common');
  const projects = useProjectStore((s) => s.projects);
  const documents = useProjectStore((s) => s.documents);
  const fetchDocuments = useProjectStore((s) => s.fetchDocuments);
  const deleteDocument = useProjectStore((s) => s.deleteDocument);
  const updateDocument = useProjectStore((s) => s.updateDocument);

  // FINISH.md P3-141 / P3-130(2). `getProjectContext` is NOT read here any
  // more. It is a second, independent assembly -- `### name` with code fences
  // where the server emits `--- Document: name (type) ---` with none -- and it
  // applies no size cap, while injection truncates at 64 KB. Measured on one
  // real project: the header said `938948 chars (~234737 tokens)` and the
  // server's own assembly of the same project was 66,864 bytes. A preview that
  // is 14x wrong, under a footer asserting it is what gets prepended, is worse
  // than no preview.
  //
  // It is still exported and still has callers (the chat path's local
  // fallback), so this is a change of READER, not a deletion.

  const project = projects.get(projectId);
  const projectDocs = documents.get(projectId) ?? [];

  const [showExperimental] = useShowExperimentalFeatures();
  const [activeTab, setActiveTab] = useState<Tab>(() => (showExperimental ? 'documents' : 'instructions'));
  const effectiveTab: Tab = !showExperimental && activeTab === 'documents' ? 'instructions' : activeTab;
  const [editingDocId, setEditingDocId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [isSavingDoc, setIsSavingDoc] = useState(false);

  // Fetch documents on mount
  useEffect(() => {
    fetchDocuments(projectId).catch((e) => console.error('[ProjectContextPanel] Failed to fetch documents:', e));
  }, [projectId, fetchDocuments]);

  // Two presses, asked at the row rather than in an OS modal. window.confirm
  // blocks the renderer, renders outside the product and cannot offer an Undo;
  // PARITY 5.6 sat blocked on that for the whole audit.
  const armedDoc = useArmedTarget((docId: string) => {
    deleteDocument(projectId, docId).catch((e) => console.error('[ProjectContextPanel] Failed to delete document:', e));
  });
  const handleDeleteDoc = useCallback(
    (docId: string) => { armedDoc.press(docId); },
    [armedDoc],
  );

  const handleEditDoc = useCallback(
    (doc: ProjectDocument) => {
      setEditingDocId(doc.id);
      setEditContent(doc.content);
    },
    [],
  );

  const handleSaveDoc = useCallback(
    async (docId: string) => {
      setIsSavingDoc(true);
      try {
        await updateDocument(projectId, docId, { content: editContent });
        setEditingDocId(null);
        setEditContent('');
      } catch (err) {
        console.error('[ProjectContextPanel] Failed to update document:', err);
      } finally {
        setIsSavingDoc(false);
      }
    },
    [projectId, editContent, updateDocument],
  );

  const handleCancelEdit = useCallback(() => {
    setEditingDocId(null);
    setEditContent('');
  }, []);

  // THE PREVIEW IS THE SERVER'S OWN ASSEMBLY -- FINISH.md P3-141.
  //
  // `GET /projects/{id}/context` returns `assembled_context`, produced by
  // storage.AssembleProjectContext, which is the same call the chat path makes
  // to build the system message. Truncation notices -- `[... content truncated
  // ...]` and `[N additional document(s) omitted due to size limits]` -- are
  // inside that string because the server put them there, so the tab shows the
  // omission rather than hiding it behind a larger number.
  //
  // A FAILURE IS NOT A ZERO. If the request fails there is no honest number to
  // show, and falling back to the client-side assembly would reinstate exactly
  // the figure this row is about. The tab says it could not ask.
  const [preview, setPreview] = useState<PreviewState>({ status: 'idle', text: '' });

  useEffect(() => {
    if (effectiveTab !== 'preview') return;
    let cancelled = false;
    setPreview({ status: 'loading', text: '' });
    // P0-294: taken as `unknown` and narrowed. `apiFetch<T>` is a cast, and a
    // cast here would render `undefined` as the assembled context -- an empty
    // preview under a footer that says this is what gets sent.
    apiFetch(`/projects/${projectId}/context`)
      .then((data) => {
        if (cancelled) return;
        setPreview({ status: 'ready', text: readAssembledContext(data) });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setPreview({
          status: 'error',
          text: '',
          reason:
            apiErrorServerMessage(err) ??
            (err instanceof Error ? err.message : String(err)),
        });
      });
    return () => {
      cancelled = true;
    };
    // `projectDocs.length` and the project's own instructions change what the
    // server would assemble, so the preview is re-asked when they do.
  }, [effectiveTab, projectId, projectDocs.length, project?.custom_instructions, project?.system_prompt_prefix]);

  if (!project) {
    return (
      <div className="flex items-center justify-center h-full">
        <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          Project not found
        </p>
      </div>
    );
  }

  const TABS: { id: Tab; label: string }[] = [
    ...(showExperimental ? [{ id: 'documents' as const, label: `Documents (${projectDocs.length})` }] : []),
    { id: 'instructions', label: 'Instructions' },
    { id: 'preview', label: 'Context Preview' },
  ];

  return (
    <div className="flex flex-col h-full">
      {/* Project header */}
      <div className="px-4 py-3" style={{ borderBottom: '1px solid var(--c-border)' }}>
        <div className="flex items-center gap-2">
          <div
            className="h-2 w-2 rounded-full"
            style={{ backgroundColor: project.color }}
          />
          <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {project.name}
          </span>
        </div>
      </div>

      {/* Tab bar */}
      <div
        className="flex gap-0 px-4"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className="relative flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium transition-colors"
            style={{
              color: effectiveTab === tab.id ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
            }}
            onClick={() => setActiveTab(tab.id)}
          >
            <span>{tab.label}</span>
            {tab.id === 'documents' && <FeatureTierTag featureId="project-documents" decorative />}
            {effectiveTab === tab.id && (
              <div
                className="absolute bottom-0 left-0 right-0 h-0.5"
                style={{ backgroundColor: 'var(--c-accent)' }}
              />
            )}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div className="flex-1 overflow-y-auto p-4">
        {effectiveTab === 'documents' && showExperimental && (
          <div className="space-y-4">
            <div className="flex justify-end">
              <FeatureTierTag featureId="project-documents" />
            </div>
            {/* Document uploader */}
            <ProjectDocumentUploader projectId={projectId} />

            {/* Document list */}
            {projectDocs.length === 0 ? (
              <div className="text-center py-6">
                <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                  No context documents yet. Upload files to provide context for conversations.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {projectDocs.map((doc) => (
                  <div
                    key={doc.id}
                    className="rounded-md overflow-hidden"
                    style={{
                      backgroundColor: 'var(--c-bg-primary)',
                      border: '1px solid var(--c-border)',
                    }}
                  >
                    {/* Document header */}
                    <div className="flex items-center justify-between px-3 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <svg
                          className="h-3.5 w-3.5 shrink-0"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                          strokeWidth={1.75}
                          style={{ color: 'var(--c-text-secondary)' }}
                          aria-hidden="true"
                        >
                          <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                        </svg>
                        <span
                          className="text-xs font-medium truncate"
                          style={{ color: 'var(--c-text-primary)' }}
                        >
                          {doc.name}
                        </span>
                        <span
                          className="rounded px-1 py-0.5 text-[10px] font-medium uppercase"
                          style={{
                            backgroundColor: 'var(--c-bg-hover)',
                            color: 'var(--c-text-tertiary)',
                          }}
                        >
                          {contentTypeLabel(doc.content_type)}
                        </span>
                        <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                          {formatSize(doc.size_bytes)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          className="flex h-6 w-6 items-center justify-center rounded transition-colors rr-hover-bg"
                          style={{ color: 'var(--c-text-secondary)' }}
                          onClick={() => handleEditDoc(doc)}
                          aria-label={`Edit ${doc.name}`}
                        >
                          <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75} aria-hidden="true">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          className="flex h-6 w-6 items-center justify-center rounded transition-colors"
                          // Armed state SHOWN, because an icon-only control that
                          // merely arms looks like a control that did nothing.
                          // The aria-label below does not change -- see P1-37 in
                          // e2e/helpers/crawl.ts.
                          style={{
                            color: armedDoc.armedId === doc.id
                              ? 'var(--c-error)'
                              : 'var(--c-text-secondary)',
                          }}
                          title={armedDoc.armedId === doc.id
                            ? t('armed.pressAgain')
                            : t('project.deleteDoc', { name: doc.name })}
                          data-armed={armedDoc.armedId === doc.id ? 'true' : 'false'}
                          onClick={() => handleDeleteDoc(doc.id)}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
                            e.currentTarget.style.color = 'var(--c-error)';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.backgroundColor = 'transparent';
                            e.currentTarget.style.color = 'var(--c-text-secondary)';
                          }}
                          aria-label={`Delete ${doc.name}`}
                        >
                          <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75} aria-hidden="true">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                          </svg>
                        </button>
                      </div>
                    </div>

                    {/* Inline editor when editing */}
                    {editingDocId === doc.id && (
                      <div className="px-3 pb-3 space-y-2">
                        <textarea
                          value={editContent}
                          onChange={(e) => setEditContent(e.target.value)}
                          rows={10}
                          className="w-full rounded-md px-3 py-2 text-xs font-mono outline-none resize-y transition-colors"
                          style={{
                            backgroundColor: 'var(--c-bg-surface)',
                            border: '1px solid var(--c-border)',
                            color: 'var(--c-text-primary)',
                          }}
                          onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
                          onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-border)'; }}
                        />
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            className="rounded-md px-3 py-1.5 text-xs transition-colors rr-hover-bg"
                            style={{ color: 'var(--c-text-secondary)' }}
                            onClick={handleCancelEdit}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="rounded-md px-3 py-1.5 text-xs font-medium transition-colors"
                            style={{
                              backgroundColor: isSavingDoc ? 'var(--c-border)' : 'var(--c-accent)',
                              color: isSavingDoc ? 'var(--c-text-tertiary)' : 'white',
                            }}
                            onClick={() => handleSaveDoc(doc.id)}
                            disabled={isSavingDoc}
                          >
                            {isSavingDoc ? 'Saving...' : 'Save'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {effectiveTab === 'instructions' && (
          <ProjectInstructionsEditor project={project} />
        )}

        {effectiveTab === 'preview' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
                Assembled Context
              </span>
              <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                {preview.status === 'ready'
                  ? `${preview.text.length} chars (~${Math.ceil(preview.text.length / 4)} tokens)`
                  : preview.status === 'loading'
                    ? t('projectContext.asking')
                    : preview.status === 'error'
                      ? t('projectContext.notMeasured')
                      : ''}
              </span>
            </div>
            <div
              className="rounded-md p-3 text-xs font-mono whitespace-pre-wrap"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
                maxHeight: '60vh',
                overflow: 'auto',
              }}
            >
              {preview.status === 'ready' ? (
                preview.text || (
                  <span style={{ color: 'var(--c-text-tertiary)' }}>
                    No context to inject. Add documents or custom instructions.
                  </span>
                )
              ) : preview.status === 'error' ? (
                <span style={{ color: 'var(--c-danger)' }}>
                  {`${t('projectContext.unreadable')} ${preview.reason ?? ''}`}
                </span>
              ) : (
                <span style={{ color: 'var(--c-text-tertiary)' }}>Loading...</span>
              )}
            </div>
            <p className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              This context is automatically prepended to the message history when sending messages in this project.
            </p>
          </div>
        )}
      </div>
    </div>
  );
});
