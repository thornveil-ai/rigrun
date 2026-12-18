// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from '@/lib/use-translation';
import { useImagegenStore, type GenerationRequest, type Generation } from '@/stores/imagegenStore';
import { AuthenticatedImage } from '@/components/authenticated-image';
import { useContentPanelStore, type ImagegenPromptContentData } from '@/stores/contentPanelStore';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// ImagegenPromptPanel
//
// Full-featured image generation prompt UI shown in the content panel.
// Includes prompt/negative prompt textareas, parameter controls, model/
// provider selection, and generation history thumbnails.
// ---------------------------------------------------------------------------

/** Common resolution presets. */
const SIZE_PRESETS: Array<{ label: string; width: number; height: number }> = [
  { label: '512 x 512', width: 512, height: 512 },
  { label: '768 x 768', width: 768, height: 768 },
  { label: '1024 x 1024', width: 1024, height: 1024 },
  { label: '1024 x 768', width: 1024, height: 768 },
  { label: '768 x 1024', width: 768, height: 1024 },
];

/** Available samplers for Stable Diffusion. */
const SAMPLERS = [
  'euler_a',
  'euler',
  'dpm++_2m',
  'dpm++_2m_karras',
  'dpm++_sde',
  'dpm++_sde_karras',
  'ddim',
  'lms',
  'heun',
  'uni_pc',
];

interface ImagegenPromptPanelProps {
  data?: ImagegenPromptContentData;
}

