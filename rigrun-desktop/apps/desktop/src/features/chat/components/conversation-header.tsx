// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConversationStore } from '@/stores/conversationStore';
import { useTemplateStore } from '@/features/sidebar/templateStore';
import { useTranslation } from '@/lib/use-translation';
import { useModalEscape, useModalLayer } from '@/hooks/use-modal-layer';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import type { CodegenFile } from '@/stores/codegenStore';
import { CLASSIFICATION_MARKINGS } from '@rigrun/shared';
import { HAS_DOD_POSTURE } from '@/lib/dod-posture';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import type { ClassificationLevel } from '@rigrun/shared';

// ---------------------------------------------------------------------------
// ConversationTitleDropdown — dropdown menu on the conversation title
// ---------------------------------------------------------------------------

interface TitleDropdownProps {
  onRename: () => void;
  onToggleStar: () => void;
  isStarred: boolean;
  onExport?: () => void;
  onShare?: () => void;
  onClose: () => void;
}

function TitleDropdown({ onRename, onToggleStar, isStarred, onExport, onShare, onClose }: TitleDropdownProps) {
  const ref = useRef<HTMLDivElement>(null);

  // FINISH.md P3-180. The Escape half of this effect used to be a bare
  // document listener that closed this dropdown from anywhere, whatever was
  // stacked above it -- so a dialog opened from one of its own items handed
  // its Escape to the menu underneath. It is a dismissable surface, which is
  // what `use-modal-layer` is for; the precedent in this app is
  // `conversation-context-menu.tsx`, the same shape in the sidebar.
  //
  // The OUTSIDE-CLICK half stays a plain listener: it is scoped by geometry
  // rather than by stacking order, and a click landing outside this menu
  // should close it whether or not something else is open.
  const modalLayer = useModalLayer(true);
  useModalEscape(true, onClose, modalLayer);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [onClose]);

  const items: { label: string; icon: string; onClick: () => void }[] = [
    { label: 'Rename', icon: 'M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z', onClick: () => { onRename(); onClose(); } },
    { label: isStarred ? 'Unstar' : 'Star', icon: 'M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z', onClick: () => { onToggleStar(); onClose(); } },
  ];
  if (onExport) items.push({ label: 'Export', icon: 'M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4', onClick: () => { onExport(); onClose(); } });
  if (onShare) items.push({ label: 'Share', icon: 'M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z', onClick: () => { onShare(); onClose(); } });

  return (
    <div
      ref={ref}
      className="dropdown-enter absolute left-0 top-full z-50 mt-1 min-w-[160px] rounded-lg py-1 shadow-lg"
      style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
      role="menu"
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          className="flex w-full items-center gap-2.5 px-3 py-2 text-xs transition-colors rr-hover-bg"
          style={{ color: 'var(--c-text-primary)' }}
          onClick={item.onClick}
          role="menuitem"
        >
          <svg className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d={item.icon} />
          </svg>
          {item.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ConversationHeader
//
// Horizontal bar above the chat area showing the conversation title (editable
// inline), model selector, classification badge, and action buttons.
// ---------------------------------------------------------------------------

interface ConversationHeaderProps {
  conversationId: string;
  title: string;
  /** @deprecated Model selector moved to input bar. Prop kept for backwards compat. */
  model?: string;
  classification?: string | null;
  onExport?: () => void;
  onShare?: () => void;
  /** When true, show only the classification badge (for empty/new conversations). */
  isEmpty?: boolean;
  /** Mobile back button — returns to sidebar view. */
  onBack?: () => void;
}

// BUG FIX: Use CSS custom properties instead of hardcoded hex colors.
// The old #3A2D1D and #E0A84D values break when users switch themes.
const CLASSIFICATION_COLORS: Record<string, { bg: string; text: string }> = {
  UNCLASSIFIED: { bg: 'var(--c-classification-unclass-bg)', text: 'var(--c-success)' },
  CUI: { bg: 'var(--c-classification-cui-bg, #3A2D1D)', text: 'var(--c-classification-cui-text, #E0A84D)' },
  FOUO: { bg: 'var(--c-classification-cui-bg, #3A2D1D)', text: 'var(--c-classification-cui-text, #E0A84D)' },
  CLASSIFIED: { bg: 'var(--c-classification-classified-bg, #3A1D1D)', text: 'var(--c-danger)' },
};

// P0-102: the levels offered when correcting a conversation's marking.
//
// FOUO is back. It was omitted here because the client mapped it onto the
// server's `confidential`, so picking it in a CORRECTION menu would have
// stamped CONFIDENTIAL on the conversation -- a worse outcome than the mistake
// being corrected. P0-99 fixed that mapping at the source (Go's
// ValidClassifications gained `fouo`, conversationStore now sends `fouo`), so
// the reason for the omission is gone and leaving it out would have meant the
// product still refusing to let a user record a marking it can now store.
//
// CONFIDENTIAL is still omitted: it is a member of Go's CONVERSATION-STORE
// enum (chat.ValidClassifications) and of no other layer -- not
// routingapi.ValidClassificationLevels, not @rigrun/shared, not this control.
// That is the remaining half of P3-158.
//
// WAVE 36 (GATE-CONTRACT): this list is no longer hand-written. It is the
// GENERATED marking vocabulary, which comes from go-server/openapi.yaml, which
// .github/scripts/check-contract-enums.mjs gates against
// routingapi.ValidClassificationLevels. The five names below are therefore the
// same five the server validates, by construction rather than by review -- and
// the CONFIDENTIAL gap is now recorded once, as a PAIRING_EXCEPTIONS entry in
// that gate, instead of as a sentence in this comment that nothing checks.
//
// Order is the generated order, which is the spec's, which is the order the Go
// const block declares: UNCLASSIFIED, CUI, FOUO, SECRET, TOP_SECRET. The old
// hand-written list put FOUO second; that was a presentation choice with no
// owner, and it is not worth a second source of truth.
const RECLASSIFY_LEVELS = CLASSIFICATION_MARKINGS;

/** Normalize a stored marking to the uppercase form the badge displays. */
function classLabelOf(classification?: string | null): string | null {
  return classification ? classification.toUpperCase() : null;
}

export const ConversationHeader = React.memo(function ConversationHeader({
  conversationId,
  title,
  classification,
  onExport,
  onShare,
  isEmpty,
  onBack,
}: ConversationHeaderProps) {
  // P3-169: only the two strings a later wave added go through t() here.
  // Converting the rest of this header is app-wide i18n work (P3-173); what
  // this closes is the gate, and the hook is wired so the next string added
  // has somewhere to go.
  const { t } = useTranslation('chat');
  const [showExperimental] = useShowExperimentalFeatures();
  const updateConversation = useConversationStore((s) => s.updateConversation);
  const conversations = useConversationStore((s) => s.conversations);
  const activeConversation = useConversationStore((s) => s.activeConversation);
  const messages = useConversationStore((s) => s.messages);
  const templates = useTemplateStore((s) => s.templates);
  const openPanel = useContentPanelStore((s) => s.open);

  const activeTemplateLabel = useMemo(() => {
    const prompt =
      activeConversation?.id === conversationId
        ? activeConversation.system_prompt?.trim()
        : undefined;
    if (!prompt) return null;
    const matched = templates.find((tpl) => tpl.system_prompt.trim() === prompt);
    return matched?.title || t('header.customInstructions');
  }, [activeConversation, conversationId, templates, t]);

  // Title dropdown menu state
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const isStarred = useMemo(
    () => conversations.find((c) => c.id === conversationId)?.pinned ?? false,
    [conversations, conversationId],
  );
  const handleToggleStar = useCallback(() => {
    updateConversation(conversationId, { pinned: !isStarred }).catch((e) => console.warn('Failed to toggle star:', e));
  }, [conversationId, isStarred, updateConversation]);

  // P0-102: the badge was an inert <span>, so a conversation misfiled at
  // creation was misfiled forever. That is not hypothetical -- P3-147 verified
  // that "Start from Template" produces `unclassified` even when the configured
  // default is CUI, and those conversations already exist on users' disks with
  // no way to correct them.
  //
  // The server side of this (PATCH classification, validated and audited as
  // conversation.reclassify) is worth nothing if no surface reaches it, which
  // is how five finished features in this repo shipped unreachable.
  const handleReclassify = useCallback(
    (next: string) => {
      if (!next || next === classLabelOf(classification)) return;
      updateConversation(conversationId, {
        classification: next as ClassificationLevel,
      }).catch((e) => console.warn('Failed to change classification:', e));
    },
    [classification, conversationId, updateConversation],
  );

  // Count generated files across all messages
  const fileCount = useMemo(() => {
    let count = 0;
    for (const msg of messages) {
      const codegen = (msg.metadata as Record<string, unknown> | undefined)?.codegen as
        | { files?: CodegenFile[] }
        | undefined;
      if (codegen?.files) count += codegen.files.length;
    }
    return count;
  }, [messages]);

  const handleOpenFilesGallery = useCallback(() => {
    openPanel('files-gallery', null);
  }, [openPanel]);

  // Inline title editing
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [editTitle, setEditTitle] = useState(title);
  const titleInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setEditTitle(title);
  }, [title]);

  useEffect(() => {
    if (isEditingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [isEditingTitle]);

  const commitTitle = useCallback(() => {
    const trimmed = editTitle.trim();
    if (trimmed && trimmed !== title) {
      updateConversation(conversationId, { title: trimmed }).catch((e) => console.warn('Failed to rename:', e));
    } else {
      setEditTitle(title);
    }
    setIsEditingTitle(false);
  }, [editTitle, title, conversationId, updateConversation]);

  const handleTitleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitTitle();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setEditTitle(title);
        setIsEditingTitle(false);
      }
    },
    [commitTitle, title],
  );


  // Normalize casing: the stored classification may be lowercase ("unclassified")
  // or upper ("UNCLASSIFIED") depending on the source. Display and color-lookup
  // are always uppercase so the badge is consistent everywhere.
  const classLabel = classLabelOf(classification);
  const classColors = classLabel
    ? CLASSIFICATION_COLORS[classLabel] ?? CLASSIFICATION_COLORS.UNCLASSIFIED
    : null;

  // Minimal header for empty/new conversations
  if (isEmpty) {
    return (
      <div
        className="flex items-center justify-between px-4 py-2 shrink-0"
        style={{
          backgroundColor: 'var(--c-bg-primary)',
          borderBottom: '1px solid var(--c-border)',
          minHeight: 44,
        }}
      >
        <div className="flex items-center gap-3 min-w-0">
          {onBack && (
            <button
              type="button"
              className="flex items-center justify-center rounded-md p-1.5 -ml-1 transition-colors"
              style={{ color: 'var(--c-text-secondary)' }}
              onClick={onBack}
              aria-label="Back to conversations"
            >
              <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
          )}
          <span
            className="text-sm font-medium truncate"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            New conversation
          </span>
          {activeTemplateLabel && (
            <span
              data-testid="conversation-template-badge"
              className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium truncate"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--c-accent) 14%, transparent)',
                color: 'var(--c-accent)',
              }}
            >
              {activeTemplateLabel}
            </span>
          )}
        </div>
        {HAS_DOD_POSTURE && showExperimental && classification && classColors && (
          <span
            className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-wider"
            style={{
              backgroundColor: classColors.bg,
              color: classColors.text,
            }}
          >
            {classLabel}
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      className="flex items-center justify-between px-4 py-2 shrink-0"
      style={{
        backgroundColor: 'var(--c-bg-primary)',
        borderBottom: '1px solid var(--c-border)',
        minHeight: 44,
      }}
    >
      {/* Left: Back button (mobile) + Title + divider + Model selector */}
      <div className="flex items-center gap-3 min-w-0">
        {/* Mobile back button */}
        {onBack && (
          <button
            type="button"
            className="flex items-center justify-center rounded-md p-1.5 -ml-1 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={onBack}
            aria-label="Back to conversations"
          >
            <svg
              className="h-5 w-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              strokeWidth={2}
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
            </svg>
          </button>
        )}
        {/* Editable title with dropdown */}
        {isEditingTitle ? (
          <input
            ref={titleInputRef}
            type="text"
            className="rounded px-2 py-0.5 text-sm font-medium outline-none focus:ring-2"
            style={{
              backgroundColor: 'var(--c-bg-surface)',
              color: 'var(--c-text-primary)',
              border: '1px solid var(--c-accent)',
              maxWidth: 'min(300px, calc(100vw - 120px))',
            }}
            value={editTitle}
            onChange={(e) => setEditTitle(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={handleTitleKeyDown}
            maxLength={200}
            aria-label="Edit conversation title"
          />
        ) : (
          <div className="relative min-w-0">
            <button
              type="button"
              className="flex items-center gap-1 truncate text-sm font-medium transition-colors focus-visible:outline-none"
              style={{ color: 'var(--c-text-primary)', maxWidth: 'min(300px, calc(100vw - 120px))' }}
              onClick={() => setIsDropdownOpen((prev) => !prev)}
              onMouseEnter={(e) => {
                e.currentTarget.style.color = 'var(--c-accent)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.color = 'var(--c-text-primary)';
              }}
              aria-label={`Conversation: ${title}. Click for options.`}
              aria-haspopup="menu"
              aria-expanded={isDropdownOpen}
            >
              <span className="truncate">{title}</span>
              <svg
                className="h-3.5 w-3.5 shrink-0 transition-transform"
                style={{ transform: isDropdownOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                strokeWidth={2}
                aria-hidden="true"
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            {isDropdownOpen && (
              <TitleDropdown
                onRename={() => setIsEditingTitle(true)}
                onToggleStar={handleToggleStar}
                isStarred={isStarred}
                onExport={onExport}
                onShare={onShare}
                onClose={() => setIsDropdownOpen(false)}
              />
            )}
          </div>
        )}
        {activeTemplateLabel && (
          <span
            data-testid="conversation-template-badge"
            className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium truncate"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-accent) 14%, transparent)',
              color: 'var(--c-accent)',
            }}
          >
            {activeTemplateLabel}
          </span>
        )}

      </div>

      {/* Right: Files icon + Classification badge + action buttons */}
      <div className="flex items-center gap-2 shrink-0">
        {/* Generated files icon */}
        {fileCount > 0 && (
          <button
            type="button"
            className="relative flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={handleOpenFilesGallery}
            aria-label={`View ${fileCount} generated files`}
            title={`${fileCount} generated ${fileCount === 1 ? 'file' : 'files'}`}
          >
            <svg
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
              <polyline points="14 2 14 8 20 8" />
            </svg>
            {/* Badge */}
            <span
              className="absolute -right-1 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-bold leading-none"
              style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
            >
              {fileCount}
            </span>
          </button>
        )}

        {/* Classification badge — also the control that corrects the marking.
            P0-102: this was an inert <span>. A native <select> is used rather
            than a bespoke popover so the control is keyboard-reachable and
            screen-reader-labelled without new outside-click machinery; it is
            styled to keep the badge's appearance. */}
        {/* Gated on the DoD posture: this control offers SECRET and
            TOP SECRET, which is government paperwork in a public local
            chat app. The MARKING still exists underneath -- a public
            build is simply always UNCLASSIFIED and nothing asks. */}
        {HAS_DOD_POSTURE && showExperimental && classification && classColors && (
          <select
            className="inline-flex cursor-pointer appearance-none items-center rounded-full px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-wider focus-visible:outline-none focus-visible:ring-2"
            style={{
              backgroundColor: classColors.bg,
              color: classColors.text,
              border: 'none',
            }}
            value={classLabel ?? ''}
            onChange={(e) => handleReclassify(e.target.value)}
            aria-label={t('header.classificationLabel')}
            title={t('header.changeClassification')}
          >
            {/* The current marking is always offered, even when it is one the
                correction list omits (CONFIDENTIAL) — otherwise the control
                would silently render as some OTHER level and the first
                keystroke would reclassify the conversation by accident. */}
            {classLabel && !RECLASSIFY_LEVELS.includes(classLabel as (typeof RECLASSIFY_LEVELS)[number]) && (
              <option value={classLabel}>{classLabel}</option>
            )}
            {RECLASSIFY_LEVELS.map((level) => (
              <option key={level} value={level}>
                {level.replace('_', ' ')}
              </option>
            ))}
          </select>
        )}

        {/* Share button */}
        {onShare && (
          <button
            type="button"
            className="flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={onShare}
            aria-label="Share conversation"
            title="Share"
          >
            <svg
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"
              />
            </svg>
          </button>
        )}

        {/* Export button */}
        {onExport && (
          <button
            type="button"
            className="flex items-center justify-center rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={onExport}
            aria-label="Export conversation"
            title="Export"
          >
            <svg
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
              />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
});
