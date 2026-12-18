// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { isModalOpen } from '@/hooks/use-modal-layer';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { ContentPanelImage } from './content-panel-image';
import { ContentPanelCode } from './content-panel-code';
import { ContentPanelHTML } from './content-panel-html';
import { ContentPanelFile } from './content-panel-file';
import { ContentPanelResearch } from './content-panel-research';
import { ContentPanelBuild } from './content-panel-build';
import { ContentPanelFilesGallery } from './content-panel-files-gallery';
import { ContentPanelReport } from './content-panel-report';
import { ContentPanelArtifact } from './content-panel-artifact';
import { useArtifactStore } from '@/stores/artifactStore';
import { ImagegenPromptPanel } from './imagegen-prompt-panel';
import { ContentPanelImagegenGallery } from './content-panel-imagegen-gallery';
import { ProjectContextPanel } from '@/features/projects/project-context-panel';
import { CodeModePanel } from './code-mode-panel';
import { panelOccupantIsBusy } from '@/stores/contentPanelStore';
import { useCodeModeStore } from '@/stores/codeModeStore';
import type {
  ContentPanelType,
  BuildContentData,
  ImageContentData,
  CodeContentData,
  HtmlContentData,
  FileContentData,
  ReportContentData,
  ArtifactContentData,
  ProjectContextContentData,
  ImagegenPromptContentData,
  ImagegenGalleryContentData,
} from '@/stores/contentPanelStore';

// ---------------------------------------------------------------------------
// ContentPanel
//
// Right-side resizable panel for previewing content: images (full-size),
// code blocks (syntax-highlighted), and file attachments. Pushes the chat
// area narrower (not overlay).
//
// Features:
//   - Resizable via drag handle (min 300px, max 600px, default 400px)
//   - Animated slide-in from right (200ms)
//   - Persistent width in localStorage
//   - Close button + Escape key
// ---------------------------------------------------------------------------

/**
 * The panel's title, keyed by the panel's own discriminant.
 *
 * FINISH.md P3-1280. `Record<ContentPanelType, string>` rather than a ternary
 * or a `Partial<>`: the key set IS the union, so adding a content type without
 * a title is a compile error instead of a panel silently headed "Preview".
 * `artifact` is overridden at the call site with the artifact's own name and
 * this is its fallback for the moment before the artifact has loaded.
 */
const PANEL_TITLES: Record<NonNullable<ContentPanelType>, string> = {
  image: 'Image Preview',
  code: 'Code View',
  html: 'HTML Preview',
  file: 'File Preview',
  build: 'Build',
  research: 'Research',
  'files-gallery': 'Generated Files',
  report: 'Research Report',
  artifact: 'Preview',
  'project-context': 'Project Context',
  'imagegen-prompt': 'Image Generator',
  'imagegen-gallery': 'Image Gallery',
  'code-mode': 'Code Mode',
};

/** The heading for a panel with no occupant. Unreachable while `isOpen` gates
 *  the render, and present because "there is nothing here" is a state a type
 *  that includes `null` is entitled to have an answer for. */
const NO_OCCUPANT_TITLE = 'Preview';

const MIN_WIDTH = 300;
const MAX_WIDTH = 900;
const DEFAULT_WIDTH = 400;
const REPORT_DEFAULT_WIDTH = 550;
const STORAGE_KEY = 'rigrun:content-panel-width';

function loadWidth(): number {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const w = parseInt(stored, 10);
      if (w >= MIN_WIDTH && w <= MAX_WIDTH) return w;
    }
  } catch { /* ignore */ }
  return DEFAULT_WIDTH;
}

/**
 * Whether this element is somewhere a user types.
 *
 * Structural, not a list of component names: a `contenteditable` host, or a
 * text-accepting `input`/`textarea`/`select` that is neither disabled nor
 * readonly. A panel type added next year needs no entry here.
 */
function isEditable(el: HTMLElement): boolean {
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const input = el as HTMLInputElement;
  if (input.disabled || input.readOnly) return false;
  // Buttons, checkboxes and radios rendered as <input> are not places text is
  // being composed, so Escape has nothing of theirs to cancel.
  const nonText = new Set(['button', 'checkbox', 'radio', 'submit', 'reset', 'image', 'file', 'range', 'color']);
  return !nonText.has(input.type);
}

