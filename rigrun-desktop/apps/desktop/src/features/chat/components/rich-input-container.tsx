// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { readDraft, writeDraft, clearDraft, adoptNewDraft } from '../composer-draft';
import { useAttachmentStore } from '../stores/attachmentStore';
import { AttachmentPreviewStrip } from './attachment-preview-strip';
import { DropZoneOverlay } from './drop-zone-overlay';
import {
  MentionAutocomplete,
  type SystemPromptTemplate,
} from './mention-autocomplete';
import {
  ALLOWED_IMAGE_TYPES,
  ALLOWED_DOCUMENT_TYPES,
} from '../services/file-validation';
import { VoiceInputButton } from './voice-input-button';
import { useVoiceAvailability } from '../hooks/use-voice-availability';
import { useToastStore } from '@/stores/toastStore';
import { useTranslation } from '@/lib/use-translation';
import { TiptapEditor, type TiptapEditorHandle } from './tiptap-editor';
import { ToggleMenu } from './toggle-menu';
import { ComposerToolApprovalChip } from './composer-tool-approval-chip';
import { CustomStyleEditor } from './custom-style-editor';
import { ModelSelector } from './model-selector';
import { useConversationStore } from '@/stores/conversationStore';
import { useModelStore } from '@/stores/modelStore';
import { useSendMessageContext } from '@/hooks/SendMessageContext';
import { DEFAULT_STYLE_ID } from './style-presets';
import { useToolsStore } from '@/stores/toolsStore';
import { useImagegenStore } from '@/stores/imagegenStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useCodeModeStore, codeModeAcceptsTask, codeModeIsBusy } from '@/stores/codeModeStore';
import { useBuildRunStore } from '@/stores/buildRunStore';
import {
  readCapability,
  writeCapability,
  CAP_WEB_SEARCH_KEY,
  CAP_CODE_EXEC_KEY,
  CAPABILITY_PREF_EVENT,
  readResearchDepth,
  writeResearchDepth,
} from '@/lib/capability-prefs';
import { webSearchPolicy } from '../web-search-policy';
import { webSearchPillIsRetracted } from '../web-search-provenance';
import { ROUTING_REASON } from '@/lib/routing-reasons';
import { useAirGapped } from '../hooks/use-air-gapped';
import type { AttachmentInfo, ResearchDepth, SendMetadata } from '../types';
import { DEFAULT_RESEARCH_DEPTH } from '../types';
import { visionCapabilityOf, type VisionCapability } from './vision-capability';
import { gateCouldNotCheck, gateIsReady } from '@/features/orchestrator/api';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// RichInputContainer
//
// Main input wrapper. Wraps a Tiptap WYSIWYG editor with drag-and-drop
// overlay, attachment preview strip, attachment button (+), format toolbar,
// mention autocomplete, and send button. Enter to send, Shift+Enter for
// new line. Ctrl+B/I/U for bold/italic/underline.
// ---------------------------------------------------------------------------

interface RichInputContainerProps {
  /** Called when the user sends a message (text + optional file refs + toggle metadata). */
  onSend: (text: string, fileIds?: string[], metadata?: SendMetadata) => void;
  /** Called to stop streaming response. */
  onStopStreaming?: () => void;
  /** Whether the assistant is currently streaming. */
  isStreaming: boolean;
  /** Disable input entirely. */
  disabled?: boolean;
  /** Placeholder text. */
  placeholder?: string;
  /** Current conversation model ID for the inline model selector. */
  conversationModel?: string;
  /** Current conversation ID (needed to persist model changes). */
  conversationId?: string;
  // FINISH.md P3-32: `onScreenshot` and `onOpenConnectors` were removed. They
  // were declared here, threaded to ToggleMenu, and supplied by nobody --
  // chat-layout is the only thing that mounts this component and passed
  // neither -- so the two menu items gated on them never rendered. See
  // toggle-menu.tsx for why they are deleted rather than wired.
  /** When true, input is part of centered empty state — removes border/bg. */
  isEmpty?: boolean;
}

const SHORTCUT_HINT_ID = 'rich-input-shortcut-hint';

/** Build the accept string for the file picker. */
const FILE_ACCEPT = [
  ...ALLOWED_IMAGE_TYPES,
  ...ALLOWED_DOCUMENT_TYPES,
  // FINISH.md P3-72 (4): '.doc', '.xls' and '.ppt' removed. The picker
  // offered them, the allowlist claimed them, and the magic-byte gate refused
  // every one as "detected executable format (MSI/OLE)" -- they are OLE
  // compound files, byte-identical at the header to an MSI installer. See the
  // note on ALLOWED_DOCUMENT_TYPES. Offering a format in the file dialog is
  // the loudest advertisement the app makes; it must not offer what it will
  // then refuse.
  '.docx', '.pptx', '.xlsx', '.pdf',
  '.js', '.ts', '.tsx', '.jsx', '.py', '.rb', '.go', '.rs',
  '.java', '.c', '.cpp', '.h', '.cs', '.php', '.swift',
  '.yaml', '.yml', '.toml', '.json', '.md', '.txt', '.csv',
  '.sql', '.sh', '.html', '.css', '.scss',
].join(',');