export const ImagegenPromptPanel = React.memo(function ImagegenPromptPanel({
  data,
}: ImagegenPromptPanelProps) {
  const { t } = useTranslation('chat');
  // FIX: Don't call getDefaultRequest() inside the selector — it creates a new
  // object every render, causing Zustand's Object.is check to always return
  // false and triggering infinite re-renders during image generation progress.
  const defaultParams = useImagegenStore((s) => s.defaultParams);
  const defaultRequest = useMemo(
    () => ({ ...({
      prompt: '',
      negative_prompt: '',
      width: 512,
      height: 512,
      steps: 30,
      cfg_scale: 7,
      seed: -1,
      sampler: 'euler_a',
      model: '',
      batch_size: 1,
      provider: 'comfyui' as const,
    }), ...defaultParams }),
    [defaultParams],
  );
  const providers = useImagegenStore((s) => s.providers);
  const providersState = useImagegenStore((s) => s.providersState);
  const providersError = useImagegenStore((s) => s.providersError);
  // P3-1019: the backend's own sentence, no longer concatenated into the one
  // above it in parentheses. See the field's doc comment in imagegenStore.ts.
  const providersErrorDetail = useImagegenStore((s) => s.providersErrorDetail);
  const generations = useImagegenStore((s) => s.generations);
  const fetchProviders = useImagegenStore((s) => s.fetchProviders);
  const generateImages = useImagegenStore((s) => s.generateImages);
  const enhancePrompt = useImagegenStore((s) => s.enhancePrompt);
  const setDefaultParams = useImagegenStore((s) => s.setDefaultParams);
  const openPanel = useContentPanelStore((s) => s.open);

  // -------------------------------------------------------------------------
  // FINISH.md P0-1635 — THE PROMPT FIELD IS A VIEW, NOT A SECOND BOX.
  //
  // This was `useState(data?.prefillPrompt ?? '')`. That made it the second of
  // two independent text boxes on one screen, which is the owner's own
  // complaint arriving one menu row over from where [[P0-1080]] answered it:
  // "code mode makes a second input text box rather than using the main chat
  // text box". Measured before the change -- panel field at x1217 y90, main
  // composer at x469 y539, the composer focused with the send arrow lit and
  // NOTHING on it saying Image Gen was armed.
  //
  // The prompt now lives in the store, so the composer and this field are two
  // views of one value. The field stays because it is what makes Enhance
  // Prompt, a seed re-roll and a parameter tweak possible; what it no longer is
  // is a competing place to type the FIRST prompt.
  //
  // The PARAMETERS below stay local, negative prompt included. See
  // `submitFromComposer` in imagegenStore.ts for why that is a decision and not
  // an omission.
  // -------------------------------------------------------------------------
  const prompt = useImagegenStore((s) => s.promptDraft);
  const setPrompt = useImagegenStore((s) => s.setPromptDraft);
  const composerSubmitSeq = useImagegenStore((s) => s.composerSubmitSeq);
  const [negativePrompt, setNegativePrompt] = useState(defaultRequest.negative_prompt);
  const [showNegative, setShowNegative] = useState(false);
  const [width, setWidth] = useState(defaultRequest.width);
  const [height, setHeight] = useState(defaultRequest.height);
  const [steps, setSteps] = useState(defaultRequest.steps);
  const [cfgScale, setCfgScale] = useState(defaultRequest.cfg_scale);
  const [seed, setSeed] = useState(defaultRequest.seed);
  const [sampler, setSampler] = useState(defaultRequest.sampler);
  const [model, setModel] = useState(defaultRequest.model);
  const [batchSize, setBatchSize] = useState(defaultRequest.batch_size);
  const [provider, setProvider] = useState<'comfyui' | 'sdwebui'>(defaultRequest.provider);
  const [isEnhancing, setIsEnhancing] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);

  // -------------------------------------------------------------------------
  // P0-1621 — "IS A GENERATION RUNNING" WAS STATED TWICE.
  //
  // This was `const [isGenerating, setIsGenerating] = useState(false)`: a
  // second statement of `generation.status === 'generating'`, which already
  // lives in the store and is already what the gallery, the history thumbnails
  // and the progress bar all read.
  //
  // The two statements disagree the moment the component instance changes.
  // `content-panel.tsx` renders this panel with no `key` and unmounts it when
  // another content type takes the panel, so: press Generate, open a file or a
  // diff in the content panel, come back mid-generation — fresh `useState`,
  // `false`, and **Generate is enabled over a job that is still running.**
  // Press it again and the backend gets a second generation the user did not
  // know they were starting. The store knew the whole time.
  //
  // The reading is narrow on purpose: the status of the ACTIVE generation, and
  // nothing else. A selector returning a string (or undefined) is referentially
  // stable, so this does not reintroduce the infinite re-render the
  // `defaultRequest` memo above exists to prevent.
  const activeStatus = useImagegenStore((s) =>
    s.activeGenerationId ? s.generations.get(s.activeGenerationId)?.status : undefined,
  );
  const storeIsGenerating = activeStatus === 'generating' || activeStatus === 'pending';

  // WHY THERE IS STILL ONE LOCAL FLAG, AND WHY IT IS NOT THE SAME FACT.
  //
  // `startGeneration` runs on the SSE `imagegen_start` event, so between the
  // press and the server naming the generation there is a window — a backend
  // URL resolution and a POST — in which the store legitimately knows of no
  // generation at all. Deriving the button purely from the store would leave
  // Generate enabled across that window and swap an eviction double-submit for
  // a double-click one.
  //
  // So this states a DIFFERENT fact: "this panel has a request open that the
  // server has not acknowledged". It is cleared the instant the store does
  // know (the effect below) as well as when the promise settles, so the two
  // are never both true for longer than one render — which is the test for
  // whether a second flag is a second fact or a second copy.
  const [awaitingAck, setAwaitingAck] = useState(false);
  useEffect(() => {
    if (storeIsGenerating) setAwaitingAck(false);
  }, [storeIsGenerating]);

  const isGenerating = storeIsGenerating || awaitingAck;

  // -------------------------------------------------------------------------
  // FINISH.md P0-1300 — A DELIVERED PROMPT ARRIVES EVEN WHEN THIS PANEL IS
  // ALREADY THE OCCUPANT.
  //
  // `prompt` is seeded by `useState(data?.prefillPrompt ?? '')`, which runs
  // ONCE, and `content-panel.tsx` renders this component with no `key`. So the
  // seed worked from the gallery -- `contentType` changes from
  // `imagegen-gallery` to `imagegen-prompt`, the old element unmounts, a fresh
  // one seeds -- and silently did NOT work from `/imagine` while the Image
  // Generator was already open: `open()` replaced `contentData`, this
  // component re-rendered with the new prop, and `useState` ignored it. The
  // composer had already cleared itself. The words were in neither box, and
  // nothing said so.
  //
  // A `key` ON THE ELEMENT WOULD ALSO "FIX" IT AND IS THE WRONG FIX. Remounting
  // discards the nine parameter values -- sampler, steps, CFG scale, seed,
  // width/height, batch size, model, provider, negative prompt -- that are the
  // entire reason this panel is not a duplicate of the chat composer. Losing
  // them to deliver a prompt trades one silent discard for a bigger one.
  //
  // WHY THE DEPENDENCY IS `data` AND NOT `data.prefillPrompt`.
  // `contentPanelStore.open` is the ONLY writer of `contentData` and builds a
  // fresh object on every call, so the prop's IDENTITY already is the delivery
  // stamp: one new object per delivery, and no new object without one. Keying
  // on the string instead would refuse a re-delivery of text the user had
  // since edited away. No new field on `ImagegenPromptContentData`, and no new
  // option on `open()` -- wave 57 refused `open(type, data, { force })` for
  // exactly the reason that would apply here.
  //
  // An empty or absent `prefillPrompt` is NOT a delivery and does not clear
  // what is typed: `open('imagegen-prompt', {})` is how the ＋ menu and the
  // gallery's empty state ask for this panel, and neither is a request to
  // discard a prompt in progress.
  // -------------------------------------------------------------------------
  // `setPrompt` joined this dependency list when P0-1635 moved the prompt into
  // the store: it used to be a `useState` setter, which the exhaustive-deps
  // rule knows is stable. The store action is stable too -- it is created once
  // in `create()` -- so naming it changes nothing about when this runs.
  useEffect(() => {
    if (data?.prefillPrompt) setPrompt(data.prefillPrompt);
  }, [data, setPrompt]);

  // Fetch providers on mount
  useEffect(() => {
    fetchProviders();
  }, [fetchProviders]);

  // Get models for the currently selected provider
  const availableModels = useMemo(() => {
    const p = providers.find((pr) => pr.provider === provider);
    return p?.models ?? [];
  }, [providers, provider]);

  // Auto-select first model if none selected
  useEffect(() => {
    if (!model && availableModels.length > 0) {
      setModel(availableModels[0].name);
    }
  }, [availableModels, model]);

  // P0-471. Ask the file store what this profile has already generated,
  // ONCE, on the first open. Without this the generation list is renderer
  // memory and nothing else: 52A restarted the packaged app on the same
  // profile, with a real PNG still on disk, and "Recent Generations"
  // was gone entirely.
  //
  // Gated on `restoreState === 'idle'` rather than on an empty list, because
  // an empty list is also the answer when the user genuinely has no images and
  // re-asking on every mount would be a request per panel open.
  const restoreState = useImagegenStore((s) => s.restoreState);
  const restoreError = useImagegenStore((s) => s.restoreError);
  const restoreGenerations = useImagegenStore((s) => s.restoreGenerations);
  useEffect(() => {
    if (restoreState === 'idle') void restoreGenerations();
  }, [restoreState, restoreGenerations]);

  // Generation history sorted by creation time (newest first)
  const generationHistory = useMemo(() => {
    const gens: Generation[] = [];
    for (const [, gen] of generations) {
      gens.push(gen);
    }
    return gens.sort((a, b) => b.createdAt - a.createdAt).slice(0, 20);
  }, [generations]);

  // Handlers
  const handleSizePreset = useCallback(
    (preset: { width: number; height: number }) => {
      setWidth(preset.width);
      setHeight(preset.height);
    },
    [],
  );

  const handleEnhancePrompt = useCallback(async () => {
    if (!prompt.trim() || isEnhancing) return;
    setIsEnhancing(true);
    try {
      const enhanced = await enhancePrompt(prompt);
      setPrompt(enhanced);
    } finally {
      setIsEnhancing(false);
    }
  }, [prompt, isEnhancing, enhancePrompt, setPrompt]);

  const handleGenerate = useCallback(async () => {
    if (!prompt.trim() || isGenerating) return;
    setGenerateError(null);
    setAwaitingAck(true);

    const request: GenerationRequest = {
      prompt: prompt.trim(),
      negative_prompt: negativePrompt.trim(),
      width,
      height,
      steps,
      cfg_scale: cfgScale,
      seed,
      sampler,
      model,
      batch_size: batchSize,
      provider,
    };

    // Save current params as defaults for next time
    setDefaultParams({
      negative_prompt: negativePrompt,
      width,
      height,
      steps,
      cfg_scale: cfgScale,
      sampler,
      batch_size: batchSize,
      provider,
    });

    try {
      await generateImages(request);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Generation failed';
      setGenerateError(message);
    } finally {
      // Only this panel's own request-open flag. Whether a generation is
      // RUNNING is the store's to say, and it says it on the generation.
      setAwaitingAck(false);
    }
  }, [
    prompt,
    negativePrompt,
    width,
    height,
    steps,
    cfgScale,
    seed,
    sampler,
    model,
    batchSize,
    provider,
    isGenerating,
    generateImages,
    setDefaultParams,
  ]);

  // -------------------------------------------------------------------------
  // FINISH.md P0-1635 — THE MAIN COMPOSER PRESSED ENTER.
  //
  // `submitFromComposer` stores the text and bumps a sequence number; this runs
  // the generation with the parameters this panel already holds. The parameters
  // therefore never have to travel, and the composer never has to learn that
  // sampler, steps or CFG exist.
  //
  // THE REF IS NOT DEFENSIVE. `content-panel.tsx` renders this component with no
  // `key` and unmounts it whenever another content type takes the panel, so a
  // fresh instance can mount against a sequence number that is already non-zero
  // from earlier in the session. Seeding the ref with the CURRENT value means a
  // remount is not a submission -- without it, re-opening the Image Generator
  // would start a generation nobody asked for, which is the same class of
  // unasked-for action [[P0-1082]] had to guard.
  // -------------------------------------------------------------------------
  const lastHandledSubmitSeq = React.useRef(composerSubmitSeq);
  useEffect(() => {
    if (composerSubmitSeq === lastHandledSubmitSeq.current) return;
    lastHandledSubmitSeq.current = composerSubmitSeq;
    void handleGenerate();
  }, [composerSubmitSeq, handleGenerate]);

  const handleHistoryClick = useCallback(
    (genId: string) => {
      openPanel('imagegen-gallery', { generationId: genId });
    },
    [openPanel],
  );

  // Provider availability indicator
  const activeProvider = providers.find((p) => p.provider === provider);
  const providerAvailable = activeProvider?.available ?? false;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Prompt section */}
      <div className="flex-1 overflow-y-auto p-4">
        {/* Main prompt */}
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <label
            className="block text-xs font-medium"
            style={{ color: 'var(--c-text-secondary)' }}
            htmlFor="imagegen-prompt"
          >
            Prompt
          </label>
          <FeatureTierTag featureId="image-generation" />
        </div>
        <textarea
          id="imagegen-prompt"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          // P0-1635. This used to read "A majestic mountain landscape at
          // sunset, photorealistic, 8k...". That sentence is an INVITATION TO
          // TYPE, and it sat on the box that was not the one a user was looking
          // at -- the audit typed this very example into the main composer and
          // watched it go to the chat. The invitation now lives on the composer,
          // as `imagegen.composerPlaceholder`, and this field says what it is
          // for instead. The string stays inline rather than going through
          // `t()` for the same reason its neighbours do: converting it would
          // drop this file below its i18n baseline mid-wave.
          placeholder="Sent from the message box below - edit here to adjust and generate again"
          className="mb-2 w-full resize-none rounded-lg border p-3 text-sm leading-relaxed focus:outline-none focus:ring-2"
          style={{
            backgroundColor: 'var(--c-bg-primary)',
            borderColor: 'var(--c-border)',
            color: 'var(--c-text-primary)',
            minHeight: '100px',
          }}
          rows={4}
        />

        {/* Enhance prompt button */}
        <button
          type="button"
          onClick={handleEnhancePrompt}
          disabled={!prompt.trim() || isEnhancing}
          className="mb-4 flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-40"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--c-accent) 12%, transparent)',
            color: 'var(--c-accent)',
          }}
          onMouseEnter={(e) => {
            if (!e.currentTarget.disabled) {
              e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-accent) 20%, transparent)';
            }
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-accent) 12%, transparent)';
          }}
        >
          {isEnhancing ? (
            <SpinnerIcon />
          ) : (
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2L2 7l10 5 10-5-10-5z" />
              <path d="M2 17l10 5 10-5" />
              <path d="M2 12l10 5 10-5" />
            </svg>
          )}
          {isEnhancing ? 'Enhancing...' : 'Enhance Prompt'}
        </button>

        {/* Negative prompt (collapsible) */}
        <button
          type="button"
          onClick={() => setShowNegative(!showNegative)}
          className="mb-2 flex w-full items-center gap-1.5 text-xs font-medium transition-colors"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          <svg
            className={`h-3 w-3 transition-transform ${showNegative ? 'rotate-90' : ''}`}
            viewBox="0 0 20 20"
            fill="currentColor"
          >
            <path fillRule="evenodd" d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z" clipRule="evenodd" />
          </svg>
          Negative Prompt
        </button>
        {showNegative && (
          <textarea
            value={negativePrompt}
            onChange={(e) => setNegativePrompt(e.target.value)}
            placeholder="blurry, low quality, deformed, ugly..."
            className="mb-4 w-full resize-none rounded-lg border p-3 text-xs leading-relaxed focus:outline-none focus:ring-2"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              borderColor: 'var(--c-border)',
              color: 'var(--c-text-primary)',
            }}
            rows={2}
          />
        )}

        {/* Separator */}
        <div className="mb-4" style={{ height: '0.5px', backgroundColor: 'var(--c-border)' }} />

        {/* Provider toggle */}
        <div className="mb-4">
          <label className="mb-1.5 block text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            Provider
          </label>
          <div className="flex gap-2">
            <ProviderButton
              label="ComfyUI"
              active={provider === 'comfyui'}
              available={providers.find((p) => p.provider === 'comfyui')?.available ?? false}
              color="#22c55e"
              onClick={() => setProvider('comfyui')}
            />
            <ProviderButton
              label="SD WebUI"
              active={provider === 'sdwebui'}
              available={providers.find((p) => p.provider === 'sdwebui')?.available ?? false}
              color="#3b82f6"
              onClick={() => setProvider('sdwebui')}
            />
          </div>
          {!providerAvailable && (
            <div
              className="mt-1.5 rounded-md border p-2.5 text-xs leading-relaxed"
              style={{
                borderColor: 'var(--c-border)',
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-secondary)',
              }}
            >
              <span style={{ color: 'var(--c-text-primary)', fontWeight: 600 }}>
                Image generation needs an image server.
              </span>{' '}
              {/* FINISH.md P3-75, 50V. `providersError` is set only when the
                  question could NOT be answered. A 404 — this backend
                  registers no imagegen routes — leaves it null, because that
                  is a determinate "no provider configured" and the third
                  branch already says so correctly. */}
              {/* FINISH.md P0-447 / P0-306 / P0-194 — CONFIGURATION, SAID AS
                  CONFIGURATION.

                  P0-306 put this sentence to the owner as a product decision
                  with two honest options: (a) accept it as configuration, the
                  same category as Settings -> Backend, or (b) build
                  `setup:install-comfyui`. (a) is right, and the reasoning
                  stands: RigRun cannot bundle a diffusion model, the payload
                  is multi-GB, and pointing RigRun at something the user
                  already runs is configuration.

                  WHAT (a) DOES NOT LICENCE IS AN IMPERATIVE. The old copy read
                  'Install ComfyUI (or Automatic1111 SD WebUI) ... start it'
                  and 'make sure ComfyUI or SD WebUI is running, then reopen
                  this panel' — three instructions to go and operate another
                  application, which is the errand the owner's rule forbids
                  whatever the category. The difference between configuration
                  and homework is not WHICH product is named, it is whether the
                  reader is given a JOB.

                  So the fact stays, the imperative goes, and the sentence ends
                  by naming what RigRun does instead: it looks for one by
                  itself. The dependency verdict and its argument now live in
                  scripts/homework-gate.mjs's DEPENDENCIES ledger, where a
                  reviewer meets them in a diff rather than discovering them
                  in a wave report. */}
              {providersError
                ? providersError
                : providers.length > 0
                  ? 'The image server RigRun is set to use did not answer. RigRun re-checks whenever this panel opens.'
                  : 'A diffusion backend is a separate, multi‑GB application, so RigRun does not carry one. Where ComfyUI or Automatic1111 SD WebUI is already running on this machine, RigRun finds it by itself and this panel turns on. Everything else in RigRun works without it.'}
              {/* P3-1019 -- the backend's own words, in their own block.

                  Its whole text used to be spliced into the sentence above,
                  inside parentheses, AND shown again as a toast that covered
                  the Generate button. Two envelopes, one error, three
                  renderings. Both sentences are kept in full and neither is
                  rewritten: what changed is that the reader meets the second
                  one as a quotation from the backend rather than mid-clause
                  in the first one, and meets it once. */}
              {providersErrorDetail && (
                <p
                  className="mt-2 text-[11px] leading-relaxed"
                  style={{
                    color: 'var(--c-text-secondary)',
                    borderLeft: '2px solid var(--c-border)',
                    paddingLeft: '8px',
                  }}
                  data-testid="imagegen-providers-error-detail"
                >
                  {providersErrorDetail}
                </p>
              )}
            </div>
          )}
        </div>

        {/*
          FINISH.md [[P3-1837]] -- THE CONTROLS THE SERVER'S OWN SENTENCE
          INVALIDATES.

          Resolution, Steps, CFG, Seed, Sampler, Model and Batch Size were all
          fully interactive over a capability the server refuses with a terminal
          501, and `Model` said 'No models available from selected provider'
          while still opening. Only the Generate button honoured
          `providerAvailable` -- honestly, with opacity 0.4 and
          cursor:not-allowed, which is the posture this block now shares.

          A `<fieldset disabled>` rather than twenty-five `disabled=` props: the
          HTML rule is that every form control inside a disabled fieldset is
          disabled, so a control added to this section later cannot be born
          live the way these were. Twenty-five copies of one condition is the
          duplicate-implementation class in a UI costume, and it is how the
          panel came to disagree with its own Generate button.

          NOT DONE HERE, and named rather than left to be found: the notice is
          still a paragraph in the middle of the panel rather than BEING the
          panel, and the ~9-probe burst on open and the React
          'Cannot update a component while rendering a different component'
          warning the row also records are separate defects in the store, not
          in this file's layout.
        */}
        <fieldset
          disabled={!providerAvailable}
          className="m-0 min-w-0 border-0 p-0"
          style={{ opacity: providerAvailable ? 1 : 0.4 }}
          data-testid="imagegen-parameters"
        >

        {/* Resolution presets */}
        {/* P3-1820. Pick-one-of-five, implemented as five plain `<button>`s:
            the chosen one was signalled by colour and a border and nothing
            else, so `querySelectorAll('[aria-checked]')` returned [] and a
            screen reader heard five unrelated buttons with no indication of
            which is in force. Same shape as P3-1005 on onboarding step 4, and
            the remedy is the one step 2 already uses — a named group whose
            members say whether they are chosen.

            NOT DONE, and said rather than left to be found: the full ARIA
            pattern also makes a radiogroup one tab stop with arrow-key
            selection. These keep their native button focus, so the tab count
            is unchanged. Nothing became harder to operate; what changed is that
            the tree now states which member holds. */}
        <div className="mb-4">
          <label id="imagegen-resolution-label" className="mb-1.5 block text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            {t('imagegen.resolutionLabel')}
          </label>
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-labelledby="imagegen-resolution-label">
            {SIZE_PRESETS.map((preset) => {
              const isActive = width === preset.width && height === preset.height;
              return (
                <button
                  key={preset.label}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  onClick={() => handleSizePreset(preset)}
                  className="rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1"
                  style={{
                    backgroundColor: isActive
                      ? 'color-mix(in srgb, var(--c-accent) 20%, transparent)'
                      : 'var(--c-bg-surface)',
                    color: isActive ? 'var(--c-accent)' : 'var(--c-text-secondary)',
                    border: `1px solid ${isActive ? 'var(--c-accent)' : 'var(--c-border)'}`,
                  }}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Steps slider */}
        <SliderControl
          label="Steps"
          value={steps}
          min={1}
          max={150}
          onChange={setSteps}
        />

        {/* CFG Scale slider */}
        <SliderControl
          label="CFG Scale"
          value={cfgScale}
          min={1}
          max={30}
          step={0.5}
          onChange={setCfgScale}
        />

        {/* Seed input */}
        {/* P3-1820, same class. */}
        <div className="mb-4">
          <label htmlFor="imagegen-seed" className="mb-1.5 block text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            Seed
            <span className="ml-1 font-normal" style={{ color: 'var(--c-text-tertiary)' }}>
              (-1 for random)
            </span>
          </label>
          <div className="flex gap-2">
            <input
              id="imagegen-seed"
              type="number"
              value={seed}
              onChange={(e) => setSeed(parseInt(e.target.value, 10) || -1)}
              className="w-full rounded-lg border px-3 py-1.5 text-xs focus:outline-none focus:ring-2"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                borderColor: 'var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
            />
            <button
              type="button"
              onClick={() => setSeed(-1)}
              className="shrink-0 rounded-lg border px-2 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-1"
              style={{
                backgroundColor: 'var(--c-bg-surface)',
                borderColor: 'var(--c-border)',
                color: 'var(--c-text-secondary)',
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
              }}
              title="Reset to random"
            >
              <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2.5 2v6h6M21.5 22v-6h-6" />
                <path d="M22 11.5A10 10 0 003.2 7.2M2 12.5a10 10 0 0018.8 4.2" />
              </svg>
            </button>
          </div>
        </div>

        {/* Sampler dropdown */}
        {/* P3-1820. The `<label>` carried no `htmlFor` and the `<select>` no
            `id`, so this control had NO ACCESSIBLE NAME: a screen reader
            announced "combobox, euler_a" and nothing about what it selects, and
            `getByRole('combobox', { name: /sampler/i })` threw. The p0-1300
            harness had to find it by its option values and said so in a comment
            rather than quietly coping — that comment is this row's origin. */}
        <div className="mb-4">
          <label
            htmlFor="imagegen-sampler"
            className="mb-1.5 block text-xs font-medium"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {t('imagegen.samplerLabel')}
          </label>
          <select
            id="imagegen-sampler"
            value={sampler}
            onChange={(e) => setSampler(e.target.value)}
            className="w-full rounded-lg border px-3 py-1.5 text-xs focus:outline-none focus:ring-2"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              borderColor: 'var(--c-border)',
              color: 'var(--c-text-primary)',
            }}
          >
            {SAMPLERS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>

        {/* Model selector */}
        {/* P3-1820, same defect one block down. The label is bound to the
            select only when there IS a select; when the list is empty the
            block renders a sentence instead and there is nothing to name. */}
        <div className="mb-4">
          <label
            htmlFor={availableModels.length > 0 ? 'imagegen-model' : undefined}
            className="mb-1.5 block text-xs font-medium"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {t('imagegen.modelLabel')}
          </label>
          {availableModels.length > 0 ? (
            <select
              id="imagegen-model"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="w-full rounded-lg border px-3 py-1.5 text-xs focus:outline-none focus:ring-2"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                borderColor: 'var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
            >
              {availableModels.map((m) => (
                <option key={m.filename} value={m.name}>
                  {m.name}
                </option>
              ))}
            </select>
          ) : (
            <p className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
              {/* FINISH.md P3-75, 50V. This read `providers.length === 0`,
                  which is the state a FAILED providers fetch leaves behind —
                  and the fetch swallowed its own failure. On a default install
                  `/v1/imagegen/providers` answers 404, so this line said
                  "Loading models..." for as long as the panel stayed open. It
                  now reads the question's state, not the answer's length. */}
              {providersState === 'loading'
                ? 'Loading models...'
                : 'No models available from selected provider'}
            </p>
          )}
        </div>

        {/* Batch size */}
        {/* P3-1820, same class. */}
        <div className="mb-4">
          <label id="imagegen-batch-label" className="mb-1.5 block text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            {t('imagegen.batchSizeLabel')}
          </label>
          <div className="flex gap-1.5" role="radiogroup" aria-labelledby="imagegen-batch-label">
            {[1, 2, 3, 4].map((bs) => (
              <button
                key={bs}
                type="button"
                role="radio"
                aria-checked={batchSize === bs}
                onClick={() => setBatchSize(bs)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1"
                style={{
                  backgroundColor: batchSize === bs
                    ? 'color-mix(in srgb, var(--c-accent) 20%, transparent)'
                    : 'var(--c-bg-surface)',
                  color: batchSize === bs ? 'var(--c-accent)' : 'var(--c-text-secondary)',
                  border: `1px solid ${batchSize === bs ? 'var(--c-accent)' : 'var(--c-border)'}`,
                }}
              >
                {bs}
              </button>
            ))}
          </div>
        </div>

        </fieldset>

        {/* Error display */}
        {generateError && (
          <div
            className="mb-4 rounded-lg px-3 py-2 text-xs"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
              color: 'var(--c-danger)',
            }}
            role="alert"
          >
            {generateError}
          </div>
        )}

        {/* Generation history */}
        {(generationHistory.length > 0 || (restoreState === 'unknown' && !!restoreError)) && (
          <div className="mt-2">
            <div className="mb-2" style={{ height: '0.5px', backgroundColor: 'var(--c-border)' }} />
            <label className="mb-2 block text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
              Recent Generations
            </label>
            {/* A restore that could not be performed is stated, not hidden
                behind a short list. P0-471: "could not ask" and "there is
                nothing" are different facts and this is the only place the
                first one can be said. */}
            {restoreState === 'unknown' && restoreError && (
              <p
                role="status"
                data-testid="imagegen-restore-warning"
                className="mb-2 text-[11px] leading-relaxed"
                style={{ color: 'var(--c-text-tertiary)' }}
              >
                {restoreError}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {generationHistory.map((gen) => (
                <HistoryThumbnail
                  key={gen.id}
                  generation={gen}
                  onClick={() => handleHistoryClick(gen.id)}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Generate button (fixed at bottom) */}
      <div
        className="shrink-0 border-t p-4"
        style={{ borderColor: 'var(--c-border)' }}
      >
        <button
          type="button"
          // P3-19: the harness had no way to name this button except by its
          // label, and its label is the thing that changes when it is pressed
          // ("Generate" -> "Generating..."). A spec holding it as
          // `button:has-text("Generate")` therefore lost the element at the
          // exact moment it wanted to observe it, and timed out on a
          // `textContent()` call that read like a product failure. A label is
          // also translated; a testid is not.
          data-testid="imagegen-generate"
          onClick={handleGenerate}
          disabled={!prompt.trim() || isGenerating || !providerAvailable}
          className="flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold transition-all focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-40"
          style={{
            background: 'linear-gradient(135deg, #8b5cf6, #3b82f6)',
            color: '#ffffff',
          }}
          onMouseEnter={(e) => {
            if (!e.currentTarget.disabled) {
              e.currentTarget.style.opacity = '0.9';
              e.currentTarget.style.transform = 'translateY(-1px)';
            }
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.opacity = '1';
            e.currentTarget.style.transform = 'translateY(0)';
          }}
        >
          {isGenerating ? (
            <>
              <SpinnerIcon />
              Generating...
            </>
          ) : (
            <>
              <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21,15 16,10 5,21" />
              </svg>
              Generate
            </>
          )}
        </button>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// SliderControl — reusable parameter slider
// ---------------------------------------------------------------------------

function SliderControl({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
}) {
  // P3-1820. `<label>{label}</label>` with no `htmlFor` beside an `<input>`
  // with no `id` is decorative text, not a name: `getByRole('slider', { name:
  // /steps/i })` threw on both instances of this control. `useId` is used
  // rather than a new `id` PROP because the id is an implementation detail of
  // the association, and a prop would be one more option on a primitive that
  // every caller then has to remember to pass correctly.
  const inputId = useId();
  return (
    <div className="mb-4">
      <div className="mb-1.5 flex items-center justify-between">
        <label htmlFor={inputId} className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
          {label}
        </label>
        <span className="text-xs font-mono" style={{ color: 'var(--c-text-tertiary)' }}>
          {value}
        </span>
      </div>
      <input
        id={inputId}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="imagegen-slider w-full"
        style={{
          accentColor: 'var(--c-accent)',
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// ProviderButton — toggle button for ComfyUI / SD WebUI
// ---------------------------------------------------------------------------

function ProviderButton({
  label,
  active,
  available,
  color,
  onClick,
}: {
  label: string;
  active: boolean;
  available: boolean;
  color: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex flex-1 items-center justify-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1"
      style={{
        backgroundColor: active
          ? `color-mix(in srgb, ${color} 15%, transparent)`
          : 'var(--c-bg-surface)',
        borderColor: active ? color : 'var(--c-border)',
        color: active ? color : 'var(--c-text-secondary)',
      }}
    >
      <span
        className="h-1.5 w-1.5 rounded-full"
        style={{ backgroundColor: available ? '#22c55e' : '#ef4444' }}
      />
      {label}
    </button>
  );
}

// ---------------------------------------------------------------------------
// HistoryThumbnail — small clickable preview of a past generation
// ---------------------------------------------------------------------------

function HistoryThumbnail({
  generation,
  onClick,
}: {
  generation: Generation;
  onClick: () => void;
}) {
  // P0-471 added three user-facing strings to this component (a title, an
  // aria-label and an alt). This file sits in i18n-gate's unconverted
  // baseline at 22 strings, so they took it to 25 and the gate went red.
  //
  // Raising the baseline would have been the wrong repair: the baseline
  // records strings awaiting conversion and can only shrink, and these are
  // ADDITIONS, not the deletions a re-baseline is for. So these three are
  // converted and the other 22 stay baselined -- the file now has the hook,
  // which makes the rest a mechanical follow-on rather than a new decision.
  //
  // These three matter more than most: a product shipping Arabic RTL had an
  // accessible name, a tooltip and an alt text that were English-only on the
  // ONLY affordance leading to the gallery.
  const { t } = useTranslation('chat');
  const isComplete = generation.status === 'complete';
  const isError = generation.status === 'error';
  const isGenerating = generation.status === 'generating' || generation.status === 'pending';

  return (
    <button
      type="button"
      onClick={onClick}
      className="group relative h-16 w-16 shrink-0 overflow-hidden rounded-lg border transition-all focus-visible:outline-none focus-visible:ring-2"
      style={{
        borderColor: 'var(--c-border)',
        backgroundColor: 'var(--c-bg-surface)',
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.borderColor = 'var(--c-accent)';
        e.currentTarget.style.transform = 'scale(1.05)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.borderColor = 'var(--c-border)';
        e.currentTarget.style.transform = 'scale(1)';
      }}
      // A restored generation has no prompt (P0-471), so the tooltip falls back
      // to the stored filename rather than rendering an empty title attribute.
      title={generation.request.prompt.slice(0, 100)
        || generation.restoredFilename
        || t('imagegen.thumbnailFallback')}
      // P0-471. This button was the ONLY affordance leading to the gallery and
      // it had no accessible name at all -- just a `title` -- which is why
      // 52A's driver reported "no control matching a generation card, a
      // gallery, or 'Select image N' was present" while "Recent Generations"
      // was on screen with thumbnails under it. The instrument was not wrong
      // about what it could address.
      aria-label={t('imagegen.openGeneratedImage', {
        name: generation.request.prompt.slice(0, 60)
          || generation.restoredFilename
          || generation.id,
      })}
      data-testid="imagegen-history-thumbnail"
    >
      {/* ---------------------------------------------------------------
          FINISH.md P0-471 -- THE FIRST IMAGE THIS PRODUCT EVER MADE, AND
          THE THUMBNAIL SHOWED A DRAWING OF A MOUNTAIN INSTEAD.

          52A measured **zero `<img>` elements document-wide for 180 seconds**
          after a generation that really did write a valid PNG to disk. The
          cause is right here and it is not subtle: on `isComplete &&
          images.length > 0` -- the SUCCESS branch -- this rendered a static
          inline SVG of a picture frame. A placeholder, permanently, for the
          one state where the real bytes exist.

          Everything needed was already built: `AuthenticatedImage` fetches
          `/v1/files/{id}` with the bearer token an `<img>` tag cannot send
          (P0-241), and `content-panel-imagegen-gallery.tsx` already uses it
          for exactly this file id. This component simply never called it.
          --------------------------------------------------------------- */}
      {isComplete && generation.images.length > 0 ? (
        <AuthenticatedImage
          src={`/v1/files/${generation.images[0].file_id}`}
          alt={generation.request.prompt.slice(0, 60)
            || generation.restoredFilename
            || t('imagegen.thumbnailFallback')}
          className="h-full w-full object-cover"
        />
      ) : isError ? (
        <div className="flex h-full w-full items-center justify-center">
          <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="var(--c-danger)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" />
            <line x1="15" y1="9" x2="9" y2="15" />
            <line x1="9" y1="9" x2="15" y2="15" />
          </svg>
        </div>
      ) : isGenerating ? (
        <div className="flex h-full w-full items-center justify-center">
          <SpinnerIcon />
        </div>
      ) : (
        <div
          className="flex h-full w-full items-center justify-center text-xs"
          style={{ color: 'var(--c-text-tertiary)' }}
        >
          ...
        </div>
      )}

      {/* Progress overlay for generating */}
      {isGenerating && (
        <div
          className="absolute bottom-0 left-0 h-1 transition-all"
          style={{
            width: `${generation.progress * 100}%`,
            background: 'linear-gradient(90deg, #8b5cf6, #3b82f6)',
          }}
        />
      )}
    </button>
  );
}

// ---------------------------------------------------------------------------
// SpinnerIcon
// ---------------------------------------------------------------------------

function SpinnerIcon() {
  return (
    <svg
      className="h-4 w-4 animate-spin"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
    </svg>
  );
}
