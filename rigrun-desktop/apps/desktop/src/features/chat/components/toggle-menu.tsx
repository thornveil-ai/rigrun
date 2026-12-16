// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { STYLE_PRESETS, type StylePreset } from './style-presets';
import { useCustomStylesStore, type CustomStyle } from '../stores/customStylesStore';
import { useToastStore } from '@/stores/toastStore';
import { useModalEscape, useModalLayer } from '@/hooks/use-modal-layer';
import { useRovingMenuFocus } from '@/hooks/useRovingMenuFocus';
import { useTranslation } from '@/lib/use-translation';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// ToggleMenu
//
// Popup menu triggered by the + button in RichInputContainer.
//   - Checkmark icons (not toggle switches) for Research / Web search
//   - Menu closes after toggling a checkbox item
//   - Style submenu with radio-style checkmarks
//   - Keyboard navigation (arrows, Enter, Escape)
// ---------------------------------------------------------------------------

interface FolderOption {
  id: string;
  name: string;
}

interface ToggleMenuProps {
  anchorRect: DOMRect;
  onFileUpload: () => void;
  // FINISH.md P3-32: `onScreenshot` and `onOpenConnectors` were removed from
  // this interface along with the two menu items gated on them.
  //
  // Both were optional props, both items rendered only `{prop && ...}`, and
  // the sole place this menu is mounted -- rich-input-container, itself
  // mounted only by chat-layout -- passed neither. So "Take a screenshot" and
  // "Add connectors" have never appeared in the + menu for any user.
  //
  // They are DELETED rather than wired because neither has anything to wire
  // to. Nothing in the desktop app captures a screen: there is no
  // desktopCapturer call, no IPC channel, no main-process handler -- the
  // camera icon was the entire feature. Connectors do exist, but they are
  // reachable already, from Settings and from the Customize page; a second
  // entry point to the same screen is not what was missing.
  folders?: FolderOption[];
  onAddToFolder?: (folderId: string) => void;
  webSearchEnabled: boolean;
  onToggleWebSearch: (enabled: boolean) => void;
  /**
   * Set when policy forbids external search regardless of the control's own
   * state (FINISH.md P3-134). Already localized by the caller so this file
   * stays free of hardcoded user-facing strings. When present the Web search
   * row reports itself UNCHECKED and disabled and shows this sentence, because
   * the previous behaviour -- aria-checked="true", disabled=false, while the
   * backend logged WEB_SEARCH_BLOCKED -- had the UI siding with the control
   * against the enforcement.
   */
  webSearchBlockedNote?: string | null;
  researchMode: boolean;
  onToggleResearch: (enabled: boolean) => void;
  researchBlockedNote?: string | null;
  buildMode?: boolean;
  onToggleBuild?: (enabled: boolean) => void;
  /**
   * Set when agentic build CANNOT run, and why (INFERENCE-DISCOVERY-DESIGN §4).
   *
   * Agentic build needs three distinct models — a coder, a verifier that did
   * not write the code, and a breaker that attacks it — and this row said none
   * of that. It rendered as an ordinary checkbox that turned on, so a user with
   * one local model met the feature as a thing that mysteriously did not work,
   * with no way to learn why.
   *
   * Same contract as webSearchBlockedNote directly above, for the same reason:
   * ALREADY LOCALIZED BY THE CALLER, so this file stays free of hardcoded
   * user-facing strings. When present the row is disabled, reports itself
   * unchecked, and shows this sentence — which names the remedy, because a
   * disabled control that does not say what would enable it is a dead end.
   */
  buildBlockedNote?: string | null;
  toolsEnabled: boolean;
  onToggleTools: (enabled: boolean) => void;
  imageGenEnabled?: boolean;
  onToggleImageGen?: (enabled: boolean) => void;
  codeModeEnabled?: boolean;
  onToggleCodeMode?: (enabled: boolean) => void;
  stylePresetId: string;
  onSelectStyle: (presetId: string) => void;
  onClose: () => void;
}

