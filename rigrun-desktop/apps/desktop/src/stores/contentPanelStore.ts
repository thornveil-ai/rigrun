// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset, registerStoreRef } from '@/lib/store-registry';
import { useCodeModeStore, codeModeIsBusy } from '@/stores/codeModeStore';
import { useToastStore } from '@/stores/toastStore';
import i18n from '@/lib/i18n';

// ---------------------------------------------------------------------------
// contentPanelStore
//
// Manages the right-side content panel state. Tracks whether the panel is
// open, what type of content is being displayed, and the content data.
// Used for previewing images, code blocks, and file attachments.
// ---------------------------------------------------------------------------

export type ContentPanelType = 'image' | 'code' | 'html' | 'file' | 'research' | 'build' | 'files-gallery' | 'report' | 'artifact' | 'project-context' | 'imagegen-prompt' | 'imagegen-gallery' | 'code-mode' | null;

/** Which build the detail panel is showing. */
export interface BuildContentData {
  buildId: string;
}

export interface ImageContentData {
  url: string;
  alt?: string;
}

export interface CodeContentData {
  code: string;
  language?: string;
  filename?: string;
}

export interface FileContentData {
  fileId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  url?: string;
}

export interface ResearchContentData {
  researchId: string;
}

export interface HtmlContentData {
  html: string;
  title?: string;
}

export interface ReportContentData {
  title: string;
  markdown: string;
  sources: Array<{ id: number; title: string; url: string; domain: string }>;
  pdfUrl?: string;
}

export interface ArtifactContentData {
  artifactId: string;
}

export interface ProjectContextContentData {
  projectId: string;
}

export interface ImagegenPromptContentData {
  prefillPrompt?: string;
}

export interface ImagegenGalleryContentData {
  generationId?: string;
}

export type ContentPanelData = BuildContentData | ImageContentData | CodeContentData | HtmlContentData | FileContentData | ResearchContentData | ReportContentData | ArtifactContentData | ProjectContextContentData | ImagegenPromptContentData | ImagegenGalleryContentData | null;

interface ContentPanelStore {
  /** Whether the panel is open. */
  isOpen: boolean;
  /** The type of content being displayed. */
  contentType: ContentPanelType;
  /** The content data for the panel. */
  contentData: ContentPanelData;
  /** Open the panel with specific content. */
  open: (type: ContentPanelType, data: ContentPanelData) => void;
  /** Close the panel. */
  close: () => void;
  /** Reset to initial state. */
  reset: () => void;
}

const initialState = {
  isOpen: false,
  contentType: null as ContentPanelType,
  contentData: null as ContentPanelData,
};

// ---------------------------------------------------------------------------
// ONE PANEL, ONE OCCUPANT — FINISH.md P0-1081
//
// The 2026-09-15 judgement audit (historical review in git history,
// P0-803) armed Code Mode, pressed Generate Plan, and watched the panel hold
// `Generating plan...` from t+2s to t+67s. At t+97s the panel was GONE: a chat
// reply had finished, `useSendMessage`'s `artifact_start` handler called
// `open('artifact', …)`, and the in-flight task was destroyed with no warning
// and no way back. Its words: "One content panel, two owners, last writer
// wins, no warning."
//
// THE RULE LIVES HERE AND NOT AT THE CALL SITE, and that is the whole design.
// There are fifteen callers of `open`. A guard written at the one that caused
// the loss covers that one; a sixteenth caller written next month covers
// nothing. This store is the only place a replacement can happen, so it is the
// only place the rule can be true for callers that do not exist yet.
//
// WHY THIS IS NOT AN OPTION ON `open`. The obvious shape is
// `open(type, data, { force })`, and wave 56's named risk is precisely that:
// "options on primitives are how a second front door gets built one caller at
// a time." A flag would also put the judgement in the wrong place — the caller
// that wants the panel is the one party who cannot know what the current
// occupant is doing.
//
// WHY REFUSE RATHER THAN QUEUE OR WARN. Queueing needs a pending-panel concept
// that does not exist, a surface to show it on, and a rule for what happens
// when two queue up — a new idiom, for nothing: the artifact this refusal turns
// away is ALREADY durable. `artifactStore` holds it and `artifact-inline-card`
// renders it inside the message, one click from the panel. Nothing is lost by
// not auto-opening it. Warning-and-opening-anyway still destroys the run, which
// is the defect with an apology attached.
// ---------------------------------------------------------------------------

/**
 * Occupants that can be mid-work, and the one predicate that says whether they
 * are. Every other content type is absent from this table and is therefore
 * replaceable, which is the honest default: a preview holds nothing.
 */
const BUSY_OCCUPANT: Partial<Record<Exclude<ContentPanelType, null>, () => boolean>> = {
  'code-mode': () => {
    const s = useCodeModeStore.getState();
    return codeModeIsBusy(s.state, s.loading);
  },
};

/** Whether the panel's current occupant is doing work a replacement destroys. */
export function panelOccupantIsBusy(type: ContentPanelType): boolean {
  if (type === null) return false;
  return BUSY_OCCUPANT[type]?.() ?? false;
}

/**
 * Say that the panel stayed put, and name the way out.
 *
 * A refusal that does not say why is the "control asserting a state nobody
 * verified" class one layer down, and this product's house style — the thing
 * the audit named its single best quality — is that every refusal names its
 * remedy and usually names the exact control.
 */
function sayThePanelStayed(reason: 'replace' | 'close'): void {
  // The keys are written out in full rather than built from `reason`. A
  // template-literal key is invisible to `scripts/i18n-gate.mjs`'s "no locale
  // key without a t() call that renders it" rule, which is the rule that
  // caught the scaffold rotting the first time — so a dynamic key here would
  // quietly opt these two strings out of the only thing watching them.
  useToastStore
    .getState()
    .addToast(
      'info',
      reason === 'replace'
        ? i18n.t('chat:codeMode.panelKeptOnOpen')
        : i18n.t('chat:codeMode.panelKeptOnClose'),
    );
}

export const useContentPanelStore = create<ContentPanelStore>((set, get) => ({
  ...initialState,

  open: (type, data) => {
    const s = get();
    if (s.isOpen && s.contentType !== type && panelOccupantIsBusy(s.contentType)) {
      sayThePanelStayed('replace');
      return;
    }
    set({ isOpen: true, contentType: type, contentData: data });
  },

  close: () => {
    // The ✕ means "hide this panel", not "throw away what is running in it".
    // Cancel and Pause are in the panel itself and are the deliberate way to
    // end a run; this keeps an accidental click from being one of them.
    const s = get();
    if (panelOccupantIsBusy(s.contentType)) {
      sayThePanelStayed('close');
      return;
    }
    set({ isOpen: false, contentType: null, contentData: null });
  },

  // reset() is logout and is deliberately NOT guarded. A wipe outranks a run;
  // refusing to clear the panel because something is executing would leave
  // user content on screen after "no CUI data should remain in memory".
  reset: () => set(initialState),
}));

// Self-register for global store reset (logout, etc.)
registerStoreReset('contentPanel', () => useContentPanelStore.getState().reset());
registerStoreRef('contentPanelStore', useContentPanelStore);