export const RichInputContainer = React.memo(function RichInputContainer({
  onSend,
  onStopStreaming,
  isStreaming,
  disabled = false,
  placeholder = 'Send a message...',
  conversationModel = 'auto',
  conversationId,
  isEmpty = false,
}: RichInputContainerProps) {
  // Live model indicator: show actual model name when streaming with "Auto" selected
  const { streamingModel, lastWebSearchStatus } = useSendMessageContext();

  const editorRef = useRef<TiptapEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const toggleButtonRef = useRef<HTMLButtonElement>(null);
  const [hasContent, setHasContent] = useState(false);
  // FINISH.md P0-1643. False until TiptapEditor's handle can actually act.
  //
  // Before this the draft restore below ran exactly once, on the first commit,
  // against a handle whose every method was a silent no-op -- so a composer
  // that mounted with a stored draft showed an empty box and the effect, keyed
  // on a conversation id that had not changed, never ran again. Measured as
  // "the backend restarted and my message was gone"; reachable on every cold
  // mount of the chat tree.
  const [editorReady, setEditorReady] = useState(false);
  const handleEditorReady = useCallback(() => setEditorReady(true), []);
  const [activeFormats, setActiveFormats] = useState<Set<string>>(new Set());

  // Toggle menu state. Web Search and Tools initialize from the Settings →
  // Capabilities defaults (rigrun:cap:*) — the tab sets the default for new
  // composers; these per-message toggles override in-session. Before this
  // wiring the capability toggles had zero runtime effect (PR#46 review).
  const [showToggleMenu, setShowToggleMenu] = useState(false);
  // FINISH.md P3-64 / P3-134: the fallback here was `true`, so a product whose
  // landing screen reads "Local-First AI Assistant" reached an external search
  // engine on every send of every fresh install, including for "Say the single
  // word: PONG". Only the population that never made a choice is affected —
  // readCapability returns a stored preference unchanged — and that is exactly
  // the population that was never asked. The control is one click away in the
  // + menu and now announces itself in the closed composer when it is on.
  const [webSearchEnabled, setWebSearchEnabled] = useState(() =>
    readCapability(CAP_WEB_SEARCH_KEY, false),
  );
  const [researchMode, setResearchMode] = useState(false);

  // S2: Research and Web search must not carry into the next new chat.
  // Reset both when switching AWAY from an existing conversation (including
  // clicking New Chat -> undefined or opening another conversation), while
  // preserving toggles armed on a blank composer across its initial
  // undefined -> conv_... creation edge (P3-18).
  const [prevConvIdForModes, setPrevConvIdForModes] = useState(conversationId);
  if (prevConvIdForModes !== conversationId) {
    setPrevConvIdForModes(conversationId);
    if (prevConvIdForModes !== undefined) {
      setResearchMode(false);
      setWebSearchEnabled(readCapability(CAP_WEB_SEARCH_KEY, false));
    }
  }

  // -------------------------------------------------------------------------
  // FINISH.md P0-1638 — A COUPLING THAT ONLY RAN ONE WAY.
  //
  // Turning Research ON armed Web search; turning Research OFF left it armed.
  // Measured, one click each, `aria-checked` read from the ＋ menu:
  //
  //     start              Research=false  WebSearch=false
  //     click Research ->  Research=true   WebSearch=TRUE
  //     click Research ->  Research=false  WebSearch=TRUE
  //
  // So a user who tried Research once was left with an egress path they never
  // chose, in a product whose own welcome screen promises "Nothing you type
  // leaves this computer unless you point RigRun at a server or add a cloud API
  // key" -- and web search is neither.
  //
  // WHY THE RULE MOVED OUT OF `toggle-menu.tsx`. It lived in a component that
  // is UNMOUNTED every time the menu closes, so it had nowhere to remember what
  // it had done and could only ever run in the enable direction. Here, beside
  // the two booleans it couples, the memory is a ref that outlives the menu.
  //
  // AND WHY IT UNWINDS ONLY WHAT IT ARMED, rather than copying
  // `handleToggleBuild`'s unconditional `onToggleResearch(false)`: switching
  // Research off must not silently take away a web search the user turned on
  // deliberately. That would be the same defect pointing the other way -- a
  // setting changed without being asked -- and the fail-safe direction is not a
  // licence to be wrong in it.
  // -------------------------------------------------------------------------
  const webSearchArmedByResearchRef = useRef(false);
  // `webSearchBlockedNote` is derived from `wsPolicy` further down the
  // component, after this callback is declared. A ref, synced by the effect
  // beside that derivation, is how this reads it without either moving the
  // policy computation above the state it depends on or updating a ref during
  // render (which this repo's react-hooks/refs rule rejects, and P3-159 filed
  // seven instances of).
  const webSearchBlockedNoteRef = useRef<string | null>(null);
  const handleToggleResearch = useCallback(
    (enabled: boolean) => {
      setResearchMode(enabled);
      if (enabled) {
        setWebSearchEnabled((current) => {
          // Policy already forbids it, or the user already had it on: either
          // way this call did not arm anything, so there is nothing to unwind.
          if (current || webSearchBlockedNoteRef.current) return current;
          webSearchArmedByResearchRef.current = true;
          return true;
        });
        return;
      }
      if (webSearchArmedByResearchRef.current) {
        webSearchArmedByResearchRef.current = false;
        setWebSearchEnabled(false);
      }
    },
    [],
  );
  // The user reaching for the Web search row themselves ends this arrangement:
  // from then on the control is theirs and Research must not take it back.
  const handleToggleWebSearch = useCallback((enabled: boolean) => {
    webSearchArmedByResearchRef.current = false;
    setWebSearchEnabled(enabled);
  }, []);

  const prevConvIdForArmedRef = useRef(conversationId);
  useEffect(() => {
    const prev = prevConvIdForArmedRef.current;
    prevConvIdForArmedRef.current = conversationId;
    if (prev !== undefined && prev !== conversationId) {
      webSearchArmedByResearchRef.current = false;
    }
  }, [conversationId]);

  // P3-171: how much research to do.
  //
  // There was NO depth control anywhere in the product: every research request,
  // including a one-fact lookup, was planned at "deep" and run against a
  // three-wave, fifty-query budget. The default stays 'deep' on purpose --
  // quietly making existing users' research shallower is not the fix; being
  // able to CHOOSE is. Remembered across sends because the same person tends to
  // want the same depth, and re-picking it every message is how a control stops
  // being used.
  const [showExperimental] = useShowExperimentalFeatures();
  const [researchDepth, setResearchDepthState] = useState<ResearchDepth>(() =>
    readResearchDepth(DEFAULT_RESEARCH_DEPTH),
  );
  const setResearchDepth = useCallback((depth: ResearchDepth) => {
    setResearchDepthState(depth);
    writeResearchDepth(depth);
  }, []);
  // Build mode routes the send through the agentic stack instead of a chat
  // completion. Kept local to the composer like the other modes.
  const [buildMode, setBuildMode] = useState(false);
  // Empty means a greenfield build. Deliberately not persisted: see
  // SendMetadata.repoRoot.
  const [repoRoot, setRepoRoot] = useState('');
  const [toolsEnabled, setToolsEnabled] = useState(() =>
    readCapability(CAP_CODE_EXEC_KEY, false),
  );
  const [stylePresetId, setStylePresetId] = useState(DEFAULT_STYLE_ID);

  // Mention autocomplete state
  const [mentionState, setMentionState] = useState<{
    active: boolean;
    query: string;
    triggerIndex: number;
    anchorRect: DOMRect | null;
  }>({ active: false, query: '', triggerIndex: -1, anchorRect: null });

  // ---------------------------------------------------------------------------
  // Draft auto-save: persist unsent text per conversation in localStorage
  // ---------------------------------------------------------------------------
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // ------------------------------------------------------------------------
  // FINISH.md P3-32 -- `lastSavedDraftRef` was written at seven sites and read
  // at none. It is not decoration: it is the record of what is IN STORAGE, and
  // two live defects existed precisely because nothing consulted it.
  //
  // THE DEFECT. Saving is debounced 500ms, and the cleanup below cleared the
  // timer and stopped -- with a `[]` dependency array, so it ran only on true
  // unmount and never when the conversation changed. Either way the text
  // typed inside that half second was dropped:
  //
  //   * a real unmount discarded it outright;
  //   * a conversation SWITCH discarded it because the restore effect
  //     immediately writes the incoming conversation's draft into the editor,
  //     which fires onTextUpdate, which calls saveDraft again -- and saveDraft
  //     replaces the pending timer. The outgoing conversation's last words
  //     were overwritten by the incoming conversation's first ones.
  //
  // Reachable without typing fast: recall your last message with ArrowUp and
  // click another chat, and the recalled text is gone from both.
  //
  // The fix needs one thing the component did not have: knowing what is
  // PENDING versus what is STORED. `lastSavedDraftRef` was already half of
  // that and nothing read it.
  // ------------------------------------------------------------------------
  /** The text currently persisted for this conversation. */
  const lastSavedDraftRef = useRef('');
  /** Text typed since the last write, still waiting on the debounce. */
  const pendingDraftRef = useRef<string | null>(null);

  /**
   * Abandon a scheduled write.
   *
   * Used wherever the draft is deliberately destroyed -- send, and the
   * `/imagine` hand-off -- so a timer armed before the clear cannot outlive it.
   */
  const cancelPendingDraft = useCallback(() => {
    if (draftTimerRef.current) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    pendingDraftRef.current = null;
  }, []);

  // Restore draft when conversation changes.
  //
  // P3-18: except when the conversation did not CHANGE — when it came into
  // existence. On a fresh page `conversationId` is undefined and the draft
  // lives in the nameless `rigrun:draft:new` slot; the first send creates a
  // conversation and this prop goes undefined -> "conv_...". That edge used to
  // fall through to the restore below, which looked up the new id's slot, found
  // it empty (nothing has ever written a draft for a conversation that is two
  // hundred milliseconds old) and called `editor.clear()`. Anything the user
  // had typed and not sent was erased from the screen, and the copy left in the
  // `new` slot belonged to no conversation anyone would open again.
  //
  // The clearest case is the suggestion chip: chat-layout.tsx sends the chip's
  // own text with `onSend(text)` and never touches the composer, so a user
  // midway through typing their real question who clicked a chip watched the
  // question vanish. The same edge is reachable from an ordinary first send —
  // anything typed while the create request is in flight goes the same way —
  // but the chip needs no race to hit it.
  //
  // So the two cases are separated. Acquiring an id is a RENAME: carry the
  // draft to the new key and leave the editor alone, because what is on screen
  // is already the right text. Changing conversations is a SWITCH, and keeps
  // the behaviour below unchanged.
  //
  // P0-1643 adds `editorReady` to the dependency list, and with it the
  // distinction between the two reasons this effect can now run:
  //
  //   the conversation CHANGED   a switch. Unchanged behaviour: whatever is
  //                              stored for the incoming conversation goes in,
  //                              and an empty slot CLEARS the editor, because
  //                              the outgoing conversation's words must not be
  //                              left sitting in the new one.
  //   the editor became READY    a late restore of the SAME conversation. It
  //                              may only FILL an empty editor. It must never
  //                              clear, because by definition nothing has
  //                              changed about which draft belongs here -- and
  //                              if the user has started typing, that is what
  //                              they are looking at.
  //
  // Collapsing those two would make a cold mount able to erase the very draft
  // this row exists to save.
  const hadConversationRef = useRef(!!conversationId);
  const restoredForRef = useRef<string | null | undefined>(undefined);
  const hasRestoredRef = useRef(false);
  useEffect(() => {
    const editor = editorRef.current;
    const hadConversation = hadConversationRef.current;
    hadConversationRef.current = !!conversationId;
    const sameConversation =
      hasRestoredRef.current && restoredForRef.current === conversationId;

    if (!hadConversation && conversationId) {
      // A debounced save aimed at the nameless key may still be pending.
      // Letting it land would refill the slot this is about to clear, and the
      // next new chat would open holding it.
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      // `editor` may be null here: TiptapEditor is created with
      // `immediatelyRender: false`, so on the first commit the handle does not
      // exist yet and every imperative call on it is a silent no-op.
      // adoptNewDraft falls back to the stored copy when the on-screen text
      // cannot be read, so the draft survives either way — and deliberately
      // nothing is written INTO the editor here, because a restore that no-ops
      // on a null handle never runs again and would look like this same bug.
      let onScreen: string | undefined;
      try {
        onScreen = editor?.getMarkdown();
      } catch { /* ignore */ }
      adoptNewDraft(conversationId, onScreen);
      lastSavedDraftRef.current = readDraft(conversationId);
      return;
    }

    // Not "if the ref is null" -- the ref is never null. The handle is
    // published on the first commit closing over a null editor, and every
    // method on it no-ops. `editorReady` is the only thing that knows.
    if (!editor || !editorReady) return;

    restoredForRef.current = conversationId;
    hasRestoredRef.current = true;

    try {
      const saved = readDraft(conversationId);
      if (saved && saved.trim()) {
        // The late-restore case may not overwrite what the user is looking at.
        if (sameConversation && !editor.isEmpty()) return;
        editor.setContent(saved);
        setHasContent(true);
        lastSavedDraftRef.current = saved;
      } else {
        // A late restore with nothing stored has nothing to say. Clearing here
        // would delete text the user typed while the editor was coming up.
        if (sameConversation) return;
        editor.clear();
        setHasContent(false);
        lastSavedDraftRef.current = '';
      }
    } catch { /* ignore */ }
    requestAnimationFrame(() => editor.focus());
  }, [conversationId, editorReady]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reload the draft when a stream ends.
  //
  // Pressing Stop discards any queued messages, and the cancel path writes that
  // text back into this conversation's draft rather than losing it. Without
  // this the recovered text would sit in storage unseen until the next
  // conversation switch, which reads like the text was simply thrown away.
  //
  // Only fires on the true -> false edge, and only into an EMPTY editor: if the
  // user has started typing something new, that is what they are looking at and
  // it must not be overwritten. The recovered text stays in storage for the
  // next opportunity rather than being dropped.
  const wasStreamingRef = useRef(isStreaming);
  useEffect(() => {
    const streamJustEnded = wasStreamingRef.current && !isStreaming;
    wasStreamingRef.current = isStreaming;
    if (!streamJustEnded) return;

    const editor = editorRef.current;
    if (!editor || !editor.isEmpty()) return;

    const saved = readDraft(conversationId);
    if (!saved.trim()) return;

    editor.setContent(saved);
    setHasContent(true);
    lastSavedDraftRef.current = saved;
  }, [isStreaming, conversationId]);

  // Save draft on text changes (debounced 500ms)
  const saveDraft = useCallback((text: string) => {
    // READER 1. Storage already holds this exact text, so there is nothing to
    // write -- and a scheduled write would only rewrite it. Typing a character
    // and deleting it again is the ordinary way to reach this.
    if (text === lastSavedDraftRef.current) {
      cancelPendingDraft();
      return;
    }
    pendingDraftRef.current = text;
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      pendingDraftRef.current = null;
      writeDraft(conversationId, text);
      lastSavedDraftRef.current = text;
    }, 500);
  }, [conversationId, cancelPendingDraft]);

  // Flush a pending draft on unmount AND on every conversation change.
  //
  // READER 2. The cleanup closes over the conversation this text was typed
  // into, and React runs it before the restore effect reads the next one, so
  // the flush lands under the OUTGOING id -- which is the whole point. The
  // deps were `[]` before, which is why a conversation SWITCH lost the last
  // half-second as surely as an unmount did.
  useEffect(() => {
    return () => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      const pending = pendingDraftRef.current;
      pendingDraftRef.current = null;
      // Compared against what is stored, not written unconditionally: a flush
      // that re-wrote already-saved text would undo a `clearDraft` that ran
      // between the two.
      if (pending !== null && pending !== lastSavedDraftRef.current) {
        writeDraft(conversationId, pending);
        lastSavedDraftRef.current = pending;
      }
    };
  }, [conversationId]);

  // ---------------------------------------------------------------------------
  // Input history: ArrowUp in empty editor recalls last sent message
  // ---------------------------------------------------------------------------
  const lastSentRef = useRef<string>('');

  const handleArrowUp = useCallback(() => {
    const editor = editorRef.current;
    if (!editor || !lastSentRef.current) return;
    editor.setContent(lastSentRef.current);
    setHasContent(true);
  }, []);

  const attachments = useAttachmentStore((s) => s.attachments);
  const addFiles = useAttachmentStore((s) => s.addFiles);
  const uploadAll = useAttachmentStore((s) => s.uploadAll);
  const clearAll = useAttachmentStore((s) => s.clearAll);
  const isUploading = useAttachmentStore((s) => s.isUploading);
  // FINISH.md P0-286. Read HERE rather than inside AttachmentPreviewStrip,
  // because the strip is mounted behind `hasAttachments` a few hundred lines
  // below — the state the error exists to explain is the state in which the
  // strip does not exist.
  const attachmentError = useAttachmentStore((s) => s.error);

  const { t } = useTranslation('chat');
  const {
    available: voiceAvailable,
    error: voiceError,
    reason: voiceReason,
  } = useVoiceAvailability();
  const updateConversation = useConversationStore((s) => s.updateConversation);
  const setPendingModel = useConversationStore((s) => s.setPendingModel);
  const pendingModel = useConversationStore((s) => s.pendingModel);

  const handleModelChange = useCallback(
    (modelId: string) => {
      // BB7: Remember the user's explicit model choice so the next new chat
      // keeps it instead of silently reverting to Auto.
      setPendingModel(modelId);
      if (conversationId) {
        updateConversation(conversationId, { model: modelId }).catch((e) => console.warn('Failed to update model:', e));
      }
    },
    [conversationId, updateConversation, setPendingModel],
  );

  // -------------------------------------------------------------------------
  // FINISH.md P0-1301 — ARMED AND ON SCREEN ARE ONE FACT, FOR IMAGE GEN TOO.
  //
  // MEASURED BEFORE THIS WAS WRITTEN. `imageGenEnabled` had four readers in
  // the whole repository and not one of them was behaviour: this file's badge,
  // `toggle-menu`'s checkbox, and the store's own declaration and reset. The
  // send path does not read it, the panel does not read it, `generateImages`
  // does not read it. It was a boolean that displayed itself — a mode costume
  // over a panel launcher — which is why the 2026-09-15 audit's P3-1023 could
  // measure "toggling Image Gen OFF removed the badge and left the full Image
  // Generator panel, all 25 controls, on screen". There was no mode to turn  // nist-count-exempt: widgets in a panel, not NIST controls -- see below.
  // off, so turning it off did nothing but hide its own badge.
  //
  // WHY THE MARKER IS ON THAT LINE AND NOT THIS ONE, AND WHY IT DOES NOT
  // REPEAT THE FIGURE. check-nist-counts.mjs strips "800-53" before matching,
  // so any "<number> controls" standing in prose reads as a published control
  // total -- and the audit sentence quoted above is counting WIDGETS in the
  // image-generation panel. The gate tests the line the number sits on and no
  // other, so the marker has to sit there; and this explanation may not
  // restate the number, or the sentence exempting the claim becomes a claim.
  // Both mistakes were made here in order, and each one kept the gate red.
  //
  // THIS IS THE ONE PLACE WAVE 57's CODE MODE PATTERN TRANSFERS. P0-1082 made
  // "armed" and "the panel is the occupant" one fact for Code Mode by
  // enforcing both directions between two booleans worth keeping. Here the
  // second boolean is worth nothing, so it is DERIVED instead: panel occupancy
  // is the truth and the flag follows it. `handleToggleImageGen` no longer
  // writes it and neither does `/imagine` — one fact, one writer.
  //
  // WHAT DERIVING BUYS BEYOND THE BADGE. `open()` can REFUSE (P0-1081, a busy
  // Code Mode run). The old order set the flag first and asked for the panel
  // second, so a refused open lit a badge over a panel that never appeared —
  // P0-1082's defect, reachable through a door nobody had looked at. Deriving
  // makes it unrepresentable rather than fixed.
  //
  // THE GALLERY IS DELIBERATELY NOT THE OCCUPANT THAT ARMS THIS. The ＋ menu
  // row is labelled "Image Gen" and its panel is the Image Generator; the
  // gallery is a viewer, and `imagegen-message-block` opens it when a user
  // clicks a picture inside a chat message. Counting it would tick the ＋
  // menu's checkbox because someone looked at an image, which is the same
  // class of lie in the other direction. Viewing the gallery therefore
  // un-ticks Image Gen, and the ＋ menu row puts it back.
  // -------------------------------------------------------------------------
  const imageGenEnabled = useImagegenStore((s) => s.imageGenEnabled);
  const imagegenPanelOpen = useContentPanelStore(
    (s) => s.isOpen && s.contentType === 'imagegen-prompt',
  );
  useEffect(() => {
    if (imageGenEnabled !== imagegenPanelOpen) {
      useImagegenStore.getState().setImageGenEnabled(imagegenPanelOpen);
    }
  }, [imageGenEnabled, imagegenPanelOpen]);

  useEffect(() => {
    if (!showExperimental && imageGenEnabled) {
      useImagegenStore.getState().setImageGenEnabled(false);
      if (useContentPanelStore.getState().contentType === 'imagegen-prompt') {
        useContentPanelStore.getState().close();
      }
    }
  }, [showExperimental, imageGenEnabled]);
  const handleToggleImageGen = useCallback((enabled: boolean) => {
    const panel = useContentPanelStore.getState();
    if (enabled) {
      panel.open('imagegen-prompt', {});
    } else if (panel.contentType === 'imagegen-prompt') {
      // Same shape as `handleToggleCodeMode` below, deliberately. Two toggles
      // in one menu with two teardown contracts is exactly what P3-1023
      // measured, and the fix is that there is one contract.
      panel.close();
    }
  }, []);

  // -------------------------------------------------------------------------
  // FINISH.md P0-1635 — DOES THE NEXT ENTER IN THIS BOX GENERATE AN IMAGE?
  //
  // Deliberately the same shape as `composerSubmitsToCodeMode` below, because
  // it is the same question. [[P0-1080]] settled it for this product: the
  // composer owns the input, the panel owns the parameters. Image Gen was the
  // one capability still answering it the other way, and the measured tell was
  // that arming Code Mode retargets this box's placeholder while arming Image
  // Gen did not -- it still read "How can I help you today?" over a panel
  // holding a second text box 750 px away.
  //
  // WHY THE PANEL'S FIELD IS NOT DELETED, unlike Code Mode's. Code Mode's
  // textarea had no job left once the composer took the task. This one does:
  // Enhance Prompt, a seed re-roll and a parameter tweak all edit a prompt that
  // already exists. So the field stays and becomes a VIEW of the same value
  // (`imagegenStore.promptDraft`) rather than a second, independent box.
  //
  // BUSY IS NOT ARMED, for the reason spelled out under Code Mode: the panel's
  // own `handleGenerate` refuses while a generation is running, and a composer
  // that cleared itself into that refusal would be a silent discard -- the exact
  // defect [[P0-1300]] was opened for. When a run is live this box says so and
  // keeps sending to the chat.
  // -------------------------------------------------------------------------
  const imagegenActiveStatus = useImagegenStore((s) =>
    s.activeGenerationId ? s.generations.get(s.activeGenerationId)?.status : undefined,
  );
  const imageGenBusy = imagegenActiveStatus === 'generating' || imagegenActiveStatus === 'pending';
  const composerSubmitsToImageGen = imageGenEnabled && !imageGenBusy;

  // M5: Tools is a standing preference ("Applies to every message"): keep
  // toolsStore hydrated from persisted localStorage on mount and whenever
  // Settings > Capabilities toggles Code Execution.
  useEffect(() => {
    useToolsStore.getState().setToolsEnabled(toolsEnabled);
  }, [toolsEnabled]);

  useEffect(() => {
    const onPrefChange = (e: Event) => {
      const detail = (e as CustomEvent<{ key?: string; value?: boolean }>).detail;
      if (detail?.key === CAP_CODE_EXEC_KEY && typeof detail.value === 'boolean') {
        setToolsEnabled(detail.value);
      }
    };
    window.addEventListener(CAPABILITY_PREF_EVENT, onPrefChange);
    return () => window.removeEventListener(CAPABILITY_PREF_EVENT, onPrefChange);
  }, []);

  // Sync tools toggle with the tools store and persist as a standing preference
  const handleToggleTools = useCallback((enabled: boolean) => {
    setToolsEnabled(enabled);
    writeCapability(CAP_CODE_EXEC_KEY, enabled);
    useToolsStore.getState().setToolsEnabled(enabled);
  }, []);

  // Code mode toggle — syncs with codeModeStore and opens content panel
  const codeModeActive = useCodeModeStore((s) => s.active);
  const codeModeState = useCodeModeStore((s) => s.state);
  const codeModeLoading = useCodeModeStore((s) => s.loading);
  /**
   * Does the next Enter in THIS box go to Code Mode? One question, one answer,
   * read by the send path, the placeholder and the badge — so the three cannot
   * disagree the way the audit found the badge, the focus and the panel doing.
   *
   * `codeModeIsBusy` is not redundant with `!codeModeAcceptsTask`: the submit
   * is in flight for a full planning round trip BEFORE the server's answer
   * moves `state` off Idle, and without this a second Enter in that window
   * submits the task twice.
   */
  const composerSubmitsToCodeMode =
    codeModeActive &&
    codeModeAcceptsTask(codeModeState) &&
    !codeModeIsBusy(codeModeState, codeModeLoading);
  const handleToggleCodeMode = useCallback((enabled: boolean) => {
    const store = useCodeModeStore.getState();
    store.toggle();
    if (enabled) {
      useContentPanelStore.getState().open('code-mode', null);
    } else {
      const panel = useContentPanelStore.getState();
      if (panel.contentType === 'code-mode') panel.close();
    }
  }, []);

  // -------------------------------------------------------------------------
  // FINISH.md P0-1082 — ARMED AND ON SCREEN ARE ONE FACT.
  //
  // The 2026-09-15 audit's P0-803 ends with the badge still present and lit —
  // `button[aria-label="Disable code mode"]` — over a panel that had been
  // evicted, i.e. a control asserting a state nobody verified. After P0-1080
  // that lie costs more than a wrong label: the badge is now the ONLY thing
  // telling the user their next Enter leaves the chat, so a badge whose panel
  // is gone is a silent change of where their typing goes.
  //
  // `handleToggleCodeMode` already enforces one direction (turning the mode off
  // closes the panel). This is the other direction, and having both is what
  // makes it one fact rather than two that happen to agree. Nothing is lost by
  // disarming: P0-1081 already refuses to take the panel while a run is live,
  // so this only ever fires on an IDLE Code Mode, whose only content — the
  // typed task — now lives in the composer's own persisted draft.
  //
  // It cannot loop: a failed `toggle` leaves both deps unchanged, so the effect
  // does not re-run.
  // -------------------------------------------------------------------------
  const codeModePanelOpen = useContentPanelStore(
    (s) => s.isOpen && s.contentType === 'code-mode',
  );
  // `codeModeLoading` is LOAD-BEARING, not defensive. `handleToggleCodeMode`
  // calls `store.toggle()` and `panel.close()` in the same tick, and `toggle`
  // sets `loading: true` synchronously while `active` does not change until the
  // server answers. So the very next render of a user turning code mode OFF is
  // {active: true, panel: closed} — indistinguishable from an eviction — and
  // without this guard the effect fires a SECOND toggle that turns code mode
  // back on over a panel that is gone. That is the defect this effect exists to
  // prevent, re-created by the effect itself. Measured, not assumed: see the
  // "turning code mode off does not turn it back on" case in
  // `p0-1082-the-badge-cannot-outlive-the-panel.test.tsx`.
  useEffect(() => {
    if (!codeModeActive || codeModePanelOpen || codeModeLoading) return;
    void useCodeModeStore.getState().toggle();
  }, [codeModeActive, codeModePanelOpen, codeModeLoading]);

  // -------------------------------------------------------------------------
  // Web search egress (FINISH.md P0-94 / P3-64 / P3-134)
  //
  // `webSearchEnabled` is what the user's control says. `wsPolicy.effective`
  // is what will actually happen, and it is the only one of the two that this
  // component is allowed to display or send. The CUI footer sits four elements
  // below this line promising "Stays on this device — never sent to the
  // cloud"; a globe that stays lit under that sentence is the footer being
  // half true.
  // -------------------------------------------------------------------------
  const activeClassification = useConversationStore(
    (s) => s.activeConversation?.classification,
  );
  const airGapped = useAirGapped();
  const wsPolicy = webSearchPolicy({
    requested: webSearchEnabled,
    classification: activeClassification,
    airGapped,
  });
  const marking = (activeClassification ?? '').toUpperCase();
  /** The full sentence: shown in the + menu, and as the pill's tooltip. */
  const webSearchBlockedNote =
    wsPolicy.blockedBy === ROUTING_REASON.CLASSIFICATION
      ? t('webSearch.blockedByClassification', { classification: marking })
      : wsPolicy.blockedBy === ROUTING_REASON.PARANOID
        ? t('webSearch.blockedByAirGap')
        : null;
  // P0-1638. The Research coupling is declared above this derivation and reads
  // it through a ref; this is the one writer of that ref.
  useEffect(() => {
    webSearchBlockedNoteRef.current = webSearchBlockedNote;
  }, [webSearchBlockedNote]);
  useEffect(() => {
    if (webSearchBlockedNote && researchMode) {
      handleToggleResearch(false);
    }
  }, [webSearchBlockedNote, researchMode, handleToggleResearch]);
  /** The pill label. Carries the REASON, not just the fact — a strikethrough
   *  that does not say why is a control the user cannot act on. */
  const webSearchBlockedLabel =
    wsPolicy.blockedBy === ROUTING_REASON.CLASSIFICATION
      ? t('webSearch.blockedBadgeClassification', { classification: marking })
      : wsPolicy.blockedBy === ROUTING_REASON.PARANOID
        ? t('webSearch.blockedBadgeAirGap')
        : null;

  // FINISH.md P0-1642. Whether the pill's claim is still one the product can
  // make. `lastWebSearchStatus` is what the SERVER said happened to the last
  // turn that asked for a search; null means no turn has, and an unmeasured
  // capability is not a failed one.
  const webSearchRetracted = webSearchPillIsRetracted(lastWebSearchStatus);

  // -------------------------------------------------------------------------
  // Agentic build gate (INFERENCE-DISCOVERY-DESIGN.md §4)
  //
  // Agentic build needs THREE DISTINCT models: a coder, a verifier that did
  // not write the code, and a breaker that attacks it. The product never said
  // so — the row was an ordinary checkbox — so a user with one local model met
  // it as a feature that turned on and mysteriously did nothing, and had no way
  // to find out why. Meanwhile a user with three models on their own tailnet
  // had no path to them at all.
  //
  // Three states, and UNKNOWN is not one of the yesses:
  //   probe in flight → say so; it is neither a yes nor a no
  //   no verdict yet  → NOT offered. A capability is proven by a completed
  //                     round-trip or it is not offered (§2), and this is the
  //                     rule that stops the A/B-panel shape (P3-127) recurring.
  //   verdict, short  → say how many are missing and name the remedy
  //
  // The note names a REMEDY rather than only a fault, because a disabled
  // control that does not say what would enable it is a dead end. Cloud is a
  // real answer here — each role can be a different cloud model — but it is
  // never selected by this control, only pointed at (P0-105).
  // -------------------------------------------------------------------------
  const agenticGate = useBuildRunStore((s) => s.agenticGate);
  const agenticGateChecking = useBuildRunStore((s) => s.agenticGateChecking);
  // -------------------------------------------------------------------------
  // FINISH.md P0-407. This read `agenticGate.ready`, which meant "three
  // distinct models answered" -- one of the feature's TWO dependencies. So the
  // control enabled itself on a machine with no architect and the next click
  // returned 412, with the server's explanation discarded on the way out
  // ([[P0-403]]). It now derives the verdict from the dependency list the gate
  // carries, and names the dependency that is actually short: sending someone
  // to find a second model when what they need is a planning model is a
  // correct-looking sentence about the wrong thing.
  // -------------------------------------------------------------------------
  const agenticReady = gateIsReady(agenticGate);
  const architectDep = agenticGate?.dependencies?.find((d) => d.name === 'architect');
  const buildBlockedNote = agenticGateChecking
    ? t('build.gateChecking')
    : !agenticGate
      ? t('build.gateUnknown')
      : agenticReady
        ? null
        /*
          P0-1047 -- a dependency we KNOW is missing outranks one we did not
          read.

          This asked `gateCouldNotCheck` first, which is true whenever ANY
          dependency is unknown. With the fast path above, the models
          dependency comes back `unknown` with detail "not checked" -- honest,
          because no probe ran -- while the architect comes back definitively
          `missing`. Asking the unknown question first would have turned the
          product's best refusal ("Needs a planning model for the architect.
          Settings → Agentic → Architect, and RigRun sets it up from there")
          into "could not check", which names no remedy at all.

          The rule is the same one `remediesForDependencies` follows on the
          server: an unsatisfied dependency with a known remedy is worth saying;
          an unknown one contributes nothing, because there is no honest fix to
          name for a state nobody read.
        */
        : architectDep?.state === 'missing'
          ? t('build.gateNoArchitect')
          : gateCouldNotCheck(agenticGate)
            ? t('build.gateUnknownDependency')
            : t('build.gateShort', {
                required: agenticGate.required,
                distinct: agenticGate.distinct,
              });

  const hasAttachments = attachments.length > 0;
  const allReady = attachments.every((a) => a.status === 'ready');

  // ---------------------------------------------------------------------------
  // FINISH.md P3-72 (4) — wait for the magic-byte gate before sending.
  //
  // Resolves true when every pending attachment has a signature verdict, or
  // false if the wait ran out, in which case the send is abandoned rather than
  // proceeding on an unchecked file. Polls the store rather than subscribing
  // because addFiles' verification is a detached promise with no handle to
  // await -- this is the seam that exists, not the one I would design.
  // ---------------------------------------------------------------------------
  const waitForSignatureChecks = useCallback(async (): Promise<boolean> => {
    const DEADLINE_MS = 5000;
    const POLL_MS = 25;
    const started = Date.now();

    const outstanding = () =>
      useAttachmentStore
        .getState()
        .attachments.some((a) => a.status === 'pending' && a.signatureChecked !== true);

    while (outstanding()) {
      if (Date.now() - started > DEADLINE_MS) return false;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    return true;
  }, []);
  // Polish wave 4: do NOT disable the Send button while streaming. The
  // SendMessageContext queues messages submitted during a stream and
  // auto-fires them when the current one completes; blocking submit
  // strands the user's intent (Claude.ai-style queue).
  const canSend =
    (hasContent || hasAttachments) && !disabled && !isUploading;

  // Vision model warning: detect image attachments + non-vision model
  const hasImageAttachments = attachments.some((a) => a.mimeType.startsWith('image/'));
  const storeLocalModels = useModelStore((s) => s.localModels);
  const storeCloudModels = useModelStore((s) => s.cloudModels);
  // FINISH.md P0-355 / P0-431 — THE COMPOSER ASSERTED A CAPABILITY IT HAS NO
  // WAY TO KNOW, IN BOTH DIRECTIONS.
  //
  // This was a boolean, and both of its unknowns were answered with a literal:
  //
  //   'auto'                 -> return true   "Auto may route to a vision model"
  //   option not found / no
  //   visionCapable field    -> ?? false
  //
  // MAY is not DOES. 'auto' is resolved by the SERVER, to
  // backend.GetDefaultModel(), and nothing the renderer holds names that model
  // — the model store fetches /models/local, never /v1/models, which is the
  // one route that reports the resolved default. So `true` was a guess that
  // happens to be right on a vision-capable default and wrong on a text-only
  // one, and P3-494's synthesis named it: a value that was never measured
  // reaching a screen as though it had been.
  //
  // The `?? false` half is the same defect with the opposite sign. A
  // conversation pinned to a model that is no longer installed, or a cloud
  // model the user has un-favourited, finds no option — and the composer then
  // told the user that model CANNOT read images, which it does not know
  // either.
  //
  // Three states, and unknown is one of them (P3-297). The warning is a claim
  // about a model, so it is made only when the model is known and known to be
  // text-only.
  const currentModelVisionCapable: VisionCapability = React.useMemo(() => {
    const effectiveModel = conversationId ? conversationModel : pendingModel;
    return visionCapabilityOf(effectiveModel, useModelStore.getState().getModelOptions());
  }, [conversationId, conversationModel, pendingModel, storeLocalModels, storeCloudModels]);
  const showVisionWarning = hasImageAttachments && currentModelVisionCapable === false;

  // Voice transcription handler
  const handleTranscription = useCallback((text: string) => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.insertText(text);
    requestAnimationFrame(() => editor.focus());
  }, []);

  // ---------------------------------------------------------------------------
  // Research follow-up questions (FINISH.md P3-88)
  //
  // The research panel renders clickable follow-up questions and dispatches
  // `rigrun:research-followup` for "the ChatInput to listen for". That
  // listener was never written: a repo-wide grep found the dispatch, an e2e
  // spec that installs its OWN listener to observe the dispatch, and nothing
  // else. So the buttons hover-animated and did nothing, in dev and packaged
  // alike, and the e2e test passed because the test supplied the half the
  // product was missing.
  //
  // This is THE composer -- one instance for the life of the view (see the
  // slot comment in chat-layout.tsx) -- so exactly one listener is live.
  //
  // It fills and arms rather than sending. A follow-up arrives from a panel
  // that sits beside the composer, not over it, so the filled composer is
  // visible; and a research send is an expensive multi-search run that a
  // single stray click should not launch. Research mode is switched back on
  // because the question came out of a research report and is meant to be
  // answered the same way -- an armed composer the user presses Enter on.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const handler = (e: Event) => {
      const question = (e as CustomEvent<{ question?: string }>).detail?.question?.trim();
      if (!question) return;
      const editor = editorRef.current;
      if (!editor) return;
      editor.setContent(question);
      setHasContent(true);
      setResearchMode(true);
      requestAnimationFrame(() => editor.focus());
    };
    window.addEventListener('rigrun:research-followup', handler);
    return () => window.removeEventListener('rigrun:research-followup', handler);
  }, []);

  // Send handler
  const handleSend = useCallback(async () => {
    const editor = editorRef.current;
    if (!canSend || !editor) return;

    // -----------------------------------------------------------------------
    // FINISH.md P0-1080 — ONE COMPOSER. THIS IS THE FLAGSHIP INSTANCE OF WAVE
    // 56's FINDING, AND THE FIX IS A DELETION, NOT A LABEL.
    //
    // The 2026-09-15 judgement audit measured two live text inputs of the same
    // width 450 px apart — main composer 366 px, Code Mode's own textarea
    // 367 px — and found that "the wrong one is the one that works": the chat
    // box held focus, had the send arrow, and wore the lit `</> Code` badge.
    // The auditor typed the Code Mode panel's OWN suggested example into the
    // badged box, and it went to the chat while the panel three inches away
    // kept asking for the task it had just been given. Its note: "`useSendMessage
    // .ts` contains ZERO references to code mode; the send path does not know
    // the badge exists."
    //
    // Every gate in this repository called that green, because each one checks
    // that a control EXISTS. Two of them exist. That is the defect.
    //
    // THIS BLOCK IS WHAT THE BADGE WAS ALREADY CLAIMING. Build and Research
    // already take over the send — they add `metadata.buildMode` /
    // `metadata.researchMode` below and the one composer means something
    // different. Code Mode is the same shape with a different destination: it
    // is an HTTP command rather than a chat turn, so it returns here instead of
    // reaching `onSend`. The panel's textarea is DELETED in the same change; a
    // send path that honours the badge while a second box still exists would
    // be three front doors, not one.
    //
    // It is deliberately ahead of `/imagine` and of the attachment upload:
    // arming Code Mode is a standing statement about where this box sends, and
    // a statement that holds only for messages that are not commands and carry
    // no files is not a statement a user can rely on.
    // -----------------------------------------------------------------------
    if (composerSubmitsToCodeMode) {
      if (hasAttachments) {
        // Same surface the signature-check refusal below uses — the strip
        // under the composer is where the user is already looking.
        useAttachmentStore.getState().setError(t('codeMode.noAttachments'));
        return;
      }
      const task = editor.getMarkdown().trim();
      if (!task) return;
      lastSentRef.current = task;
      void useCodeModeStore.getState().submitTask(task);
      editor.clear();
      setHasContent(false);
      cancelPendingDraft();
      clearDraft(conversationId);
      lastSavedDraftRef.current = '';
      requestAnimationFrame(() => editor.focus());
      return;
    }

    // -----------------------------------------------------------------------
    // FINISH.md P3-72 (4). The magic-byte check runs detached from the add,
    // and nothing here waited for it: pressing Enter straight after picking a
    // file uploaded that file while the gate was still reading its header.
    // The gate then removed the attachment AFTER it had already been sent.
    //
    // Waiting is cheap -- it is a 16-byte read of a local file -- and it is
    // the only way the gate is actually a gate rather than a cleanup.
    // -----------------------------------------------------------------------
    if (hasAttachments) {
      const settled = await waitForSignatureChecks();
      if (!settled) {
        // Abandoning the send silently would be the defect this whole row is
        // about, one layer down. The strip below the composer renders
        // attachmentStore.error, so this is where the user is already looking.
        useAttachmentStore.getState().setError(
          'Still checking an attached file. The message was not sent — try again in a moment, or remove the attachment.',
        );
        return;
      }
    }

    // Upload pending attachments first
    if (hasAttachments && !allReady) {
      await uploadAll();
      const store = useAttachmentStore.getState();
      const failed = store.attachments.filter((a) => a.status === 'failed');
      if (failed.length > 0) {
        // FINISH.md P3-208. This was `if (!allUploaded) return; // some failed`:
        // no toast, no banner, no reason, and the Send button stays enabled and
        // teal -- so an upload that failed for any reason other than size was a
        // dead button and nothing else. Which is the exact defect [[P3-83]] was
        // opened for, surviving in the half of it nobody had closed.
        //
        // The reason comes off the item rather than being invented here: the
        // store caught it and now keeps it.
        const names = failed.map((a) => a.name).join(', ');
        const reason = failed.find((a) => a.failureReason)?.failureReason;
        store.setError(
          t('attachments.uploadFailed', { names }) + (reason ? ` (${reason})` : ''),
        );
        return;
      }
    }

    const text = editor.getMarkdown().trim();

    // -----------------------------------------------------------------------
    // FINISH.md P0-1300 — `/imagine` IS A COURIER, SO IT HAS TO DELIVER.
    //
    // Image generation is NOT the Code Mode shape and this is not the Code
    // Mode fix. Code Mode had two boxes that both submitted; image generation
    // has exactly one — `handleGenerate` in the panel — and `useSendMessage`
    // never generates an image. So there is no second front door to delete
    // here, and pulling the panel's prompt box into this composer would have
    // to drag nine parameters (sampler, steps, CFG, seed, size, batch, model,
    // provider, negative prompt) with it and would BUILD the second front door
    // rather than remove one. `/imagine` is the keyboard route into the single
    // front door, and the only thing wrong with it was that it dropped what it
    // was carrying.
    //
    // THREE MEASURED DEFECTS, ALL OF THEM "THE TYPED TEXT GOES NOWHERE":
    //
    //  1. Delivery was silently dropped when the Image Generator was ALREADY
    //     the occupant. The panel seeds its prompt with
    //     `useState(data?.prefillPrompt ?? '')` and `content-panel.tsx` gives
    //     it no `key`, so a second `open('imagegen-prompt', …)` changed
    //     `contentData` and changed nothing on screen. The composer had
    //     already cleared. The fixing half is in `imagegen-prompt-panel.tsx`.
    //
    //  2. A REFUSED open still cleared the composer. `open()` refuses while a
    //     Code Mode run is live (P0-1081) and answers with a toast; the text
    //     went with it. The store is read back below rather than trusted —
    //     assert what the call DID, not that it was made — and on a refusal
    //     the words stay in the box the user can see.
    //
    //  3. A bare `/imagine` was sent to the model as a chat message, because
    //     the old guard required a trailing space AND a non-empty remainder.
    //     A command that silently becomes a prompt is the same defect one
    //     layer down; it opens the panel empty instead.
    //
    // The `setImageGenEnabled(true)` that used to sit here is GONE, not moved:
    // P0-1301 above derives the badge from panel occupancy, so opening the
    // panel IS the arming and a second statement of it could only disagree.
    // -----------------------------------------------------------------------
    if (text === '/imagine' || text.startsWith('/imagine ')) {
      const imaginePrompt = text.slice('/imagine'.length).trim();
      const panel = useContentPanelStore.getState();
      panel.open(
        'imagegen-prompt',
        imaginePrompt ? { prefillPrompt: imaginePrompt } : {},
      );
      if (useContentPanelStore.getState().contentType !== 'imagegen-prompt') {
        // Refused. `open()` has already said why on the toast surface; the
        // one thing this path must not do is throw away the words as well.
        return;
      }
      editor.clear();
      setHasContent(false);
      // `editor.clear()` above already re-armed the debounce with the empty
      // string, which would remove the key a second time. Dropping it is one
      // less write and one less timer; it is NOT load-bearing, and this
      // comment says so rather than implying a bug that was verified not to
      // exist (the clear fires onTextUpdate, so the sent text cannot come
      // back).
      cancelPendingDraft();
      clearDraft(conversationId);
      lastSavedDraftRef.current = '';
      requestAnimationFrame(() => editor.focus());
      return;
    }

    // -----------------------------------------------------------------------
    // FINISH.md P0-1635 — IMAGE GEN, THROUGH THE SAME FRONT DOOR.
    //
    // WHY THIS IS BELOW `/imagine` AND CODE MODE IS ABOVE IT, which looks
    // inconsistent and is not. Code Mode is a DIFFERENT DESTINATION, so a
    // statement about where this box sends that stopped holding for messages
    // beginning with a slash would not be a statement a user could rely on.
    // `/imagine` and this branch are the SAME destination -- both reach the
    // Image Generator -- so the command is a refinement of the mode, not a
    // competitor to it, and the two mean different things on purpose:
    //
    //     plain text + Enter      generate, now, with the panel's parameters
    //     /imagine text + Enter   load the prompt into the panel, do not run
    //
    // THIS ORDERING IS NOT A PREFERENCE, IT IS A DEFECT THIS LANE INTRODUCED
    // AND AN EXISTING TEST CAUGHT. With the branch above `/imagine`, typing
    // "/imagine a blue whale" stored the prompt as the literal string
    // "/imagine a blue whale" -- the slash leaked into the prompt and
    // [[P0-1300]]'s delivery contract was silently replaced by this one.
    // `p0-1300-imagine-delivers-or-keeps-the-words` failed on exactly that, and
    // it is wave 32's lesson arriving again: two changes at opposite ends of
    // one path, each correct alone.
    //
    // The text is handed to the store, which bumps a sequence the panel is
    // watching; the panel then generates with the parameters it already holds.
    // Nothing about sampler, steps, CFG, size or the negative prompt travels
    // through here, which is exactly the separation [[P0-1300]] was protecting
    // when it refused to drag nine parameters into this composer.
    // -----------------------------------------------------------------------
    if (composerSubmitsToImageGen) {
      if (hasAttachments) {
        useAttachmentStore.getState().setError(t('imagegen.noAttachments'));
        return;
      }
      // `text` rather than a second `getMarkdown()`: one read of the editor per
      // send, so the branch cannot act on a different string from the one the
      // `/imagine` guard above just judged.
      if (!text) return;
      lastSentRef.current = text;
      useImagegenStore.getState().submitFromComposer(text);
      editor.clear();
      setHasContent(false);
      cancelPendingDraft();
      clearDraft(conversationId);
      lastSavedDraftRef.current = '';
      requestAnimationFrame(() => editor.focus());
      return;
    }

    const readyAttachments = useAttachmentStore
      .getState()
      .attachments.filter((a) => a.serverFileId);
    const fileIds = readyAttachments.map((a) => a.serverFileId!);

    // Build metadata from toggle menu state
    const metadata: SendMetadata = {};
    // `wsPolicy.effective`, not `webSearchEnabled`: the request body is the
    // thing the S2 audit captured on the wire, so it has to agree with what
    // the composer just told the user. The server gate still refuses
    // independently — this only ever subtracts.
    if (wsPolicy.effective) metadata.webSearch = true;
    if (researchMode && !wsPolicy.blockedBy) {
      metadata.researchMode = true;
      // Sent on every research send, including the default, so the request on
      // the wire states the depth it ran at rather than leaving it implied.
      metadata.researchDepth = researchDepth;
    }
    // What will HAPPEN, not what is stored. Same rule as wsPolicy.effective
    // three lines up: buildMode can have been switched on while a rig was
    // reachable and the rig can go down afterwards, and sending buildMode into
    // a stack that cannot form three independent roles starts a run that
    // silently checks its own work.
    const buildEffective = buildMode && !buildBlockedNote;
    if (buildEffective) metadata.buildMode = true;
    if (buildEffective && repoRoot.trim()) metadata.repoRoot = repoRoot.trim();
    if (toolsEnabled) metadata.toolsEnabled = true;
    if (stylePresetId !== DEFAULT_STYLE_ID) metadata.stylePreset = stylePresetId;

    // Include attachment display info for rendering in message bubbles
    if (readyAttachments.length > 0) {
      metadata.attachments = readyAttachments.map((a): AttachmentInfo => ({
        fileId: a.serverFileId!,
        name: a.name,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
      }));
    }

    // Save to input history before sending
    if (text) lastSentRef.current = text;

    onSend(
      text,
      fileIds.length > 0 ? fileIds : undefined,
      Object.keys(metadata).length > 0 ? metadata : undefined,
    );
    // S2: Research switches off once the run it was turned on for is submitted
    // (and unwinds Web search if Research was what armed it).
    if (metadata.researchMode) {
      handleToggleResearch(false);
    }
    editor.clear();
    setHasContent(false);
    clearAll();

    // Same as the /imagine path above: the clear has already re-armed the
    // debounce with '', so this only drops a redundant write. It also stops
    // the unmount flush from having a stale pending value to consider.
    cancelPendingDraft();
    clearDraft(conversationId);
    lastSavedDraftRef.current = '';

    requestAnimationFrame(() => editor.focus());
    // buildMode and repoRoot belong here for the same reason the others do, and
    // repoRoot is the one that actually breaks without it: typing the goal
    // recreates this callback (canSend flips), typing the PATH afterwards does
    // not, so a send would carry the empty string it closed over and the build
    // would silently run greenfield against a user who named a repository.
    // researchDepth for the same reason as repoRoot: switching depth does not
    // flip canSend, so a stale closure would send the previous depth.
    // buildBlockedNote for the same reason again: the gate can flip to blocked
    // while the composer sits open, and a stale closure would send buildMode
    // into a stack that can no longer form three independent roles.
    // composerSubmitsToCodeMode belongs here for the same reason buildMode
    // does, and it is the one whose staleness is worst: the mode can be armed
    // or the run can leave Idle while the composer sits open, and a stale
    // closure would send a coding task to the chat — which is the exact defect
    // P0-1080 above is about.
  }, [canSend, hasAttachments, allReady, uploadAll, onSend, clearAll, wsPolicy.effective, wsPolicy.blockedBy, researchMode, researchDepth, handleToggleResearch, buildMode, buildBlockedNote, repoRoot, toolsEnabled, stylePresetId, conversationId, cancelPendingDraft, waitForSignatureChecks, composerSubmitsToCodeMode, composerSubmitsToImageGen, t]);

  // Track active formats for toolbar highlighting
  const handleSelectionUpdate = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;

    const formats = new Set<string>();
    if (editor.isActive('bold')) formats.add('bold');
    if (editor.isActive('italic')) formats.add('italic');
    if (editor.isActive('underline')) formats.add('underline');
    if (editor.isActive('code')) formats.add('code');
    if (editor.isActive('link')) formats.add('link');
    if (editor.isActive('heading')) formats.add('heading');
    if (editor.isActive('bulletList')) formats.add('list');
    setActiveFormats(formats);
  }, []);

  // Mention detection on text update + draft saving
  const handleTextUpdate = useCallback(
    (_text: string) => {
      const editor = editorRef.current;
      if (!editor) return;

      // Auto-save draft
      saveDraft(_text);

      const textBeforeCursor = editor.getTextBeforeCursor();
      const atIndex = textBeforeCursor.lastIndexOf('@');

      if (atIndex >= 0) {
        const charBefore = atIndex > 0 ? textBeforeCursor[atIndex - 1] : ' ';
        const query = textBeforeCursor.slice(atIndex + 1);
        // Only trigger if @ is at start or preceded by whitespace, and query has no spaces
        if (
          (charBefore === ' ' || charBefore === '\n' || atIndex === 0) &&
          !query.includes(' ')
        ) {
          const editorEl = document.querySelector('.tiptap-editor');
          const rect = editorEl?.getBoundingClientRect();
          const anchorRect = rect
            ? new DOMRect(rect.left + 16, rect.top, 0, 0)
            : null;
          setMentionState({
            active: true,
            query,
            triggerIndex: atIndex,
            anchorRect,
          });
          return;
        }
      }

      // Dismiss mention if no valid trigger
      if (mentionState.active) {
        setMentionState({
          active: false,
          query: '',
          triggerIndex: -1,
          anchorRect: null,
        });
      }
    },
    [mentionState.active, saveDraft],
  );

  // Handle mention template selection
  const handleMentionSelect = useCallback(
    (template: SystemPromptTemplate) => {
      const editor = editorRef.current;
      if (!editor) return;

      // Replace @query with @templateName
      const charsToReplace = 1 + mentionState.query.length; // @ + query
      editor.replaceBeforeCursor(charsToReplace, `@${template.name} `);

      setMentionState({
        active: false,
        query: '',
        triggerIndex: -1,
        anchorRect: null,
      });
    },
    [mentionState.query],
  );

  const handleMentionDismiss = useCallback(() => {
    setMentionState({
      active: false,
      query: '',
      triggerIndex: -1,
      anchorRect: null,
    });
  }, []);

  // Toggle menu
  const handleToggleMenuOpen = useCallback(() => {
    setShowToggleMenu((prev) => {
      // Opening the menu is the moment the Build row has to be honest, so the
      // probe is kicked off here and NOT awaited. It issues a real completion
      // against every model it can find — tens of seconds on a cold 30B — and
      // blocking the menu on that would be its own defect. The store caches
      // the verdict for GATE_FRESH_MS, so this is a no-op on most opens; until
      // one lands the row reads "checking", which is neither a yes nor a no.
      // P0-1047: `fast` -- a dropdown menu is a seconds-long interaction and
      // the full sweep budgets ninety of them. When the architect alone
      // already settles the verdict the server answers immediately; otherwise
      // this is the same call it always was.
      if (!prev) void useBuildRunStore.getState().refreshAgenticGate(false, true);
      return !prev;
    });
  }, []);

  const handleToggleMenuClose = useCallback(() => {
    setShowToggleMenu(false);
  }, []);

  // File picker (now triggered from ToggleMenu)
  const handleAttachClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (!files || files.length === 0) return;

      const fileList: File[] = [];
      for (let i = 0; i < files.length; i++) {
        fileList.push(files[i]);
      }
      addFiles(fileList);

      // Reset input so the same file can be picked again
      e.target.value = '';
    },
    [addFiles],
  );

  // File paste from Tiptap editor
  const handleFilePaste = useCallback(
    (files: File[]) => {
      addFiles(files);
    },
    [addFiles],
  );

  // FINISH.md P0-286. The banner now survives an empty attachment list, so it
  // needs its own way out: with nothing attached, neither `removeAttachment`
  // nor `clearAll` — the two actions that used to clear `error` — can be
  // reached, and the banner would sit above the composer until the user
  // happened to attach something else.
  //
  // FINISH.md P0-292. This used to poke `setState` from outside and said so:
  // "a first-class dismissError() belongs in the store". It does, and it is
  // there now, along with setError for the three message sites above.
  const handleDismissAttachmentError = useCallback(() => {
    useAttachmentStore.getState().dismissError();
  }, []);

  return (
    <div
      className={`relative px-2 sm:px-4 py-2 sm:py-3 ${isEmpty ? 'w-full max-w-[var(--chat-measure)]' : 'shrink-0 border-t'}`}
      style={isEmpty ? {} : { borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-primary)' }}
      data-testid="rich-input-container"
    >
      <div className={isEmpty ? '' : 'mx-auto max-w-[var(--chat-measure)]'}>
        {/* Attachment error (FINISH.md P0-286).

            OUTSIDE the `hasAttachments` gate on the next line, and that is the
            entire fix: a rejected attachment produces an error and NO
            attachment, so a banner mounted behind that gate can never be the
            one the user needs. It used to live inside
            attachment-preview-strip.tsx, below that file's own
            `attachments.length === 0` early return — two guards on the same
            data, either of which alone was enough to hide it. */}
        {attachmentError && (
          <div
            className="mb-2 flex items-start gap-2 rounded-lg px-3 py-2 text-xs"
            style={{
              backgroundColor: 'rgba(239, 83, 80, 0.1)',
              border: '1px solid rgba(239, 83, 80, 0.3)',
              color: 'var(--c-danger)',
            }}
            role="alert"
            data-testid="attachment-error"
          >
            <span className="flex-1 whitespace-pre-line">{attachmentError}</span>
            <button
              type="button"
              className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium underline focus-visible:outline-none"
              style={{ color: 'var(--c-danger)' }}
              onClick={handleDismissAttachmentError}
              aria-label={t('attachments.errorDismissLabel')}
              data-testid="attachment-error-dismiss"
            >
              {t('attachments.errorDismiss')}
            </button>
          </div>
        )}

        {/* Attachment preview strip */}
        {hasAttachments && <AttachmentPreviewStrip />}

        {/* Vision model warning */}
        {showVisionWarning && (
          <div
            className="mb-2 rounded-lg px-3 py-2 text-xs"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-warning) 10%, transparent)',
              color: 'var(--c-warning)',
            }}
            role="status"
          >
            The selected model can&apos;t read images, so this message will be
            refused rather than answered about pictures nobody looked at. Switch
            to a vision model (e.g. Gemma&nbsp;3 4B / 12B / 27B) in the model
            selector, or install one from Settings&nbsp;→&nbsp;Models.
          </div>
        )}

        {/* Input row */}
        <div className="flex items-end gap-2">
          {/* Toggle menu (+) button */}
          <button
            ref={toggleButtonRef}
            type="button"
            className="btn-press flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{
              backgroundColor: showToggleMenu ? 'var(--c-bg-hover)' : 'var(--c-bg-surface)',
              color: showToggleMenu ? 'var(--c-accent)' : 'var(--c-text-secondary)',
            }}
            onClick={handleToggleMenuOpen}
            disabled={disabled || isStreaming}
            aria-label="Input options"
            aria-expanded={showToggleMenu}
            aria-haspopup="menu"
            data-testid="toggle-menu-button"
            onMouseEnter={(e) => {
              if (!showToggleMenu) {
                e.currentTarget.style.color = 'var(--c-text-primary)';
                e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
              }
            }}
            onMouseLeave={(e) => {
              if (!showToggleMenu) {
                e.currentTarget.style.color = 'var(--c-text-secondary)';
                e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
              }
            }}
          >
            <svg
              className={`h-5 w-5 transition-transform duration-150 ${showToggleMenu ? 'rotate-45' : ''}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 4v16m8-8H4"
              />
            </svg>
          </button>

          {/* Voice input button (only when Whisper is available and experimental features are shown) */}
          {showExperimental && voiceAvailable && (
            <VoiceInputButton
              onTranscription={handleTranscription}
              disabled={disabled || isStreaming}
            />
          )}

          {/* TWO reasons to render an inert microphone instead of none, and
              they are different facts.

              P3-16: whisper health could not be DETERMINED — the health
              request failed, so we do not know whether this backend can
              transcribe. That is not the same as knowing it cannot, and it is
              not shown as an absent microphone: a silently missing control is
              precisely how the original contract mismatch stayed invisible for
              the life of the feature.

              P3-479: voice was switched ON and cannot run — the backend says
              `whisper.status: "disabled"` WITH a reason naming what is
              missing. Before voice had a switch this state did not exist, and
              rendering it as nothing would mean a user who just enabled voice
              in Settings sees exactly what a user who never touched it sees.

              A backend that answers and reports no whisper AND no reason still
              renders nothing here, because that answer is definite and nobody
              asked for anything. */}
          {showExperimental && (voiceError || (!voiceAvailable && voiceReason)) && (
            <VoiceUnavailableIndicator reason={voiceError ?? voiceReason ?? ''} known={!voiceError} />
          )}

          {/* Hidden file input */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={FILE_ACCEPT}
            onChange={handleFileChange}
            className="hidden"
            aria-hidden="true"
            data-testid="file-input"
          />

          {/* Tiptap WYSIWYG editor */}
          <div
            className="input-glow relative flex-1 rounded-xl border"
            style={{
              backgroundColor: 'var(--c-bg-surface)',
              borderColor: 'var(--c-border)',
            }}
          >
            <TiptapEditor
              ref={editorRef}
              // P0-1643. The handle exists from the first commit and does
              // nothing until the editor behind it does. This is the only
              // signal that tells the two apart, and the draft restore above
              // waits on it.
              onReady={handleEditorReady}
              // P0-1080. The placeholder is the box saying what it is for, and
              // it is the sentence the audit found on the WRONG box: the Code
              // Mode textarea announced "e.g. Add a dark mode toggle to the
              // settings page" while this one said "Reply…". The example moves
              // to the box that now takes it.
              // P0-1635 adds the Image Gen arm for the same reason. THE TELL
              // THE AUDIT FOUND WAS THIS LINE: Code Mode changed the sentence
              // here when armed and Image Gen did not, so the composer sat
              // reading "How can I help you today?" beside a panel asking for a
              // prompt, and the user had to guess. Both modes now say where
              // this box sends, in the box itself.
              placeholder={
                composerSubmitsToCodeMode
                  ? t('codeMode.composerPlaceholder')
                  : composerSubmitsToImageGen
                    ? t('imagegen.composerPlaceholder')
                    : placeholder
              }
              // Polish wave 4: keep the editor live while streaming so the
              // user can compose follow-up messages. SendMessageContext
              // queues sends issued mid-stream and auto-fires them when the
              // current one completes.
              disabled={disabled}
              onEnterSend={handleSend}
              onChange={setHasContent}
              onTextUpdate={handleTextUpdate}
              onSelectionUpdate={handleSelectionUpdate}
              onFilePaste={handleFilePaste}
              onArrowUp={handleArrowUp}
            />

            {/* Inline model selector + active mode indicators */}
            {/* FINISH.md P3-1024 — `flex-wrap`, and `whitespace-nowrap` on
                every pill in this row.

                MEASURED, with a content panel open: the row became six
                controls in ~300 px, and the `Web search` pill's label WRAPPED
                TO TWO LINES INSIDE THE PILL. The pill then bulged to 34 px
                against the 19 px of the Quick/Standard/Deep group beside it
                and broke the row's baseline. It is width-dependent -- the
                label fits on one line when nothing is squeezing the composer
                -- which is exactly why no fixed-width test has ever seen it.
                The same class string is shared by all seven pills in this row,
                so all seven had it.

                A flex child defaults to `flex-shrink: 1`, so the row's answer
                to not enough space was to squeeze each pill until its text
                broke. The row now WRAPS instead: each pill keeps its natural
                width and one line of text, and the ones that do not fit move
                to a second line, which is orderly rather than broken. */}
            <div className="flex flex-wrap items-center justify-end gap-2 px-2 pb-1.5 pt-0.5">
              {/* Build mode changes what Send does, so it has to be visible
                  BEFORE the user hits Enter — not discovered afterwards. */}
              {buildMode && (
                <button
                  type="button"
                  onClick={() => setBuildMode(false)}
                  className="flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors"
                  style={{
                    backgroundColor: 'rgba(77, 172, 176, 0.15)',
                    color: 'var(--c-accent)',
                  }}
                  aria-label="Build mode active — click to disable"
                  title="Build mode: the architect plans, then coder / verifier / breaker run. Click to disable."
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M14.7 6.3a4 4 0 01-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 015.4-5.4l-2.6 2.6-2-2 2.6-2.6z" />
                  </svg>
                  Build
                </button>
              )}
              {/* Where the build runs. Shown only in build mode, and only as
                  wide as a path needs — an empty field is the greenfield
                  default and says so. */}
              {buildMode && (
                <input
                  type="text"
                  value={repoRoot}
                  onChange={(e) => setRepoRoot(e.target.value)}
                  placeholder="Existing project path (optional)"
                  spellCheck={false}
                  className="w-56 rounded-full px-2 py-0.5 text-[10px] outline-none"
                  style={{
                    backgroundColor: 'var(--c-bg-hover)',
                    color: 'var(--c-text-primary)',
                    border: '1px solid var(--c-border)',
                  }}
                  aria-label="Existing project path to build against"
                  title="Absolute path to a project this build should CHANGE. Leave empty to start a new one."
                />
              )}
              {researchMode && (
                <button
                  type="button"
                  onClick={() => setResearchMode(false)}
                  className="flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors"
                  style={{
                    backgroundColor: 'rgba(77, 172, 176, 0.15)',
                    color: 'var(--c-accent)',
                  }}
                  aria-label="Research mode active — click to disable"
                  title="Research mode active — click to disable"
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="8" />
                    <line x1="21" y1="21" x2="16.65" y2="16.65" />
                  </svg>
                  Research
                </button>
              )}
              {/* P3-171: the depth control. It sits beside the Research chip
                  because it is only meaningful while research is on, and it is
                  visible rather than buried in the + menu so a user can see
                  what a send is about to cost BEFORE pressing enter -- the
                  difference between a twenty-second answer and a multi-minute
                  one. */}
              {researchMode && (
                <div className="flex items-center gap-1">
                  <div
                    role="radiogroup"
                    aria-label={t('research.depthLabel')}
                    className="flex items-center rounded-full p-0.5"
                    style={{ backgroundColor: 'var(--c-bg-hover)' }}
                    data-testid="research-depth-selector"
                  >
                    {([
                      { depth: 'quick' as const, label: t('research.depthQuick'), title: t('research.depthQuickTitle') },
                      { depth: 'standard' as const, label: t('research.depthStandard'), title: t('research.depthStandardTitle') },
                      { depth: 'deep' as const, label: t('research.depthDeep'), title: t('research.depthDeepTitle') },
                    ]).map(({ depth, label, title }) => {
                      const active = researchDepth === depth;
                      return (
                        <button
                          key={depth}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => setResearchDepth(depth)}
                          className="flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1"
                          style={{
                            backgroundColor: active ? 'rgba(77, 172, 176, 0.22)' : 'transparent',
                            color: active ? 'var(--c-accent)' : 'var(--c-text-secondary)',
                          }}
                          title={title}
                          data-testid={`research-depth-${depth}`}
                        >
                          <span>{label}</span>
                          {depth === 'deep' && <FeatureTierTag featureId="research-deep" decorative />}
                        </button>
                      );
                    })}
                  </div>
                  {researchDepth === 'deep' && <FeatureTierTag featureId="research-deep" />}
                </div>
              )}
              {/* ---------------------------------------------------------
                  FINISH.md P0-1634 — THE IMAGE GEN AND CODE MODE BADGES LIVE
                  HERE NOW, BESIDE THE WEB SEARCH PILL, AND FOR THE SAME REASON
                  THE NOTE BELOW GIVES.

                  They used to sit in the `mt-1.5 flex items-center
                  justify-between` row under the editor, which carries
                  `isEmpty ? 'hidden'`. `isEmpty` is the LAYOUT prop -- it is
                  `messages.length === 0 && !isLoading` in `chat-layout.tsx:227`,
                  declared as "input is part of centered empty state - removes
                  border/bg" -- so it is not "the box is empty", it is "this
                  conversation has no messages yet", which is the landing screen
                  and the first thing anyone sees.

                  MEASURED AT HEAD, headed Chromium, 1600x900: Code Mode armed,
                  `[data-code-mode-target]` present with aria-pressed="true",
                  aria-label="Disable code mode" and its full explanatory title
                  -- and `getBoundingClientRect()` = 0x0 at (0,0), with the
                  grandparent's className ending in `hidden`. Typing 43
                  characters did not change it, because typing is not what
                  `isEmpty` means. Every existence gate in this repository
                  passed on that element.

                  The cost is not cosmetic: with the composer now retargeted for
                  both modes (P0-1080, P0-1635), this badge is the control that
                  says where the next Enter goes, and it was display:none
                  exactly on the screen where a user has seen the least of the
                  product. That also voids [[P0-1082]]'s premise that the badge
                  is "the ONLY thing telling the user their next Enter leaves
                  the chat" -- on the landing screen it told them nothing.

                  The Research badge that shared that row is DELETED rather than
                  moved: a Research chip already exists in this row, so showing
                  the row would have rendered two Research chips side by side
                  with different labels and the same onClick. One capability,
                  one indicator.
                  --------------------------------------------------------- */}
              {showExperimental && imageGenEnabled && (
                <button
                  type="button"
                  className="flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors"
                  style={{
                    backgroundColor: 'rgba(139, 92, 246, 0.15)',
                    color: '#8b5cf6',
                  }}
                  onClick={() => handleToggleImageGen(false)}
                  aria-label="Disable image generation"
                  aria-pressed="true"
                  // Same contract as `data-code-mode-target` below: what the
                  // user needs is where THIS box sends, which is not the same
                  // as whether the mode is on while a generation is running.
                  data-imagegen-target={composerSubmitsToImageGen ? 'image-gen' : 'chat'}
                  title={
                    composerSubmitsToImageGen
                      ? t('imagegen.badgeSendsHere')
                      : t('imagegen.badgeBusy')
                  }
                >
                  <svg className="h-3 w-3" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path d="M15.993 1.385a1.87 1.87 0 012.623 2.623l-5.19 5.19-.936-.936 5.19-5.19a.37.37 0 00-.523-.523l-5.19 5.19-.937-.936 5.19-5.19-.227-.228zM6.995 12.929l.003.003.936.936a3.5 3.5 0 01-5.025 4.462A2.75 2.75 0 014.5 16.25c0-.736-.29-1.404-.762-1.894a3.5 3.5 0 013.257-1.427z" />
                  </svg>
                  Image Gen
                </button>
              )}
              {codeModeActive && (
                <button
                  type="button"
                  className="flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors"
                  style={{
                    backgroundColor: 'rgba(59, 130, 246, 0.15)',
                    color: '#3b82f6',
                  }}
                  onClick={() => handleToggleCodeMode(false)}
                  aria-label="Disable code mode"
                  aria-pressed="true"
                  // P0-1080 / P0-1082. The badge used to assert only that the
                  // mode was on. What a user needs from it is where THIS box
                  // sends, and the two are not the same while a run is in
                  // flight — Code Mode takes a new task only from Idle.
                  data-code-mode-target={composerSubmitsToCodeMode ? 'code-mode' : 'chat'}
                  title={
                    composerSubmitsToCodeMode
                      ? t('codeMode.badgeSendsHere')
                      : t('codeMode.badgeBusy')
                  }
                >
                  <svg className="h-3 w-3" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path fillRule="evenodd" d="M6.28 5.22a.75.75 0 010 1.06L2.56 10l3.72 3.72a.75.75 0 01-1.06 1.06L.97 10.53a.75.75 0 010-1.06l4.25-4.25a.75.75 0 011.06 0zm7.44 0a.75.75 0 011.06 0l4.25 4.25a.75.75 0 010 1.06l-4.25 4.25a.75.75 0 01-1.06-1.06L17.44 10l-3.72-3.72a.75.75 0 010-1.06zM11.377 2.011a.75.75 0 01.612.867l-2.5 14.5a.75.75 0 01-1.478-.255l2.5-14.5a.75.75 0 01.866-.612z" clipRule="evenodd" />
                  </svg>
                  Code
                </button>
              )}
              {/* Web search egress pill (FINISH.md P0-94 / P3-64 / P3-134).
                  This lives INSIDE the editor box, beside Build and Research,
                  rather than in the badge row below it, because that row
                  carries `isEmpty ? 'hidden'` — and the empty state is the
                  landing screen, where the very first message of a fresh
                  install is typed. A composer indicator that disappears
                  exactly when the user has seen the least of the product is
                  not an indicator.

                  Amber rather than the teal the mode pills use: Build and
                  Research change what the assistant does, this one changes
                  where the text goes. */}
              {webSearchEnabled && !webSearchBlockedNote && webSearchRetracted && (
                /* FINISH.md P0-1642 — the badge retracts its own claim.

                   The pill below says "your message text will be sent to an
                   external search engine". After a turn where the search did
                   not reach one, that sentence is a promise the product has
                   just failed to keep, and it was the only thing on screen
                   still asserting the capability. The control stays live and
                   stays ON — the user asked for search and we do not switch
                   their choice off behind their back — it simply stops
                   claiming something it no longer knows. */
                <button
                  type="button"
                  onClick={() => setWebSearchEnabled(false)}
                  className="flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors"
                  style={{
                    backgroundColor: 'var(--c-bg-hover)',
                    color: 'var(--c-text-tertiary)',
                  }}
                  aria-label={t('webSearch.retractedBadgeAria')}
                  title={t('webSearch.retractedBadgeTitle')}
                  data-testid="web-search-retracted-pill"
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="4.9" y1="4.9" x2="19.1" y2="19.1" />
                  </svg>
                  {t('webSearch.retractedBadge')}
                </button>
              )}
              {webSearchEnabled && !webSearchBlockedNote && !webSearchRetracted && (
                <button
                  type="button"
                  onClick={() => setWebSearchEnabled(false)}
                  className="flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--c-warning) 15%, transparent)',
                    color: 'var(--c-warning)',
                  }}
                  aria-label={t('webSearch.badgeAria')}
                  title={t('webSearch.badgeTitle')}
                  data-testid="web-search-pill"
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="2" y1="12" x2="22" y2="12" />
                    <path d="M12 2a15.3 15.3 0 014 10 15.3 15.3 0 01-4 10 15.3 15.3 0 01-4-10 15.3 15.3 0 014-10z" />
                  </svg>
                  {t('webSearch.badge')}
                </button>
              )}
              {/* The user switched it on and policy said no. Saying nothing
                  here is what let the + menu and the backend disagree in
                  silence — the user got a hedged, uncited answer and no notice
                  that the search they asked for never happened. */}
              {webSearchEnabled && webSearchBlockedNote && (
                <button
                  type="button"
                  onClick={() => setWebSearchEnabled(false)}
                  className="flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors"
                  style={{
                    backgroundColor: 'var(--c-bg-hover)',
                    color: 'var(--c-text-tertiary)',
                  }}
                  aria-label={t('webSearch.blockedBadgeAria')}
                  title={webSearchBlockedNote}
                  data-testid="web-search-blocked-pill"
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="4.9" y1="4.9" x2="19.1" y2="19.1" />
                  </svg>
                  {webSearchBlockedLabel}
                </button>
              )}
              <ComposerToolApprovalChip />
              <ModelSelector
                value={conversationId ? conversationModel : pendingModel}
                onChange={handleModelChange}
                dropUp
                streamingModel={streamingModel}
                isStreaming={isStreaming}
              />
              {/* ReasoningEffortPill removed: it was a second, competing
                  control for the same setting, and a non-functional one. It
                  cycled off/quick/standard/deep into localStorage that nothing
                  ever read (getReasoningEffort had zero callers), so changing
                  it did nothing to model output — its own header said as much.
                  Thinking depth is owned by the model selector, which encodes
                  it in the model ID and routes it through resolveModel(). One
                  setting, one control. */}
            </div>
          </div>

          {/* Polish wave 4: render both Stop (when streaming) AND Send so the
              user can queue follow-up messages while the current one is in
              flight. Stop cancels the current stream; Send enqueues a new
              message that fires when the current stream finishes. The Stop
              button comes first visually to keep its position consistent
              with the prior layout. */}
          {isStreaming && (
            <button
              type="button"
              onClick={onStopStreaming}
              className="btn-press flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2"
              style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-primary)' }}
              aria-label="Stop generating"
              data-testid="stop-button"
            >
              <svg className="h-5 w-5" viewBox="0 0 24 24" fill="currentColor">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            </button>
          )}
          <button
            type="button"
            onClick={handleSend}
            disabled={!canSend}
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-30 ${canSend ? 'btn-lift' : 'transition-all duration-150'}`}
            style={{
              backgroundColor: canSend ? 'var(--c-accent)' : 'var(--c-bg-hover)',
              // High-contrast icon on the teal fill (was --c-text-primary at
              // ~2.2:1 in dark mode); matches ChatAvatar's on-accent treatment.
              color: canSend ? 'var(--c-bg-primary)' : 'var(--c-text-secondary)',
            }}
            aria-label={isStreaming ? 'Queue message' : 'Send message'}
            title={isStreaming ? 'Will send when the current reply finishes' : undefined}
            data-testid="send-button"
          >
            <svg
              className="h-5 w-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z" />
            </svg>
          </button>
        </div>

        {/* Keyboard shortcut hint (visually hidden, referenced by aria-describedby) */}
        <span
          id={SHORTCUT_HINT_ID}
          className="sr-only"
        >
          Ctrl+B for bold, Ctrl+I for italic, Ctrl+U for underline, Ctrl+E for code. Enter to send, Shift+Enter for new line. Type @ to mention a system prompt template.
        </span>

        {/* FINISH.md P0-1634. This row carries ONE thing and the layout rule
            governs exactly that thing. It was the keyboard hint; the owner
            removed that on 2026-09-23 (Enter-to-send is a convention, and it
            was painted on every screen forever), so the row is now the
            attachment notice -- true only while files are waiting, which is
            the kind of thing a conditional row is for. Every indicator that
            used to ride along with it
            -- Image Gen, Code Mode, Research -- has moved into the editor box
            above, where the web search pill already lives for exactly this
            reason. The rule was never wrong; its SCOPE was, and a cosmetic
            class on a flex row silently governed every element later added
            beside it. */}
        {/* Owner, 2026-09-23. The Enter/Shift+Enter hint that used to live
            here is gone: it is the convention in every chat product, and it
            was on screen on every message forever. The full shortcut list is
            still in the sr-only span above, which this composer already
            points aria-describedby at, so assistive tech loses nothing.

            The row itself survives for the one thing here that is NOT a
            convention and is only true sometimes. */}
        <div className={`mt-1.5 flex items-center justify-between ${hasAttachments && !allReady ? '' : 'hidden'}`}>
          <p className="text-[10px]" style={{ color: 'var(--c-accent)' }}>
            Files will be uploaded on send
          </p>
        </div>
      </div>

      {/* Mention autocomplete */}
      {mentionState.active && (
        <MentionAutocomplete
          query={mentionState.query}
          onSelect={handleMentionSelect}
          onDismiss={handleMentionDismiss}
          anchorRect={mentionState.anchorRect}
        />
      )}

      {/* Drop zone overlay (portal) */}
      <DropZoneOverlay />

      {/* Toggle menu (portal) */}
      {showToggleMenu && toggleButtonRef.current && (
        <ToggleMenu
          anchorRect={toggleButtonRef.current.getBoundingClientRect()}
          onFileUpload={handleAttachClick}
          webSearchEnabled={webSearchEnabled}
          onToggleWebSearch={handleToggleWebSearch}
          webSearchBlockedNote={webSearchBlockedNote}
          researchMode={researchMode}
          onToggleResearch={handleToggleResearch}
          researchBlockedNote={webSearchBlockedNote}
          buildMode={buildMode}
          onToggleBuild={setBuildMode}
          buildBlockedNote={buildBlockedNote}
          toolsEnabled={toolsEnabled}
          onToggleTools={handleToggleTools}
          imageGenEnabled={imageGenEnabled}
          onToggleImageGen={handleToggleImageGen}
          codeModeEnabled={codeModeActive}
          onToggleCodeMode={handleToggleCodeMode}
          stylePresetId={stylePresetId}
          onSelectStyle={setStylePresetId}
          onClose={handleToggleMenuClose}
        />
      )}

      {/* Custom style editor dialog (portal) */}
      <CustomStyleEditor />
    </div>
  );
});