export const ContentPanel = React.memo(function ContentPanel() {
  const isOpen = useContentPanelStore((s) => s.isOpen);
  const contentType = useContentPanelStore((s) => s.contentType);
  const contentData = useContentPanelStore((s) => s.contentData);

  // Header title for an artifact panel.
  //
  // This used to read the literal string "Artifact" — an implementation term,
  // and redundant on top of it, because ContentPanelArtifact already renders
  // its own "Title · Type" header directly underneath. Every other content
  // type here gets something descriptive ("Code View", "HTML Preview",
  // "Research Report"), so the artifact panel was the one place the UI
  // labelled the mechanism instead of the content.
  //
  // The model supplies title="..." on the open tag, so use it. Falls back to
  // "Artifact" only when the title is genuinely absent.
  const artifactId =
    contentType === 'artifact' && contentData
      ? (contentData as ArtifactContentData).artifactId
      : undefined;
  const artifactTitle = useArtifactStore((s) =>
    (artifactId ? s.artifacts.get(artifactId)?.title : undefined) || 'Artifact',
  );
  const close = useContentPanelStore((s) => s.close);

  // P0-1081. The RULE lives in `panelOccupantIsBusy` — one table, one place,
  // shared with the `open`/`close` guards so the DOM cannot report one answer
  // while the store acts on another. This subscription exists only to make the
  // attribute LIVE: zustand re-runs the selector whenever the occupant's own
  // store changes, which is exactly when the answer can flip.
  const occupantBusy = useCodeModeStore(() => panelOccupantIsBusy(contentType));

  const [width, setWidth] = useState(loadWidth);
  const [isResizing, setIsResizing] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const widthRef = useRef(width);
  widthRef.current = width;

  // Auto-widen for report panels (better reading experience)
  useEffect(() => {
    if (contentType === 'report' && width < REPORT_DEFAULT_WIDTH) {
      setWidth(REPORT_DEFAULT_WIDTH);
    }
  }, [contentType]); // eslint-disable-line react-hooks/exhaustive-deps

  // Persist width
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, String(width));
    } catch { /* ignore */ }
  }, [width]);

  // -------------------------------------------------------------------------
  // Close on Escape -- FINISH.md P3-690.
  //
  // This was a `document` keydown that called `e.preventDefault()` and
  // `close()` on EVERY Escape while the panel was open. That is P3-148
  // verbatim, still live in a file the modal-layer work never reached:
  // `use-modal-layer.ts`'s own header says *"a global handler must not act
  // while a modal is open... they must return WITHOUT calling preventDefault --
  // swallowing the key is what broke Escape in the first place"*, and
  // `toggle-menu.tsx:131` claims it *"was the last one left owning Escape
  // outside the layer"*. It was not. This one is, and it is a bigger surface
  // than the menu was, because the content panel is open across most of the
  // product's real workflows.
  //
  // Three separate things were wrong, and the reported symptom -- Escape after
  // toggling Code Mode closing the panel it just opened -- is the third:
  //
  //  1. A DIALOG STACKED ABOVE THE PANEL LOST ITS KEY. Any modal opened while
  //     a panel is open (tool approval, settings, the connectors overlay) had
  //     its Escape cancelled by this handler, and the panel UNDERNEATH closed
  //     instead. The registry exists to answer exactly this question; this
  //     handler never asked it.
  //  2. IME COMPOSITION WAS CANCELLED BY CLOSING THE PANEL. Escape ends an
  //     in-progress composition, and RigRun ships ja/ko/ar. A composing user
  //     pressing Escape lost the panel rather than the candidate.
  //  3. AN ESCAPE AIMED AT A FIELD DESTROYED THE PANEL AROUND IT. Several
  //     panel bodies hold editable state -- Code Mode's request textarea, the
  //     image generator's prompt -- and Escape is the ordinary key for
  //     "dismiss this field's suggestion / get out of this input". One press
  //     took the whole panel and the typed text with it. Escape now blurs the
  //     field first and closes on the SECOND press. This is not a Code Mode
  //     special case: it is derived from where focus is, so it holds for every
  //     panel type including ones added later.
  //
  // `preventDefault` is now called ONLY on the branch that actually acts.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!isOpen) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;

      // (2) An IME composition owns Escape. `keyCode === 229` is the legacy
      // signal some IMEs still send with `isComposing` false.
      if (e.isComposing || e.keyCode === 229) return;

      // (1) A modal is above us. Return without touching the event so the
      // modal's own handler sees an uncancelled key.
      if (isModalOpen()) return;

      // (3) Focus is in an editable element inside this panel. Give the field
      // the key: blur it, and leave the panel standing. A second Escape then
      // arrives with focus outside the field and closes the panel.
      const active = document.activeElement as HTMLElement | null;
      const root = panelRef.current;
      if (active && root && root.contains(active) && isEditable(active)) {
        e.preventDefault();
        active.blur();
        return;
      }

      e.preventDefault();
      close();
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, close]);

  // Resize via drag — uses widthRef to avoid stale closure over width
  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsResizing(true);

    const startX = e.clientX;
    const startWidth = widthRef.current;

    function onMouseMove(ev: MouseEvent) {
      const delta = startX - ev.clientX; // dragging left = wider
      const newWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth + delta));
      setWidth(newWidth);
    }

    function onMouseUp() {
      setIsResizing(false);
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    }

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }, []);

  if (!isOpen) return null;

  // P3-1280. This was a thirteen-arm nested ternary over `contentType` whose
  // entire output was a human-readable string — the note on
  // `data-content-type` below calls that out as "P3-494 in miniature: the
  // contentType ladder forty lines above computes this exact value and spends
  // it ENTIRELY on a title string." A table keyed by the discriminant makes the
  // discriminant the thing, and the title a lookup off it. The compiler now
  // also checks the ladder was exhaustive; the ternary could not, which is why
  // adding a content type only ever showed up as a panel headed "Preview".
  const title =
    contentType === 'artifact'
      ? artifactTitle
      : contentType
        ? PANEL_TITLES[contentType]
        : NO_OCCUPANT_TITLE;

  return (
    <div
      ref={panelRef}
      className="panel-slide-in relative flex h-full shrink-0 flex-col"
      style={{
        width,
        backgroundColor: 'var(--c-bg-primary)',
        borderLeft: '1px solid var(--c-border)',
        transition: isResizing ? 'none' : 'width 200ms ease',
      }}
      role="complementary"
      aria-label="Content preview panel"
      // -----------------------------------------------------------------
      // FINISH.md P3-691 -- THE HOOK THREE DRIVERS ADDRESSED AND NOBODY HAD
      // WRITTEN.
      //
      // 52A: *"there is NO `data-testid=\"content-panel\"` anywhere in the
      // tree. Three of this lane's drivers queried it and silently got
      // `null`."* Verified before adding: zero occurrences in `src`, and zero
      // in `e2e` -- so the specs on disk never depended on it and the drivers
      // that did were ad-hoc.
      //
      // The hook SHOULD exist. Every panel body is currently addressed by its
      // own contents (a placeholder string, an aria-label, a body-specific
      // testid), which means no driver can ask the two questions that matter
      // most about this component: *is a panel open*, and *which one*. Those
      // are one attribute each.
      //
      // `data-content-type` is the second, and it is P3-494 in miniature: the
      // `contentType` ladder forty lines above computes this exact value and
      // spends it ENTIRELY on a human-readable title string. The discriminant
      // itself -- the thing a test, a metric or a bug report would want --
      // never reached the DOM.
      //
      // The hook is necessary and NOT sufficient: a driver that queries a
      // missing hook must also fail rather than proceed. That half lives in
      // `e2e/helpers/required.ts`, which refuses instead of returning null,
      // and in `p3-691-the-panel-has-an-address.test.tsx`, which fails if
      // either attribute is removed. Adding an attribute without the refusal
      // would just move the silent-null one component along.
      // -----------------------------------------------------------------
      data-testid="content-panel"
      data-content-type={contentType ?? 'none'}
      // FINISH.md P0-1081, and the second half of the note above. Knowing
      // WHICH panel is open is not enough to see the defect the 2026-09-15
      // audit photographed: the panel was open, addressable and correct at
      // t+67s and gone at t+97s, and the fact that distinguishes those two
      // moments — that its occupant was mid-run and a replacement would
      // destroy work — reached the DOM nowhere. A driver, a screenshot lane
      // or a bug report can now ask it.
      data-occupant-busy={occupantBusy ? 'true' : 'false'}
    >
      {/* Resize handle — wider invisible hit area for easier grabbing */}
      <div
        className="absolute left-0 top-0 z-10 h-full w-3 cursor-col-resize"
        style={{ backgroundColor: 'transparent' }}
        onMouseDown={handleResizeStart}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
      >
        {/* Visible indicator line */}
        <div
          className="pointer-events-none absolute left-0 top-0 h-full w-1 transition-colors"
          style={{ backgroundColor: isResizing ? 'var(--c-accent)' : 'transparent' }}
        />
      </div>

      {/* Header */}
      <div
        className="flex items-center justify-between border-b px-4 py-3"
        style={{ borderColor: 'var(--c-border)' }}
      >
        <h3 className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {title}
        </h3>
        <button
          type="button"
          onClick={close}
          className="flex h-7 w-7 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
          style={{ color: 'var(--c-text-secondary)' }}
          aria-label="Close panel"
        >
          <svg
            className="h-4 w-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-auto">
        {contentType === 'image' && contentData && (
          <ContentPanelImage data={contentData as ImageContentData} />
        )}
        {contentType === 'code' && contentData && (
          <ContentPanelCode data={contentData as CodeContentData} />
        )}
        {contentType === 'html' && contentData && (
          <ContentPanelHTML data={contentData as HtmlContentData} />
        )}
        {contentType === 'file' && contentData && (
          <ContentPanelFile data={contentData as FileContentData} />
        )}
        {contentType === 'research' && (
          <ContentPanelResearch />
        )}
        {contentType === 'build' && contentData && (
          <ContentPanelBuild buildId={(contentData as BuildContentData).buildId} />
        )}
        {contentType === 'files-gallery' && (
          <ContentPanelFilesGallery />
        )}
        {contentType === 'report' && contentData && (
          <ContentPanelReport data={contentData as ReportContentData} />
        )}
        {contentType === 'artifact' && contentData && (
          <ContentPanelArtifact data={contentData as ArtifactContentData} />
        )}
        {contentType === 'project-context' && contentData && (
          <ProjectContextPanel projectId={(contentData as ProjectContextContentData).projectId} />
        )}
        {contentType === 'imagegen-prompt' && (
          <ImagegenPromptPanel data={contentData as ImagegenPromptContentData} />
        )}
        {contentType === 'imagegen-gallery' && (
          <ContentPanelImagegenGallery data={contentData as ImagegenGalleryContentData} />
        )}
        {contentType === 'code-mode' && (
          <CodeModePanel />
        )}
      </div>
    </div>
  );
});