export const ToggleMenu = React.memo(function ToggleMenu({
  anchorRect,
  onFileUpload,
  folders,
  onAddToFolder,
  webSearchEnabled,
  onToggleWebSearch,
  webSearchBlockedNote = null,
  researchMode,
  onToggleResearch,
  researchBlockedNote = null,
  buildMode = false,
  onToggleBuild,
  buildBlockedNote = null,
  toolsEnabled,
  onToggleTools,
  imageGenEnabled = false,
  onToggleImageGen,
  codeModeEnabled = false,
  onToggleCodeMode,
  stylePresetId,
  onSelectStyle,
  onClose,
}: ToggleMenuProps) {
  // FINISH.md P3-1042. THE ONE PLACE THIS FILE RESOLVES ITS OWN COPY, AND
  // WHY THAT IS A DEPARTURE WORTH NAMING.
  //
  // `webSearchBlockedNote`'s own doc states this file's convention: user
  // -facing sentences are localized BY THE CALLER and arrive as props, so
  // the menu stays free of them. That convention is right for a note whose
  // TEXT is a policy decision the caller owns, and wrong for these six:
  // the relationships they describe -- Build and Research each taking over
  // Send, Research arming Web search, Image Gen and Code Mode seizing the
  // same panel -- are facts about THIS menu's own rows, enforced in THIS
  // file's handlers. Routing them out to the caller and back would put the
  // sentence and the rule it describes in two files, which is how they
  // drift apart.
  const { t } = useTranslation('chat');
  const [showExperimental] = useShowExperimentalFeatures();
  const menuRef = useRef<HTMLDivElement>(null);
  const [showStyleSubmenu, setShowStyleSubmenu] = useState(false);
  const [showFolderSubmenu, setShowFolderSubmenu] = useState(false);
  // FINISH.md P0-283. `focusIndex` used to live here as a NUMBER, and the
  // highlight it produced was a background colour on a row that did not hold
  // DOM focus. It is gone: the focused row is now the focused ELEMENT, so
  // there is exactly one source of truth and the browser's own Enter and Space
  // activate the row the user can see. See `menuItems` below for what replaced
  // the hardcoded `ITEM_COUNT`.
  const styleSubmenuId = useId();
  const folderSubmenuId = useId();

  // FINISH.md P3-169. This menu installed its own document-level `keydown`
  // listener and called preventDefault on every Escape it saw, which is the
  // exact pattern 31E's modal layer exists to retire -- it is what made a
  // dialog opened ON TOP of this menu unclosable, because the menu answered
  // the key first and cancelled it. The menu is a modal layer now: it takes
  // Escape only while it is the topmost one, and a dialog stacked above it
  // gets the key instead. This component was the last one left owning Escape
  // outside the layer.
  //
  // The menu is always mounted-when-open (the parent renders it
  // conditionally), so the layer is active for the component's whole life.
  const modalLayer = useModalLayer(true);

  const customStyles = useCustomStylesStore((s) => s.styles);
  const openStyleEditor = useCustomStylesStore((s) => s.setShowEditor);

  const handleAddToFolder = useCallback(
    (folderId: string) => {
      onAddToFolder?.(folderId);
      onClose();
    },
    [onAddToFolder, onClose],
  );

  // Close on click outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [onClose]);

  // Escape: close the open submenu first, then the menu. Same behaviour as
  // before; the difference is that it is scoped to the topmost modal layer
  // rather than to whatever this component happened to see first.
  const handleEscape = useCallback(() => {
    // P0-283: closing a submenu puts focus back on the trigger that opened it.
    // Without this the trigger's <button> is still on screen but focus is on a
    // node React is about to unmount, which lands the user on <body> — the
    // state the whole row is about. Found by DOM query rather than by holding
    // `focusItem` in a dep array: that helper is declared further down, and a
    // dependency array is evaluated at RENDER time, so naming it here would be
    // a temporal-dead-zone ReferenceError on the first render.
    const refocusTrigger = (id: string) => {
      menuRef.current
        ?.querySelector<HTMLElement>(`[aria-controls="${id}"]`)
        ?.focus();
    };
    if (showStyleSubmenu) {
      setShowStyleSubmenu(false);
      refocusTrigger(styleSubmenuId);
    } else if (showFolderSubmenu) {
      setShowFolderSubmenu(false);
      refocusTrigger(folderSubmenuId);
    } else {
      onClose();
    }
  }, [showStyleSubmenu, showFolderSubmenu, styleSubmenuId, folderSubmenuId, onClose]);

  useModalEscape(true, handleEscape, modalLayer);

  // Position menu above the anchor button
  const menuStyle: React.CSSProperties = {
    position: 'fixed',
    left: Math.min(anchorRect.left, window.innerWidth - 240), // 240 = min-w-[220px] + padding
    bottom: window.innerHeight - anchorRect.top + 8,
    backgroundColor: 'var(--c-bg-surface)',
    border: '1px solid var(--c-border)',
    zIndex: 9999,
  };

  const handleFileUpload = useCallback(() => {
    onFileUpload();
    onClose();
  }, [onFileUpload, onClose]);


  // Toggle research — close menu after toggle
  const handleToggleResearch = useCallback(() => {
    if (researchBlockedNote) return;
    const newValue = !researchMode;
    // Block enabling research when offline
    if (newValue && typeof navigator !== 'undefined' && !navigator.onLine) {
      useToastStore.getState().addToast('warning', 'Research requires an internet connection.');
      onClose();
      return;
    }
    // FINISH.md P0-1638. The web-search coupling USED TO LIVE HERE:
    //
    //     if (newValue && !webSearchEnabled && !webSearchBlockedNote) {
    //       onToggleWebSearch(true);
    //     }
    //
    // It ran in one direction only, so turning Research off left web search
    // armed -- an egress path the user never chose, under a welcome screen
    // promising nothing leaves this computer unless they ask. It could not have
    // been fixed here: this component is unmounted every time the menu closes,
    // so it has nowhere to remember that it was the thing that armed it.
    //
    // The rule now lives in `rich-input-container`'s `handleToggleResearch`,
    // beside both booleans and the policy, and unwinds exactly what it armed.
    // This row's job is the offline check and the close.
    onToggleResearch(newValue);
    onClose();
  }, [onToggleResearch, researchMode, researchBlockedNote, onClose]);

  // Toggle build — close menu after toggle.
  //
  // Build and Research are mutually exclusive: both take over the send, and
  // silently letting one win would make the other toggle a lie.
  const handleToggleBuild = useCallback(() => {
    // Blocked means blocked. The row is already disabled, but the same rule as
    // web search applies: the state the user sees and the state that is sent
    // must be the one thing, so this cannot flip buildMode behind a disabled
    // control (P3-134).
    if (buildBlockedNote) return;
    const newValue = !buildMode;
    onToggleBuild?.(newValue);
    if (newValue && researchMode) {
      onToggleResearch(false);
    }
    onClose();
  }, [buildMode, buildBlockedNote, onToggleBuild, researchMode, onToggleResearch, onClose]);

  // Toggle web search — close menu after toggle.
  //
  // When policy has overridden it there is nothing to toggle: turning it "on"
  // would put the checkmark back on a search that will not happen, which is
  // the disagreement P3-134 is about.
  const handleToggleWebSearch = useCallback(() => {
    if (webSearchBlockedNote) return;
    onToggleWebSearch(!webSearchEnabled);
    onClose();
  }, [onToggleWebSearch, webSearchEnabled, webSearchBlockedNote, onClose]);

  // Toggle tools — close menu after toggle
  const handleToggleTools = useCallback(() => {
    onToggleTools(!toolsEnabled);
    onClose();
  }, [onToggleTools, toolsEnabled, onClose]);

  // Toggle image gen — close menu after toggle
  const handleToggleImageGen = useCallback(() => {
    onToggleImageGen?.(!imageGenEnabled);
    onClose();
  }, [onToggleImageGen, imageGenEnabled, onClose]);

  // Toggle code mode — close menu after toggle
  const handleToggleCodeMode = useCallback(() => {
    onToggleCodeMode?.(!codeModeEnabled);
    onClose();
  }, [onToggleCodeMode, codeModeEnabled, onClose]);

  const handleStyleSelect = useCallback(
    (presetId: string) => {
      onSelectStyle(presetId);
      setShowStyleSubmenu(false);
      onClose();
    },
    [onSelectStyle, onClose],
  );

  // -------------------------------------------------------------------------
  // Keyboard navigation (FINISH.md P0-283)
  //
  // THE COUNT IS GONE, NOT CORRECTED. It was `const ITEM_COUNT = 7` (and `9`
  // before that, fixed by P3-32 to the number of rows that could render). The
  // shipped menu has EIGHT rows — `rich-input-container.tsx` supplies
  // onToggleBuild, onToggleImageGen and onToggleCodeMode — plus a ninth when
  // `folders` is non-empty, and Build carried a literal `focused={false}` so
  // it had no index at all. Any hand-maintained number is wrong the moment a
  // row becomes conditional, and nothing checks it. So the list is READ FROM
  // THE DOM, which cannot disagree with what is on screen.
  //
  // Disabled rows are excluded here rather than skipped at the call site: a
  // policy-blocked row (`buildBlockedNote`, `webSearchBlockedNote`) is inert,
  // and focusing it would put the user in a dead end with no way to act.
  // -------------------------------------------------------------------------

  /**
   * FINISH.md P0-291. The roving tabindex, the invoker restore and the
   * focus rescue used to be written out HERE and written a second time in
   * `features/sidebar/conversation-context-menu.tsx`. By the time they were
   * lifted the two had already diverged -- this one selected
   * `[data-menu-item="<scope>"]` and excluded disabled rows, the other
   * selected `[role="menuitem"]` and excluded nothing -- so a change to
   * either would have been made in one file and nothing in the tree would
   * have noticed. That is the recurrence P0-291 was filed to stop.
   *
   * The SELECTOR stays here, because which elements are rows is a fact
   * about this menu's markup: with a submenu open the arrows move through
   * the SUBMENU's rows, which is why it is a function rather than a string.
   *
   * THE COUNT IS STILL GONE, NOT CORRECTED -- see the note above. The hook
   * reads the list from the DOM, which cannot disagree with what is on
   * screen.
   */
  const { getItems: menuItems, focusItem, handleKeyDown } = useRovingMenuFocus({
    containerRef: menuRef,
    itemSelector: () =>
      `[data-menu-item="${showStyleSubmenu || showFolderSubmenu ? 'submenu' : 'root'}"]`,
    itemSetKeys: [showStyleSubmenu, showFolderSubmenu],
    onDismiss: onClose,
  });



  // A submenu opening replaces the row set, so focus follows it to the first
  // item — the APG rule, and also what stops focus being stranded on a trigger
  // whose arrows now belong to a different list.
  //
  // P0-291: this effect stays HERE rather than moving into the hook, and the
  // transition refs are why. "A submenu opened" is a false->true edge in
  // this component's state machine; a hook that watched `itemSetKeys` for
  // change would also fire when one CLOSES and move focus to row 0, which is
  // a behaviour nobody asked for. The hook keeps the mechanism, the caller
  // keeps the policy.
  const styleWasOpen = useRef(false);
  const folderWasOpen = useRef(false);
  useEffect(() => {
    const opened =
      (showStyleSubmenu && !styleWasOpen.current) ||
      (showFolderSubmenu && !folderWasOpen.current);
    styleWasOpen.current = showStyleSubmenu;
    folderWasOpen.current = showFolderSubmenu;
    if (opened) focusItem(0);
  }, [showStyleSubmenu, showFolderSubmenu, focusItem]);


  const menu = (
    <div
      ref={menuRef}
      className="dropdown-enter min-w-[220px] overflow-hidden rounded-lg py-1.5 shadow-xl"
      style={menuStyle}
      role="menu"
      aria-label="Toggle menu"
      onKeyDown={handleKeyDown}
    >
      {/* Add files or photos */}
      <MenuItem
        label="Add files or photos"
        shortcut=""
        icon={ICONS.paperclip}
        onClick={handleFileUpload}
      />


      {/* Add to folder (project equivalent).

          P0-283: the wrapper is `role="none"`. A `role="menu"` may contain
          only menuitem-ish children, `group`, `separator` or `none` — this
          generic div was an unnamed element between the menu and its rows, and
          the submenu inside it read as a second menu nested directly in the
          first. The trigger now OWNS the submenu (`aria-controls`), which is
          the APG relationship and the only thing that makes it discoverable. */}
      {folders && folders.length > 0 && onAddToFolder && (
        <div className="relative" role="none">
          <MenuItem
            label="Add to folder"
            icon={ICONS.folder}
            onClick={() => setShowFolderSubmenu(!showFolderSubmenu)}
            hasSubmenu
            submenuOpen={showFolderSubmenu}
            submenuId={folderSubmenuId}
          />
          {showFolderSubmenu && (
            <div
              className="py-1"
              style={{ backgroundColor: 'var(--c-bg-primary)' }}
              role="menu"
              id={folderSubmenuId}
              aria-label="Add to folder"
            >
              {folders.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  role="menuitem"
                  data-menu-item="submenu"
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-sm transition-colors rounded-lg truncate rr-hover-bg"
                  style={{ color: 'var(--c-text-primary)' }}
                  onClick={() => handleAddToFolder(f.id)}
                >
                  {f.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Separator */}
      <div
        className="mx-2 my-1.5"
        style={{ height: '0.5px', backgroundColor: 'var(--c-bg-hover)' }}
        role="separator"
      />

      {/* Build — the agentic loop over the coder/verifier/breaker stack.

          `checked` is what will HAPPEN, not what is stored, and the row is
          disabled when the three-model requirement is unmet — the same rule
          the Web search row follows below (P3-134). Until 35.5E this rendered
          as an ordinary checkbox whatever the machine could reach, which is
          the shape 35B deleted the A/B panel for: a feature presenting itself
          as available while the thing it needs does not exist (P3-127). */}
      {onToggleBuild && (
        <MenuCheckboxItem
          label="Build (agentic)"
          icon={ICONS.build}
          checked={buildMode && !buildBlockedNote}
          onClick={handleToggleBuild}
          disabled={!!buildBlockedNote}
          note={buildBlockedNote}
          hint={t('toggles.hint.build')}
          testId="toggle-build"
          featureId="build-agentic"
        />
      )}

      {/* Research */}
      <MenuCheckboxItem
        label="Research"
        icon={ICONS.research}
        checked={researchMode && !researchBlockedNote}
        onClick={handleToggleResearch}
        disabled={!!researchBlockedNote}
        note={researchBlockedNote}
        hint={t('toggles.hint.research')}
        testId="toggle-research"
      />

      {/* Web search.
          `checked` is what will HAPPEN, not what is stored: an overridden
          control reports itself unchecked and names the policy that overrode
          it (P3-134). */}
      <MenuCheckboxItem
        label="Web search"
        icon={ICONS.globe}
        checked={webSearchEnabled && !webSearchBlockedNote}
        onClick={handleToggleWebSearch}
        disabled={!!webSearchBlockedNote}
        note={webSearchBlockedNote}
        hint={t('toggles.hint.webSearch')}
        testId="toggle-web-search"
      />

      {/* Tools */}
      <MenuCheckboxItem
        label="Tools"
        icon={ICONS.wrench}
        checked={toolsEnabled}
        onClick={handleToggleTools}
        hint={t('toggles.hint.tools')}
      />

      {/* Image Gen */}
      {showExperimental && onToggleImageGen && (
        <MenuCheckboxItem
          label="Image Gen"
          icon={ICONS.paintbrush}
          checked={imageGenEnabled}
          onClick={handleToggleImageGen}
          hint={t('toggles.hint.panel')}
          featureId="image-generation"
        />
      )}

      {/* Code Mode */}
      {onToggleCodeMode && (
        <MenuCheckboxItem
          label="Code Mode"
          icon={ICONS.codeMode}
          checked={codeModeEnabled}
          onClick={handleToggleCodeMode}
          hint={t('toggles.hint.panel')}
          featureId="code-mode"
        />
      )}

      {/* Separator */}
      <div
        className="mx-2 my-1.5"
        style={{ height: '0.5px', backgroundColor: 'var(--c-bg-hover)' }}
        role="separator"
      />

      {/* Use style (submenu). `role="none"` on the wrapper for the same
          reason as Add to folder above (P0-283). */}
      <div className="relative" role="none">
        <MenuItem
          label="Use style"
          icon={ICONS.quill}
          onClick={() => setShowStyleSubmenu(!showStyleSubmenu)}
          hasSubmenu
          submenuOpen={showStyleSubmenu}
          submenuId={styleSubmenuId}
        />

        {showStyleSubmenu && (
          <div
            className="py-1"
            style={{ backgroundColor: 'var(--c-bg-primary)' }}
            role="menu"
            id={styleSubmenuId}
            aria-label="Use style"
          >
            {STYLE_PRESETS.map((preset) => (
              <StylePresetItem
                key={preset.id}
                preset={preset}
                selected={preset.id === stylePresetId}
                onClick={() => handleStyleSelect(preset.id)}
              />
            ))}
            {customStyles.length > 0 && (
              <>
                <div
                  className="mx-2 my-1"
                  style={{ height: '0.5px', backgroundColor: 'var(--c-bg-hover)' }}
                  role="separator"
                />
                {customStyles.map((cs) => (
                  <StylePresetItem
                    key={cs.id}
                    preset={cs}
                    selected={cs.id === stylePresetId}
                    onClick={() => handleStyleSelect(cs.id)}
                  />
                ))}
              </>
            )}
            <div
              className="mx-2 my-1"
              style={{ height: '0.5px', backgroundColor: 'var(--c-bg-hover)' }}
              role="separator"
            />
            <button
              type="button"
              role="menuitem"
              data-menu-item="submenu"
              className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors rounded-lg rr-hover-bg"
              style={{ color: 'var(--c-accent)' }}
              onClick={() => {
                openStyleEditor(true);
                onClose();
              }}
            >
              <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                <path d="M10 5a1 1 0 011 1v3h3a1 1 0 110 2h-3v3a1 1 0 11-2 0v-3H6a1 1 0 110-2h3V6a1 1 0 011-1z" />
              </svg>
              Create &amp; edit styles
            </button>
          </div>
        )}
      </div>

    </div>
  );

  return createPortal(menu, document.body);
});

// ---------------------------------------------------------------------------
// MenuItem — plain action items (Add files, Use style)
// ---------------------------------------------------------------------------

interface MenuItemProps {
  label: string;
  shortcut?: string;
  icon: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  hasSubmenu?: boolean;
  submenuOpen?: boolean;
  /**
   * P0-283. The id of the `role="menu"` this row opens. Present makes the row
   * a submenu trigger that OWNS its submenu (`aria-haspopup` +
   * `aria-expanded` + `aria-controls`) instead of merely sitting next to it.
   */
  submenuId?: string;
}

const MenuItem = React.memo(function MenuItem({
  label,
  shortcut,
  icon,
  onClick,
  disabled = false,
  hasSubmenu = false,
  submenuOpen = false,
  submenuId,
}: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      data-menu-item="root"
      tabIndex={-1}
      aria-haspopup={hasSubmenu ? 'menu' : undefined}
      aria-expanded={hasSubmenu ? submenuOpen : undefined}
      aria-controls={hasSubmenu && submenuOpen ? submenuId : undefined}
      className="flex w-full items-center gap-2 px-2 py-1.5 text-sm transition-colors focus-visible:outline-none disabled:opacity-40 disabled:cursor-not-allowed rounded-lg mx-0"
      style={{
        color: 'var(--c-text-primary)',
        minHeight: '2rem',
      }}
      onClick={onClick}
      disabled={disabled}
      // P0-283: the highlight follows real focus now. It used to be a
      // `focused` PROP driven by an index the keyboard could not move, so the
      // painted row and the row the browser would activate were two different
      // rows. Focus and hover paint the same way because they mean the same
      // thing: this is the row your next key acts on.
      onFocus={(e) => {
        if (!disabled) e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
      }}
      onBlur={(e) => {
        e.currentTarget.style.backgroundColor = 'transparent';
      }}
      onMouseEnter={(e) => {
        if (!disabled) e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
      }}
      onMouseLeave={(e) => {
        if (!disabled && e.currentTarget !== document.activeElement) {
          e.currentTarget.style.backgroundColor = 'transparent';
        }
      }}
    >
      <span className="flex h-5 w-5 items-center justify-center" style={{ color: 'var(--c-text-secondary)' }}>
        {icon}
      </span>
      <span className="flex-1 text-left truncate">{label}</span>
      {shortcut && (
        <span className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
          {shortcut}
        </span>
      )}
      {hasSubmenu && (
        <svg
          className={`h-3 w-3 transition-transform ${submenuOpen ? 'rotate-90' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 20 20"
          aria-hidden="true"
          style={{ color: 'var(--c-text-tertiary)' }}
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 4l6 6-6 6" />
        </svg>
      )}
    </button>
  );
});

// ---------------------------------------------------------------------------
// MenuCheckboxItem — checkmark-style toggles (Research, Web search)
//
// Entire row turns teal when checked, checkmark on right.
// ---------------------------------------------------------------------------

interface MenuCheckboxItemProps {
  label: string;
  icon: React.ReactNode;
  checked: boolean;
  onClick: () => void;
  /** Inert because policy, not because the app is busy. Always paired with `note`. */
  disabled?: boolean;
  /**
   * Why the row is inert, in the user's language. Rendered under the label so
   * the reason is on screen rather than one hover away — an overridden control
   * that only whispers in a tooltip is still a control that looks available.
   */
  note?: string | null;
  /**
   * How this toggle relates to the others, in the user's language, shown
   * whether or not the row is inert.
   *
   * FINISH.md P3-1042. Six adjacent, identically-styled rows behave five
   * different ways -- Build and Research each take over Send and are mutually
   * exclusive, Research switches Web search on, Image Gen and Code Mode seize
   * the same single content panel, Tools is a plain preference -- and the
   * audit's finding was not that any of that is wrong. It is that NONE OF IT
   * IS EXPRESSED. The behaviour has since been made correct and enforced
   * (P0-1638, and `aria-checked` on every row); a rule the product obeys and
   * never states is still a rule the user has to discover by losing something.
   *
   * SEPARATE FROM `note`, deliberately. `note` is rendered in warning colour
   * and means "this row is inert and here is why". A hint is neither a warning
   * nor a refusal, and reusing that channel would make a real block read as
   * ordinary description on the one row where it matters.
   */
  hint?: string | null;
  testId?: string;
  featureId?: string;
}

const MenuCheckboxItem = React.memo(function MenuCheckboxItem({
  label,
  icon,
  checked,
  onClick,
  disabled = false,
  note = null,
  hint = null,
  testId,
  featureId,
}: MenuCheckboxItemProps) {
  const idleColor = disabled ? 'var(--c-text-tertiary)' : 'var(--c-text-primary)';
  const activeBg = checked ? 'rgba(77, 172, 176, 0.1)' : 'var(--c-bg-hover)';
  // FINISH.md P3-1042. THE HINT IS A DESCRIPTION, NOT PART OF THE NAME, AND
  // THAT IS A STRUCTURAL CHOICE RATHER THAN A STYLING ONE.
  //
  // Rendered INSIDE the button, the sentence joins the row's accessible name
  // and its textContent: a screen reader announces "Code Mode Takes over the
  // side panel, checkbox", and p0-283's row census -- which reads each row's
  // first text line -- stops being able to name the rows. Measured: five of
  // its sixteen cases went red on the first attempt at this.
  //
  // `aria-describedby` is the relationship this actually is. The name stays
  // the label, the description is announced after it, and the row's own text
  // is unchanged, so anything counting or naming rows keeps working.
  const hintId = `${testId ?? label}-hint`;
  const describedBy = !note && hint ? hintId : undefined;
  const rowButton = (
    <button
      type="button"
      role="menuitemcheckbox"
      data-menu-item="root"
      aria-describedby={describedBy}
      tabIndex={-1}
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      disabled={disabled}
      data-testid={testId}
      className={`flex ${featureId ? 'flex-1 min-w-0' : 'w-full'} ${note ? 'items-start' : 'items-center'} gap-2 px-2 py-1.5 text-sm transition-colors focus-visible:outline-none rounded-lg disabled:cursor-not-allowed`}
      style={{
        color: checked ? 'var(--c-accent)' : idleColor,
        minHeight: '2rem',
      }}
      onClick={onClick}
      // P0-283: see MenuItem. The `focused` prop is gone; the highlight is the
      // DOM focus, which is the thing Enter actually acts on.
      onFocus={(e) => {
        if (!disabled) e.currentTarget.style.backgroundColor = activeBg;
      }}
      onBlur={(e) => {
        e.currentTarget.style.backgroundColor = 'transparent';
      }}
      onMouseEnter={(e) => {
        if (disabled) return;
        e.currentTarget.style.backgroundColor = activeBg;
      }}
      onMouseLeave={(e) => {
        if (e.currentTarget !== document.activeElement) {
          e.currentTarget.style.backgroundColor = 'transparent';
        }
      }}
    >
      <span
        className="flex h-5 w-5 shrink-0 items-center justify-center"
        style={{ color: checked ? 'var(--c-accent)' : disabled ? 'var(--c-text-tertiary)' : 'var(--c-text-secondary)' }}
      >
        {icon}
      </span>
      <span className="flex-1 text-left">
        <span className="block truncate">{label}</span>
        {note && (
          <span
            className="mt-0.5 block text-[10px] leading-tight"
            style={{ color: 'var(--c-warning, #d97706)' }}
          >
            {note}
          </span>
        )}
      </span>
      {/* Checkmark on right when active */}
      {checked && (
        <span className="ml-auto flex h-4 w-4 items-center justify-center" aria-hidden="true">
          <svg
            className="h-4 w-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M20 6L9 17l-5-5" />
          </svg>
        </span>
      )}
    </button>
  );

  return (
    <>
    {featureId ? (
      <div className="flex items-center gap-1 pr-2" role="none">
        {rowButton}
        <FeatureTierTag featureId={featureId} />
      </div>
    ) : (
      rowButton
    )}
    {describedBy && (
      <span
        id={hintId}
        className="-mt-0.5 mb-0.5 block px-2 pl-9 text-[10px] leading-tight"
        style={{ color: 'var(--c-text-secondary)' }}
      >
        {hint}
      </span>
    )}
    </>
  );
});

// ---------------------------------------------------------------------------
// StylePresetItem — radio-style items in the style submenu
// ---------------------------------------------------------------------------

interface StylePresetItemProps {
  preset: StylePreset;
  selected: boolean;
  onClick: () => void;
}

const StylePresetItem = React.memo(function StylePresetItem({
  preset,
  selected,
  onClick,
}: StylePresetItemProps) {
  return (
    <button
      type="button"
      role="menuitemradio"
      data-menu-item="submenu"
      tabIndex={-1}
      aria-checked={selected}
      className="flex w-full items-center gap-2 px-3 py-1.5 text-sm transition-colors focus-visible:outline-none rounded-lg"
      style={{ color: selected ? 'var(--c-accent)' : 'var(--c-text-primary)' }}
      onClick={onClick}
      onFocus={(e) => {
        e.currentTarget.style.backgroundColor = selected
          ? 'rgba(77, 172, 176, 0.1)'
          : 'var(--c-bg-hover)';
      }}
      onBlur={(e) => {
        e.currentTarget.style.backgroundColor = 'transparent';
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.backgroundColor = selected
          ? 'rgba(77, 172, 176, 0.1)'
          : 'var(--c-bg-hover)';
      }}
      onMouseLeave={(e) => {
        if (e.currentTarget !== document.activeElement) {
          e.currentTarget.style.backgroundColor = 'transparent';
        }
      }}
    >
      {/* Checkmark for selected */}
      <span className="w-4 flex items-center justify-center">
        {selected && (
          <svg
            className="h-4 w-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M20 6L9 17l-5-5" />
          </svg>
        )}
      </span>
      <span className="truncate">{preset.label}</span>
    </button>
  );
});

// ---------------------------------------------------------------------------
// Icons (20x20)
// ---------------------------------------------------------------------------

const ICONS = {
  paperclip: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M15.62 3.38a2.75 2.75 0 00-3.89 0L4.38 10.73a4.25 4.25 0 006.01 6.01l7.35-7.35a.75.75 0 111.06 1.06l-7.35 7.35a5.75 5.75 0 01-8.13-8.13l7.35-7.35a4.25 4.25 0 016.01 6.01l-7.35 7.35a2.75 2.75 0 01-3.89-3.89l6.35-6.35a.75.75 0 011.06 1.06l-6.35 6.35a1.25 1.25 0 001.77 1.77l7.35-7.35a2.75 2.75 0 000-3.89z" clipRule="evenodd" />
    </svg>
  ),
  build: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M12.5 2a4.5 4.5 0 00-4.28 5.9L2.6 13.53a2 2 0 102.83 2.83l5.63-5.63A4.5 4.5 0 0016.4 4.6l-2.02 2.02a1.5 1.5 0 01-2.12-2.12L14.28 2.5A4.5 4.5 0 0012.5 2z" clipRule="evenodd" />
    </svg>
  ),
  research: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M9 3.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM2 9a7 7 0 1112.45 4.39l3.58 3.58a.75.75 0 11-1.06 1.06l-3.58-3.58A7 7 0 012 9z" clipRule="evenodd" />
      <path d="M9 6a.75.75 0 01.75.75V8.5h1.75a.75.75 0 010 1.5H9.75v1.75a.75.75 0 01-1.5 0V10H6.5a.75.75 0 010-1.5h1.75V6.75A.75.75 0 019 6z" />
    </svg>
  ),
  globe: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path d="M10 18a8 8 0 100-16 8 8 0 000 16zM4.332 8.027a6.5 6.5 0 011.519-2.87A3.366 3.366 0 008 6.5a3.366 3.366 0 00-2.149 1.398A6.488 6.488 0 004.332 8.027zM10 16.5A6.5 6.5 0 003.5 10c0-.168.006-.335.019-.5h2.612a11.45 11.45 0 00-.006.5c0 1.424.247 2.763.682 3.914A6.478 6.478 0 0010 16.5zm1.807-2.586c.435-1.15.682-2.49.682-3.914a11.45 11.45 0 00-.006-.5h2.612c.013.165.019.332.019.5A6.5 6.5 0 0111.807 13.914zM10 3.5a6.5 6.5 0 014.149 1.488A3.366 3.366 0 0012 6.5a3.366 3.366 0 00-2.149-1.398A6.488 6.488 0 0110 3.5z" />
    </svg>
  ),
  quill: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path d="M3.505 14.495A7.48 7.48 0 012 10c0-1.37.368-2.655 1.01-3.762L5.5 8.5l-1.995 5.995zm.533 1.472l5.995-1.995L12.5 16.5l2.262-2.49A7.48 7.48 0 0110 18a7.48 7.48 0 01-5.962-2.033zM17.73 12.27l-2.262 2.49L13.5 12.5l1.995-5.995 2.234 5.765zM16.495 5.505A7.48 7.48 0 0118 10c0 .566-.063 1.118-.182 1.648L14.5 5.5l1.995 0z" />
    </svg>
  ),
  camera: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M1 8a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 018.07 3h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0016.07 6H17a2 2 0 012 2v7a2 2 0 01-2 2H3a2 2 0 01-2-2V8zm9 6a3 3 0 100-6 3 3 0 000 6z" clipRule="evenodd" />
    </svg>
  ),
  folder: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path d="M2 6a2 2 0 012-2h5l2 2h5a2 2 0 012 2v6a2 2 0 01-2 2H4a2 2 0 01-2-2V6z" />
    </svg>
  ),
  wrench: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M11.3 1.046A1 1 0 0112 2v5h4a1 1 0 01.82 1.573l-7 10A1 1 0 018 18v-5H4a1 1 0 01-.82-1.573l7-10a1 1 0 011.12-.38z" clipRule="evenodd" />
    </svg>
  ),
  paintbrush: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path d="M15.993 1.385a1.87 1.87 0 012.623 2.623l-5.19 5.19-.936-.936 5.19-5.19a.37.37 0 00-.523-.523l-5.19 5.19-.937-.936 5.19-5.19-.227-.228zM6.995 12.929l.003.003.936.936a3.5 3.5 0 01-5.025 4.462A2.75 2.75 0 014.5 16.25c0-.736-.29-1.404-.762-1.894a3.5 3.5 0 013.257-1.427z" />
    </svg>
  ),
  codeMode: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M6.28 5.22a.75.75 0 010 1.06L2.56 10l3.72 3.72a.75.75 0 01-1.06 1.06L.97 10.53a.75.75 0 010-1.06l4.25-4.25a.75.75 0 011.06 0zm7.44 0a.75.75 0 011.06 0l4.25 4.25a.75.75 0 010 1.06l-4.25 4.25a.75.75 0 01-1.06-1.06L17.44 10l-3.72-3.72a.75.75 0 010-1.06zM11.377 2.011a.75.75 0 01.612.867l-2.5 14.5a.75.75 0 01-1.478-.255l2.5-14.5a.75.75 0 01.866-.612z" clipRule="evenodd" />
    </svg>
  ),
  plug: (
    <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path d="M14 6a2 2 0 012-2h1a1 1 0 110 2h-1v3a5.006 5.006 0 01-4 4.9V17a1 1 0 11-2 0v-3.1A5.006 5.006 0 016 9V6H5a1 1 0 010-2h1a2 2 0 012-2h4a2 2 0 012 2zM8 6v3a2 2 0 104 0V6H8z" />
    </svg>
  ),
} as const;