// ---------------------------------------------------------------------------
// VoiceUnavailableIndicator
//
// P3-16. The visible form of "we could not find out". It occupies the same
// slot the microphone would, is inert, and carries the failure text in its
// title so the reason is one hover away rather than nowhere.
// ---------------------------------------------------------------------------

/**
 * Put a voice status message on screen.
 *
 * Uses the toast store four other modules already use. The voice feature had
 * its OWN notification channel -- a `rigrun:toast` CustomEvent with zero
 * listeners anywhere in the repo (P3-74) -- and that is exactly how a message
 * ends up going nowhere. One channel.
 */
function showVoiceStatus(message: string) {
  useToastStore.getState().addToast('info', message);
}

const VoiceUnavailableIndicator = React.memo(function VoiceUnavailableIndicator({
  reason,
  known = false,
}: {
  reason: string;
  /** True when the backend ANSWERED and said why, rather than not answering. */
  known?: boolean;
}) {
  const { t } = useTranslation('chat');
  const label = known ? t('voice.statusUnavailable') : t('voice.statusUnknown');
  return (
    <button
      type="button"
      // NOT `disabled`. P3-101(4): the inert indicator was a disabled button,
      // which removes it from the tab order — it was measured as unreachable
      // in 45 Tab stops, with its only explanation in a hover tooltip, on a
      // control whose entire job is to explain something. `aria-disabled` says
      // it does nothing while leaving it focusable, and clicking or pressing it
      // puts the reason on screen where a pointer is not required to read it.
      aria-disabled="true"
      onClick={() => showVoiceStatus(`${label} — ${reason}`)}
      data-testid="voice-status-unknown"
      aria-label={`${label} — ${reason}`}
      title={`${label} (${reason})`}
      className="flex h-11 w-11 shrink-0 cursor-not-allowed items-center justify-center rounded-xl opacity-40"
      style={{ color: 'var(--c-danger, #ef4444)' }}
    >
      <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m-3 0h6" />
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 3l18 18" />
      </svg>
    </button>
  );
});
