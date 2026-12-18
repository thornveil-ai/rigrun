// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useModelStore, type DynamicModelOption } from '@/stores/modelStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useTranslation } from '@/lib/use-translation';
import { ChatErrorOffers } from './chat-error-offers';

// ---------------------------------------------------------------------------
// ModelSelector
//
// Dynamic model selector that reads from modelStore. Groups models by
// Local vs Cloud with visual grouping headers, tier badges, and pricing.
// Replaces the old hardcoded MODEL_OPTIONS array.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// resolveModel — exported for useSendMessage.ts
// ---------------------------------------------------------------------------

export type ThinkingDepth = 'quick' | 'standard' | 'deep';

/**
 * Resolve a UI model ID to the backend model ID and thinking depth.
 * Used by the send flow to map the conversation's stored model to API params.
 *
 * Suffix scheme: `-think-{quick|standard|deep}` (replaces old `-extended`).
 * Backwards compat: `-extended` maps to `standard`.
 */
export function resolveModel(uiModelId: string): { backendId: string; thinkingDepth: ThinkingDepth | null } {
  // New suffix: -think-quick, -think-standard, -think-deep
  const thinkMatch = uiModelId.match(/-think-(quick|standard|deep)$/);
  let thinkingDepth: ThinkingDepth | null = thinkMatch ? (thinkMatch[1] as ThinkingDepth) : null;
  let baseId = thinkMatch ? uiModelId.replace(/-think-(quick|standard|deep)$/, '') : uiModelId;

  // Backwards compat: old -extended suffix maps to 'standard'
  if (!thinkingDepth && baseId.endsWith('-extended')) {
    baseId = baseId.replace(/-extended$/, '');
    thinkingDepth = 'standard';
  }

  // "auto" -> pass through
  if (baseId === 'auto') {
    return { backendId: 'auto', thinkingDepth };
  }

  // Dynamic model from store: "local/gemma4:26b" -> backendId from store
  const options = useModelStore.getState().getModelOptions();
  const option = options.find((m) => m.id === baseId);
  if (option) {
    return { backendId: option.backendId, thinkingDepth };
  }

  // Legacy hardcoded IDs for backwards compatibility
  const legacyMap: Record<string, string> = {
    'opus': 'opus',
    'sonnet': 'sonnet',
    'haiku': 'haiku',
    'local': 'local',
  };
  if (legacyMap[baseId]) return { backendId: legacyMap[baseId], thinkingDepth };

  // Unknown -- pass through as-is
  return { backendId: baseId, thinkingDepth };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface ModelSelectorProps {
  value: string;
  onChange: (modelId: string) => void;
  /** When true, the menu opens upward (for input bars at the bottom of the screen). */
  dropUp?: boolean;
  /** When "auto" is selected, show the actual model name during streaming. */
  streamingModel?: string | null;
  /** Whether the assistant is currently streaming. */
  isStreaming?: boolean;
}

export const ModelSelector = React.memo(function ModelSelector({
  value,
  onChange,
  dropUp = false,
  streamingModel,
  isStreaming: isCurrentlyStreaming = false,
}: ModelSelectorProps) {
  const { t } = useTranslation('chat');
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // P0-2603. The roving tab stop. `null` until something in the list is
  // focused, at which point the option's own focus event sets it — so there is
  // one source of truth for "which option is the tab stop" and it is the one
  // the browser already maintains.
  const [activeOptionId, setActiveOptionId] = useState<string | null>(null);

  // FINISH.md P3-1847. THE PANEL WAS ANCHORED TO THE TRIGGER'S LEFT EDGE AND
  // NOTHING ASKED WHETHER IT FITTED.
  //
  // `left-0` plus `min-w-[280px]` means the menu always grows to the RIGHT of
  // wherever the button is. The composer puts this button near the right edge
  // of the window, so the panel ran off it: measured by sight, the selected
  // item's tick sat at x~1176 of an 1184px window with content beyond the
  // frame. No selector fails on that -- the element exists, is in the tree and
  // is clickable -- which is why it took a screenshot to find.
  //
  // The vertical case was already handled, but by a PROP (`dropUp`) the caller
  // has to get right. Horizontal is measured instead, because the caller does
  // not know the window width and cannot be asked to.
  const [alignRight, setAlignRight] = useState(false);
  useEffect(() => {
    if (!isOpen) return;
    const el = containerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    // `min-w-[280px]` is the floor the panel can never go under, so it is the
    // right number to test with: if 280px does not fit, nothing the panel can
    // render fits either. The 8px is the composer's own gutter.
    setAlignRight(rect.left + 280 > window.innerWidth - 8);
  }, [isOpen]);

  // Thinking depth state: derived from the model ID suffix
  const thinkMatch = value.match(/-think-(quick|standard|deep)$/);
  const currentDepth: ThinkingDepth | null = thinkMatch
    ? (thinkMatch[1] as ThinkingDepth)
    : value.endsWith('-extended')
      ? 'standard'
      : null;
  const baseModelId = value
    .replace(/-think-(quick|standard|deep)$/, '')
    .replace(/-extended$/, '');

  const handleSetDepth = useCallback((depth: ThinkingDepth | null) => {
    if (depth) {
      onChange(`${baseModelId}-think-${depth}`);
    } else {
      onChange(baseModelId);
    }
  }, [baseModelId, onChange]);

  // Read raw data from the store — select primitives/arrays to avoid new-reference loops
  const storeLocalModels = useModelStore((s) => s.localModels);
  const storeCloudModels = useModelStore((s) => s.cloudModels);
  const favoritedCloudModels = useModelStore((s) => s.favoritedCloudModels);
  const loadingLocal = useModelStore((s) => s.loadingLocal);
  // P0-1644. `null` after a SUCCESSFUL fetch, a string after a failed one, so
  // it is the one field here that separates "there are none" from "we could
  // not ask". Rendering both as "No local models found" was half the row.
  const localError = useModelStore((s) => s.localError);
  const loadingCloud = useModelStore((s) => s.loadingCloud);
  const runningModels = useModelStore((s) => s.localModelStatus.runningModels);

  // Compute model options from raw data (memoized to avoid infinite re-renders)
  const modelOptions = useMemo(
    () => useModelStore.getState().getModelOptions(),
    [storeLocalModels, storeCloudModels, favoritedCloudModels],
  );

  // On mount, trigger fetch if models are empty
  useEffect(() => {
    const store = useModelStore.getState();
    if (store.localModels.length === 0 && !store.loadingLocal) {
      store.fetchLocalModels();
    }
    if (store.cloudModels.length === 0 && !store.loadingCloud) {
      store.fetchCloudModels();
    }
  }, []);

  // BB6: Refresh the local model list whenever the picker opens so a model
  // pulled while the app is open appears immediately without restarting.
  // Existing models remain rendered during the refresh (no flicker).
  useEffect(() => {
    if (!isOpen) return;
    const store = useModelStore.getState();
    if (!store.loadingLocal) {
      void store.fetchLocalModels();
    }
    if (store.cloudModels.length === 0 && !store.loadingCloud) {
      void store.fetchCloudModels();
    }
  }, [isOpen]);

  const handleSelect = useCallback(
    (modelId: string) => {
      // Preserve thinking depth when switching models
      const newId = currentDepth ? `${modelId}-think-${currentDepth}` : modelId;
      onChange(newId);
      setIsOpen(false);
    },
    [onChange, currentDepth],
  );

  // ---------------------------------------------------------------------
  // P0-2603 — arrow-key navigation for the listbox
  //
  // What was here before: `tabIndex={0}` on EVERY option and no arrow keys at
  // all. Tab was the only way through the list, so a keyboard user with a
  // dozen models installed pressed Tab a dozen times to reach the last one and
  // could not go back up without Shift+Tab-ing the same distance. This is the
  // defect the `role="listbox"`/`role="option"` markup promises is not there:
  // a screen reader announces "listbox, 12 items" and then the arrow keys its
  // user reaches for do nothing.
  //
  // Open WebUI's hand-rolled `Selector.svelte:1084-1177` does this correctly
  // without a component library, so it is not a cost of avoiding Radix.
  //
  // The options are READ FROM THE DOM rather than counted in JS. This list is
  // assembled from three groups plus a loading row, an empty-state row, two
  // group headers and a thinking-depth control, and NONE of those last six are
  // options — a number kept in JS would be a second source of truth for a
  // shape that changes on every fetch. That is the rule [[P0-283]] landed on
  // `toggle-menu.tsx` after `ITEM_COUNT` had been wrong for the component's
  // entire life.
  // ---------------------------------------------------------------------
  const optionElements = useCallback((): HTMLElement[] => {
    const list = listRef.current;
    if (!list) return [];
    return Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'));
  }, []);

  const handleListKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLUListElement>) => {
      // The thinking-depth segmented control lives inside this list and owns
      // its own arrow keys as a radiogroup. Only keys raised from an option
      // are ours.
      if (!(e.target as HTMLElement).closest('[role="option"]')) return;

      const options = optionElements();
      if (options.length === 0) return;
      const current = options.indexOf(document.activeElement as HTMLElement);

      let next: number;
      switch (e.key) {
        case 'ArrowDown':
          next = current < 0 ? 0 : (current + 1) % options.length;
          break;
        case 'ArrowUp':
          next = current < 0 ? options.length - 1 : (current - 1 + options.length) % options.length;
          break;
        case 'Home':
          next = 0;
          break;
        case 'End':
          next = options.length - 1;
          break;
        default:
          return;
      }
      // preventDefault stops the page scrolling under the open menu;
      // stopPropagation keeps the key away from the chat surface's own
      // window-level handlers, which is the same rule use-modal-layer.ts
      // states for Escape.
      e.preventDefault();
      e.stopPropagation();
      options[next].focus();
    },
    [optionElements],
  );

  // Opening with the keyboard has to put focus IN the list, or the arrow keys
  // above have nothing to move. The selected option is the entry point, as the
  // listbox pattern requires; rAF because the menu mounts in this same commit.
  useEffect(() => {
    if (!isOpen) return;
    const raf = requestAnimationFrame(() => {
      const options = optionElements();
      if (options.length === 0) return;
      const selected = options.find((el) => el.getAttribute('aria-selected') === 'true');
      (selected ?? options[0]).focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [isOpen, optionElements]);

  // Closing returns focus to the control that opened the menu — otherwise the
  // options are unmounted under the caret and focus falls to <body>, which
  // restarts the tab order at the top of the window. Only when nothing else
  // has claimed focus already ([[P0-283]]'s restore-to-invoker rule): a click
  // elsewhere is the user choosing where to be.
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!wasOpen || isOpen) return;
    setActiveOptionId(null);
    const active = document.activeElement;
    if (active === null || active === document.body || containerRef.current?.contains(active)) {
      triggerRef.current?.focus();
    }
  }, [isOpen]);

  // T13-2: Listen for Cmd/Ctrl+M custom event to open model picker
  useEffect(() => {
    function handleOpenPicker() {
      setIsOpen((prev) => !prev);
    }
    window.addEventListener('rigrun:open-model-picker', handleOpenPicker);
    return () => window.removeEventListener('rigrun:open-model-picker', handleOpenPicker);
  }, []);

  // Close when clicking outside
  useEffect(() => {
    if (!isOpen) return;
    function handleClickOutside(e: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  // Close on Escape
  useEffect(() => {
    if (!isOpen) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setIsOpen(false);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen]);

  // Derive groups from modelOptions
  const { autoOption, localModels, cloudModels } = useMemo(() => ({
    autoOption: modelOptions.find((m) => m.id === 'auto'),
    localModels: modelOptions.filter((m) => m.provider === 'local' && m.id !== 'auto'),
    cloudModels: modelOptions.filter((m) => m.provider === 'cloud'),
  }), [modelOptions]);

  // Current model display — look up by base ID if extended mode is on
  const current = modelOptions.find((m) => m.id === value) ?? modelOptions.find((m) => m.id === baseModelId);
  // Before the installed list arrives, a `local/<name>` id still names its model.
  const currentLabel =
    current?.label ??
    (baseModelId.startsWith('local/') && baseModelId.length > 'local/'.length
      ? baseModelId.slice('local/'.length)
      : 'Unknown Model');

  // FINISH.md P3-133. There used to be a "pre-stream Auto resolution" here: it
  // picked a LOCAL model — the served default, else the one tagged 'best', else
  // the first in the list — and rendered it as `→ Gemma4 E4B` beside the Auto
  // pill, as a statement about the message you have not sent yet.
  //
  // It could not be right, and the way it was wrong was the dangerous
  // direction. Auto's decision depends on the PROMPT, which does not exist when
  // this renders; the router weighs complexity, the slider, the budget, the
  // circuit breakers and the classification, none of which this saw. So on a
  // complex query the pill read `→ Gemma4 E4B` while the backend logged
  // `ROUTE_DECISION | model=auto tier=GPT-4o`: the user was promised on-device
  // and got cloud. A pre-send promise about a decision made after the send is
  // not a hint, it is a claim the product cannot keep.
  //
  // The acceptance for this row allows either "name what will actually answer"
  // or "name nothing", and the first is not available before the prompt exists.
  // So: nothing. Auto renders as Auto until the stream starts, and from the
  // first token `showResolvedModel` below names the model that IS answering —
  // which, since P0-104, is also the name persisted with the reply, so the
  // answer to "which model wrote this?" is the same before and after a reload.
  //
  // Deliberate zero-caller note: `servedModel` on the model store keeps its
  // other consumers; only this one is gone.

  // During streaming with "auto", show the resolved model name
  const showResolvedModel = isCurrentlyStreaming && baseModelId === 'auto' && !!streamingModel;
  const depthLabel = currentDepth
    ? currentDepth.charAt(0).toUpperCase() + currentDepth.slice(1)
    : null;
  const currentSublabel = depthLabel
    ? (showResolvedModel ? `${streamingModel} · ${depthLabel}` : depthLabel)
    : showResolvedModel
      ? streamingModel
      : (current?.sublabel ?? (current ? undefined : value));

  // Latency indicator: check if current local model is loaded in VRAM ("hot")
  const isModelHot = useMemo(() => {
    if (!current || current.provider !== 'local' || baseModelId === 'auto') return null;
    return runningModels.some((rm) => rm.name === current.backendId);
  }, [current, baseModelId, runningModels]);

  const isLoading = (loadingLocal || loadingCloud) && modelOptions.length <= 1;

  return (
    <div ref={containerRef} className="relative">
      {/* Trigger button */}
      <button
        ref={triggerRef}
        type="button"
        className="tap-target flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
        style={{ color: 'var(--c-text-secondary)' }}
        onClick={() => setIsOpen((prev) => !prev)}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-label={`Model: ${currentLabel}${currentSublabel ? ` ${currentSublabel}` : ''}`}
      >
        {/* Model icon */}
        <svg
          className="h-3.5 w-3.5"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
          />
        </svg>
        <span>{currentLabel}</span>
        {currentSublabel && (
          <span
            className="rounded px-1.5 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: 'color-mix(in srgb, var(--c-accent) 15%, transparent)', color: 'var(--c-accent)' }}
          >
            {currentSublabel}
          </span>
        )}
        {/* Latency indicator: green dot = hot (loaded in VRAM), gray = cold */}
        {isModelHot !== null && (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{
              backgroundColor: isModelHot ? 'var(--c-success, #22c55e)' : 'var(--c-text-tertiary, #6b7280)',
            }}
            title={isModelHot ? 'Model loaded in VRAM — fast response' : 'Model not loaded — first response may be slower'}
            aria-label={isModelHot ? 'Model loaded' : 'Model not loaded'}
          />
        )}
        <svg
          className={`h-3 w-3 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M19 9l-7 7-7-7"
          />
        </svg>
      </button>

      {/* Dropdown / Dropup menu */}
      {isOpen && (
        <div
          // P3-1847. `right-0` when the panel would leave the window, and a
          // max width so a window narrower than the panel clips the PANEL
          // rather than pushing it off the screen.
          className={`dropdown-enter absolute z-50 min-w-[280px] max-w-[calc(100vw-1rem)] overflow-hidden rounded-lg shadow-large ${
            alignRight ? 'right-0' : 'left-0'
          } ${dropUp ? 'bottom-full mb-1' : 'mt-1'}`}
          style={{
            backgroundColor: 'var(--c-bg-surface)',
            border: '1px solid var(--c-border)',
            ...(dropUp ? { maxHeight: '60vh', overflowY: 'auto' } : {}),
          }}
        >
          <ul
            ref={listRef}
            role="listbox"
            aria-label="Select model"
            className="py-1"
            onKeyDown={handleListKeyDown}
            // The roving tab stop follows real DOM focus rather than being
            // bookkept beside it: whichever option the browser focused is the
            // one that answers Tab next time.
            onFocus={(e) => {
              const option = (e.target as HTMLElement).closest<HTMLElement>('[role="option"]');
              const id = option?.dataset.modelId;
              if (id) setActiveOptionId(id);
            }}
          >
            {/* Auto option (always at top, no group header) */}
            {autoOption && (
              <ModelItem
                option={autoOption}
                isSelected={value === autoOption.id || baseModelId === autoOption.id}
                onSelect={handleSelect}
                activeOptionId={activeOptionId}
              />
            )}

            {/* Local Models group */}
            {localModels.length > 0 && (
              // P3-2746. A real `role="group"`, not a header pretending to be
              // a list item. The visible heading is `aria-hidden` because the
              // group already carries the same words as its accessible name,
              // and the options are nested in a presentational list so they
              // remain the group's children in the accessibility tree.
              <li role="group" aria-label={t('modelPicker.localModels')} style={{ borderTop: '1px solid var(--c-border)' }}>
                <div className="px-3 py-1.5" aria-hidden="true">
                  <div className="flex items-center gap-2">
                    <span
                      className="text-[10px] font-semibold uppercase tracking-wider"
                      style={{ color: 'var(--c-text-tertiary)' }}
                    >
                      Local Models
                    </span>
                    <span
                      className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                      style={{ backgroundColor: 'color-mix(in srgb, var(--c-success) 12%, transparent)', color: 'var(--c-success)' }}
                    >
                      Free
                    </span>
                  </div>
                </div>
                <ul role="none">
                {localModels.map((option) => (
                  <ModelItem
                    key={option.id}
                    option={option}
                    isSelected={value === option.id || baseModelId === option.id}
                    onSelect={handleSelect}
                    activeOptionId={activeOptionId}
                    showFreeBadge
                  />
                ))}
                </ul>
              </li>
            )}

            {/* Cloud Models group */}
            {cloudModels.length > 0 && (
              // P3-2746, same shape as the local group above.
              <li role="group" aria-label={t('modelPicker.cloudModels')} style={{ borderTop: '1px solid var(--c-border)' }}>
                <div className="px-3 py-1.5" aria-hidden="true">
                  <div className="flex items-center gap-2">
                    <span
                      className="text-[10px] font-semibold uppercase tracking-wider"
                      style={{ color: 'var(--c-text-tertiary)' }}
                    >
                      Cloud Models
                    </span>
                    <span
                      className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                      style={{ backgroundColor: 'color-mix(in srgb, var(--c-accent) 12%, transparent)', color: 'var(--c-accent)' }}
                    >
                      OpenRouter
                    </span>
                  </div>
                </div>
                <ul role="none">
                {cloudModels.map((option) => (
                  <ModelItem
                    key={option.id}
                    option={option}
                    isSelected={value === option.id || baseModelId === option.id}
                    onSelect={handleSelect}
                    activeOptionId={activeOptionId}
                  />
                ))}
                </ul>
              </li>
            )}
          </ul>

          {/* --------------------------------------------------------------
              FINISH.md P3-2746. These three used to be CHILDREN of the
              `<ul role="listbox">` above, and none of them is an option:
              a loading status, an empty state carrying its own buttons,
              and a four-button `role="radiogroup"` wrapped in an `<li>`.
              ARIA requires a listbox's children to be options or groups,
              and a screen reader computes its item count and its
              "5 of 12" position announcements from exactly that
              membership -- so every position announced in this menu was
              measured over a list whose markup misdescribed it.

              The depth control lands here rather than being deleted or
              re-roled: it is a real control, it belongs beside "Manage
              models...", and out of the list is the only place a
              radiogroup can legally be.
          -------------------------------------------------------------- */}
          {isLoading && (
            <div className="px-3 py-2" role="status" aria-live="polite">
              <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                Loading models...
              </span>
            </div>
          )}

            {/*
              FINISH.md P0-1644. What this replaced, in full:

                  No local models found — check Ollama connection

              Two defects in eight words. It asserted an absence nobody had
              established — driven with no engine, the router was still
              `searching` and saying so in the message list behind this
              dropdown — and then it handed the reader an errand aimed at the
              ONE dependency RigRun installs, starts and pulls models for
              itself, with no control anywhere in this file. The owner's rule
              (2026-09-11) is that RigRun does the setup; a sentence telling
              someone to go and check a connection is the opposite of it.

              The text now claims only what was measured: `localError` is set
              by `fetchLocalModels` exactly when the ask FAILED, so the two
              branches are "we asked and could not reach it" and "we asked and
              there are none", which are different facts and different
              remedies.

              The controls are `ChatErrorOffers` — the same component a chat
              failure renders, not a second row of buttons that does the same
              four things. This repository's dominant defect is one capability
              with two implementations; the model picker growing its own
              private Install Ollama button would have been that defect in a
              new place.
            */}
            {localModels.length === 0 && !loadingLocal && (
              <div
                className="px-3 py-2 text-xs"
                style={{ color: 'var(--c-text-secondary)', borderTop: '1px solid var(--c-border)' }}
                data-testid="model-selector-no-local"
              >
                <span>
                  {localError
                    ? t('modelSelector.localUnreachable')
                    : t('modelSelector.noLocalInstalled')}
                </span>
                <ChatErrorOffers
                  offers={
                    localError
                      ? ['install-ollama', 'start-ollama', 'connect-server']
                      : ['download-model']
                  }
                  onRepaired={() => {
                    void useModelStore.getState().fetchLocalModels();
                  }}
                />
              </div>
            )}


          {/* Extended thinking depth control — available for all models */}
          <div
            className="px-3 py-2.5"
            style={{ borderTop: '1px solid var(--c-border)' }}
          >
                <div className="mb-1.5">
                  <div className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                    Extended thinking
                  </div>
                  <div className="mt-0.5 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                    Think longer for complex tasks
                  </div>
                </div>
                {/* FINISH.md P3-1839 -- THE LABELS USED TO BE Off / Quick /
                    Standard / Deep, which is the SAME THREE WORDS, in the same
                    order, in the same pill styling, as the research-depth
                    radiogroup ~250px away inside the composer. Two unrelated
                    scales sharing a vocabulary are read as one control by
                    everyone who did not build them -- and the other one defaults
                    to Deep, so a user who had "turned Deep off" here would still
                    be running the expensive setting there.
                    These words describe how long the MODEL thinks; the other
                    three describe how many SEARCH WAVES run. */}
                <div
                  className="flex rounded-md overflow-hidden"
                  style={{ border: '1px solid var(--c-border)', height: '24px' }}
                  role="radiogroup"
                  aria-label={t('modelPicker.thinkingDepth')}
                >
                  {/* A LITERAL t() per arm, not an assembled key. `t(MAP[x])` is a
                      key i18n-gate cannot resolve in either direction: it reported
                      all four as orphans the moment they were added, which is the
                      same instrument blindness the gate exists to prevent. */}
                  {([
                    { depth: null, label: t('modelPicker.thinkingOff') },
                    { depth: 'quick' as const, label: t('modelPicker.thinkingQuick') },
                    { depth: 'standard' as const, label: t('modelPicker.thinkingStandard') },
                    { depth: 'deep' as const, label: t('modelPicker.thinkingDeep') },
                  ]).map(({ depth, label }) => {
                    const isActive = currentDepth === depth;
                    return (
                      <button
                        key={label}
                        className="flex-1 text-[10px] font-medium transition-colors"
                        style={{
                          backgroundColor: isActive ? 'var(--c-accent)' : 'transparent',
                          color: isActive ? 'var(--c-bg-primary)' : 'var(--c-text-secondary)',
                          borderRight: depth !== 'deep' ? '1px solid var(--c-border)' : 'none',
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSetDepth(depth);
                        }}
                        role="radio"
                        aria-checked={isActive}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
          </div>

          {/* Footer: Manage models link */}
          <div
            className="px-3 py-2"
            style={{ borderTop: '1px solid var(--c-border)' }}
          >
            <button
              type="button"
              className="w-full text-left text-[10px] transition-colors hover:underline"
              style={{ color: 'var(--c-accent)' }}
              onClick={() => {
                setIsOpen(false);
                useSidebarStore.getState().openSettings('models');
              }}
            >
              Manage models...
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// ModelItem — individual dropdown option
// ---------------------------------------------------------------------------

interface ModelItemProps {
  option: DynamicModelOption;
  isSelected: boolean;
  onSelect: (id: string) => void;
  showFreeBadge?: boolean;
  /**
   * P0-2603. The roving tab stop: exactly one option in the list carries
   * `tabIndex={0}` and the rest carry `-1`, so Tab enters and leaves the
   * listbox once and the arrow keys move inside it. `null` for one frame
   * between the menu mounting and the open effect focusing an option, during
   * which the selected option stands in.
   */
  activeOptionId: string | null;
}

const ModelItem = React.memo(function ModelItem({
  option,
  isSelected,
  onSelect,
  showFreeBadge,
  activeOptionId,
}: ModelItemProps) {
  const isTabStop = activeOptionId === null ? isSelected : activeOptionId === option.id;
  return (
    <li
      role="option"
      aria-selected={isSelected}
      data-model-id={option.id}
      tabIndex={isTabStop ? 0 : -1}
      // P0-2601. The hover was two JS handlers writing
      // `e.currentTarget.style.backgroundColor`, so it never appeared for
      // someone arrowing through this list — the row under the caret painted
      // exactly like the two either side of it, which is the whole point of a
      // hover state in a menu. `rr-hover-bg` fires on `:focus-visible` too.
      //
      // The colour changed with it. The old hover was `var(--c-border)`, which
      // in the dark theme is #1E2A2D against this menu's #1A2326 surface —
      // about 1.06:1, i.e. not visible. `--c-bg-hover` is the token the rest of
      // the app hovers with. The selected row keeps that colour at rest and so
      // omits the class; it is told apart by its accent check mark and by
      // `aria-selected`, which is what a screen reader reads either way.
      className={`cursor-pointer px-3 py-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-accent)]${isSelected ? '' : ' rr-hover-bg'}`}
      style={{
        backgroundColor: isSelected ? 'var(--c-bg-hover)' : 'transparent',
        color: 'var(--c-text-primary)',
      }}
      onClick={() => onSelect(option.id)}
      onKeyDown={(e) => {
        // Keyboard operability (a primary control must not be mouse-only):
        // Enter/Space selects the focused option.
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(option.id);
        }
      }}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-medium">{option.label}</span>
          {option.sublabel && (
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-medium"
              style={{ backgroundColor: 'color-mix(in srgb, var(--c-accent) 15%, transparent)', color: 'var(--c-accent)' }}
            >
              {option.sublabel}
            </span>
          )}
          {option.visionCapable && (
            <span
              className="flex items-center rounded px-1 py-0.5 text-[10px] font-medium"
              style={{ backgroundColor: 'color-mix(in srgb, var(--c-accent) 10%, transparent)', color: 'var(--c-accent)' }}
              title="Vision capable — supports image analysis"
              aria-label="Vision capable"
            >
              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </span>
          )}
          {showFreeBadge && option.free && (
            <span
              className="rounded px-1 py-0.5 text-[10px] font-medium"
              style={{ backgroundColor: 'color-mix(in srgb, var(--c-success) 12%, transparent)', color: 'var(--c-success)' }}
            >
              Free
            </span>
          )}
        </div>
        {isSelected && (
          <svg
            className="h-3.5 w-3.5 flex-shrink-0"
            fill="none"
            stroke="var(--c-accent)"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M5 13l4 4L19 7"
            />
          </svg>
        )}
      </div>
      <div className="mt-0.5 flex items-center gap-1.5">
        <p
          className="text-[10px]"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {option.description}
        </p>
        {/* Quantization level badge */}
        {option.quantization && (
          <span
            className="shrink-0 rounded px-1 py-0.5 text-[10px] font-mono"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-text-tertiary) 12%, transparent)',
              color: 'var(--c-text-tertiary)',
            }}
            title={`Quantization: ${option.quantization}`}
          >
            {option.quantization}
          </span>
        )}
      </div>
    </li>
  );
});
