// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from '@/lib/use-translation';
import { downloadFromBackend } from '@/lib/download-file';
import { saveOutcomeNotice, saveFailureReason } from '@/lib/save-outcome';
import { useImagegenStore, type Generation, type GeneratedImage } from '@/stores/imagegenStore';
import { useContentPanelStore, type ImagegenGalleryContentData } from '@/stores/contentPanelStore';
import { getBackendUrlAsync } from '@/lib/api';
import { AuthenticatedImage } from '@/components/authenticated-image';

// ---------------------------------------------------------------------------
// ContentPanelImagegenGallery
//
// Full-panel gallery view for generated images. Shows a masonry-style grid
// of all generated images, with click-to-zoom, image info sidebar, download,
// seed copy, and generation history navigation.
//
// Mirrors the ContentPanelFilesGallery pattern.
// ---------------------------------------------------------------------------

interface ContentPanelImagegenGalleryProps {
  data?: ImagegenGalleryContentData;
}

export const ContentPanelImagegenGallery = React.memo(function ContentPanelImagegenGallery({
  data,
}: ContentPanelImagegenGalleryProps) {
  const { t } = useTranslation('chat');
  const generations = useImagegenStore((s) => s.generations);
  const generateImages = useImagegenStore((s) => s.generateImages);
  const openPanel = useContentPanelStore((s) => s.open);

  const [selectedImageIndex, setSelectedImageIndex] = useState(0);
  const [showFullSize, setShowFullSize] = useState(false);

  // Get the target generation (from data prop or the active one)
  const targetGenId = data?.generationId ?? useImagegenStore.getState().activeGenerationId;
  const generation = targetGenId ? generations.get(targetGenId) ?? null : null;

  // All generations sorted by creation time (newest first), for the history strip
  const allGenerations = useMemo(() => {
    const gens: Generation[] = [];
    for (const [, gen] of generations) {
      gens.push(gen);
    }
    return gens.sort((a, b) => b.createdAt - a.createdAt);
  }, [generations]);

  const selectedImage = generation?.images[selectedImageIndex] ?? null;

  const handleImageSelect = useCallback((index: number) => {
    setSelectedImageIndex(index);
    setShowFullSize(false);
  }, []);

  const handleGenerationSelect = useCallback(
    (genId: string) => {
      openPanel('imagegen-gallery', { generationId: genId });
      setSelectedImageIndex(0);
      setShowFullSize(false);
    },
    [openPanel],
  );

  // P0-241. This used to resolve the backend origin into `fileBase` first and
  // show a placeholder icon until it arrived -- FOREVER when the resolved value
  // is legitimately '' , which is what SAME_ORIGIN is in the browser and under
  // the dev server. Measured in the e2e harness: four tiles, four placeholder
  // SVGs, zero <img> elements, with `rigrun_backend_url` set. The comment this
  // replaces claimed to have FIXED that.
  //
  // AuthenticatedImage resolves a bare path itself, so the origin no longer
  // belongs in the render path. `getBackendUrlAsync` is still used below by the
  // download bridge, which genuinely needs an absolute URL.
  const imageSrc = useCallback(
    (image: GeneratedImage) => `/v1/files/${image.file_id}`,
    [],
  );

  // FINISH.md P3-72 (3): cross-origin <a download> is a blocked navigation in
  // Electron. Bytes first, blob URL second, and a visible reason on failure.
  //
  // P0-167: under the packaged `app://` origin the blob URL wrote nothing at
  // all. The bytes now reach the shell's save bridge, whose answer has three
  // shapes; a dismissed dialog is reported as a dismissed dialog.
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const handleDownload = useCallback(
    async (image: GeneratedImage) => {
      setDownloadError(null);
      setDownloadNotice(null);
      const baseUrl = await getBackendUrlAsync();
      try {
        const outcome = await downloadFromBackend({
          path: `${baseUrl}/v1/files/${image.file_id}`,
          filename: `generated-${image.file_id}.png`,
          mimeType: 'image/png',
        });
        setDownloadNotice(saveOutcomeNotice(outcome));
      } catch (e) {
        setDownloadError(saveFailureReason(e));
      }
    },
    [],
  );

  const handleCopySeed = useCallback(async (seed: number) => {
    try {
      await navigator.clipboard.writeText(String(seed));
    } catch {
      // Clipboard access may be restricted
    }
  }, []);

  // -------------------------------------------------------------------------
  // P0-1620 — THIS BUTTON SAID "Use as img2img" AND DID NOT DO IMG2IMG.
  //
  // What it does, and always did, is copy the prompt into the prompt panel.
  // `GenerationRequest` carries `source_image_path` and `denoising_strength`
  // and this handler set NEITHER, so the selected image never reached the
  // request. On a RESTORED generation (P0-471) it copied the empty string, so
  // the button opened a blank panel and nothing else — a control whose label
  // names a capability, pressed by someone who wanted that capability, doing
  // something else entirely and saying nothing.
  //
  // IT IS RENAMED RATHER THAN WIRED, and the reason is three measured facts
  // about the wire it would have to use, not a preference:
  //
  //   1. `ComfyUIProvider.Generate` (`go-server/internal/imagegen/comfyui.go`)
  //      answers `if req.IsImg2Img() { return nil, fmt.Errorf("img2img is not
  //      yet supported for ComfyUI provider") }` — and ComfyUI is this panel's
  //      DEFAULT provider (`DEFAULT_GENERATION_PARAMS.provider`). Wiring the
  //      button would hand the default user a guaranteed error.
  //   2. The only way to name a source image is `SourceImagePath`, which
  //      `sdwebui.go:325` passes to `os.ReadFile` verbatim. That is a
  //      SERVER-LOCAL filesystem path chosen by the client. The renderer holds
  //      a `file_id`, not a path, and must not learn to send paths: filed
  //      separately as an out-of-scope server defect.
  //   3. Making the renderer able to name a source image means a second way of
  //      naming one alongside `source_image_path` — a new option on the
  //      request every provider reads. Waves 57 and 58 removed two options from
  //      shared primitives; this lane does not add a third.
  //
  // So the control states what it does. When there is no prompt to reuse it is
  // not rendered at all (see the call site) rather than rendered inert, which
  // is the same choice "Copy Seed" beside it already makes.
  // -------------------------------------------------------------------------
  const reusablePrompt = generation?.request.prompt.trim() ?? '';
  const handleReusePrompt = useCallback(() => {
    if (!reusablePrompt) return;
    openPanel('imagegen-prompt', {
      prefillPrompt: reusablePrompt,
    });
  }, [reusablePrompt, openPanel]);

  // Empty state
  if (!generation) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6">
        <svg
          width="48"
          height="48"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--c-text-secondary)"
          strokeWidth="1"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <polyline points="21,15 16,10 5,21" />
        </svg>
        <p className="mt-4 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          No images generated yet
        </p>
        <p className="mt-1 text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
          Use the Image Gen toggle to create images
        </p>
        <button
          type="button"
          onClick={() => openPanel('imagegen-prompt', {})}
          className="mt-4 rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
          style={{
            background: 'linear-gradient(135deg, #8b5cf6, #3b82f6)',
            color: '#ffffff',
          }}
          onMouseEnter={(e) => { e.currentTarget.style.opacity = '0.9'; }}
          onMouseLeave={(e) => { e.currentTarget.style.opacity = '1'; }}
        >
          Open Image Generator
        </button>
      </div>
    );
  }

  const isGenerating = generation.status === 'generating' || generation.status === 'pending';
  const isComplete = generation.status === 'complete';
  const isError = generation.status === 'error';

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Main image view */}
      <div className="flex-1 overflow-y-auto">
        {/* Generating progress */}
        {isGenerating && (
          <div className="p-4">
            <div className="flex flex-col items-center gap-3 py-8">
              <div className="relative">
                <svg className="h-12 w-12 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ color: '#8b5cf6' }}>
                  <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
                </svg>
              </div>
              <p className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
                Generating...
              </p>
              <div className="w-full max-w-xs">
                <div
                  className="h-2 overflow-hidden rounded-full"
                  style={{ backgroundColor: 'var(--c-bg-hover)' }}
                >
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${Math.max(generation.progress * 100, 2)}%`,
                      background: 'linear-gradient(90deg, #8b5cf6, #3b82f6)',
                    }}
                  />
                </div>
                <div className="mt-1.5 flex justify-between text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                  <span>Step {generation.currentStep}/{generation.totalSteps}</span>
                  <span>{Math.round(generation.progress * 100)}%</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Error state */}
        {isError && (
          <div className="p-4">
            <div
              className="rounded-lg p-4"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
              }}
            >
              <div className="flex items-start gap-2">
                <svg className="mt-0.5 h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="var(--c-danger)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
                <div>
                  <p className="text-sm font-medium" style={{ color: 'var(--c-danger)' }}>
                    Generation Failed
                  </p>
                  <p className="mt-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                    {generation.error ?? 'An unknown error occurred'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  generateImages(generation.request).catch(() => {});
                }}
                className="mt-3 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--c-danger) 20%, transparent)',
                  color: 'var(--c-danger)',
                }}
              >
                Retry
              </button>
            </div>
          </div>
        )}

        {/* Image gallery grid */}
        {isComplete && generation.images.length > 0 && (
          <div className="p-3">
            {/* Full-size selected image */}
            {selectedImage && showFullSize && (
              <div className="mb-3">
                <button
                  type="button"
                  onClick={() => setShowFullSize(false)}
                  className="mb-2 flex items-center gap-1 text-xs transition-colors"
                  style={{ color: 'var(--c-text-secondary)' }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--c-text-primary)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--c-text-secondary)'; }}
                >
                  <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M19 12H5M12 19l-7-7 7-7" />
                  </svg>
                  Back to grid
                </button>
                <div
                  className="overflow-hidden rounded-xl"
                  style={{
                    backgroundColor: 'var(--c-bg-hover)',
                    aspectRatio: `${selectedImage.width} / ${selectedImage.height}`,
                  }}
                >
                  {/* P0-241 / P3-99(2): /v1/files/{id} needs a bearer token
                      and an <img> tag cannot send one. */}
                  <AuthenticatedImage
                    src={imageSrc(selectedImage)}
                    alt={generation?.request.prompt ?? 'Generated image'}
                    className="h-full w-full object-contain"
                  />
                </div>
              </div>
            )}

            {/* Masonry grid */}
            {!showFullSize && (
              <div
                className="grid gap-2"
                style={{
                  gridTemplateColumns: generation.images.length === 1
                    ? '1fr'
                    : 'repeat(2, 1fr)',
                }}
              >
                {generation.images.map((img, i) => (
                  <GalleryImage
                    key={img.file_id}
                    image={img}
                    selected={i === selectedImageIndex}
                    onClick={() => {
                      handleImageSelect(i);
                      setShowFullSize(true);
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* Image info sidebar */}
        {isComplete && selectedImage && (
          <div
            className="border-t p-4"
            style={{ borderColor: 'var(--c-border)' }}
          >
            {/* ---------------------------------------------------------------
                FINISH.md P0-1302 — A RESTORED GENERATION DOES NOT PRINT THE
                STORE'S DEFAULTS AS THE PARAMETERS THAT PRODUCED IT.

                `imagegenStore.restoreGenerations` rebuilds a generation from
                `GET /v1/files` and says so in its own comment: "What a
                restored Generation deliberately does NOT claim: its prompt,
                its seed, its sampler, its step count or its dimensions."
                It then fills `request` with `DEFAULT_GENERATION_PARAMS`
                because `Generation.request` is not optional -- and this panel
                printed that filler straight into an info sidebar as fact:
                `Sampler euler_a`, `Steps 30`, `CFG Scale 7`, `Size 0x0`,
                `Seed random`, `Provider ComfyUI`, beside a real picture.

                `restored` was declared for exactly this and, before this
                block, was read NOWHERE in this file. P0-471 hardened the
                THUMBNAIL -- "0x0 over a picture that plainly has a size is a
                measurement claim the product cannot back" -- and left the
                sidebar that the thumbnail opens saying the same thing in
                seven more fields.

                This is not a cosmetic fix. The audit named the provenance
                discipline (estimated / measured here / measured elsewhere)
                one of the three best things in the product; defaults printed
                as measurements is that discipline inverted on the one surface
                where the user is asking how a picture was made.
                --------------------------------------------------------------- */}
            {generation.restored ? (
              <div className="mb-3">
                <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
                  {t('imagegen.restored.label')}
                </label>
                <p className="text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
                  {t('imagegen.restored.paramsNotRecorded')}
                </p>
                {generation.restoredFilename && (
                  <div className="mt-2">
                    <ParamDisplay
                      label={t('imagegen.restored.filename')}
                      value={generation.restoredFilename}
                    />
                  </div>
                )}
              </div>
            ) : (
              <>
            {/* Prompt */}
            <div className="mb-3">
              <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
                Prompt
              </label>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--c-text-primary)' }}>
                {generation.request.prompt}
              </p>
            </div>

            {/* Negative Prompt */}
            {generation.request.negative_prompt && (
              <div className="mb-3">
                <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
                  Negative Prompt
                </label>
                <p className="text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
                  {generation.request.negative_prompt}
                </p>
              </div>
            )}

            {/* Generation params */}
            <div className="mb-3 grid grid-cols-2 gap-2">
              <ParamDisplay label="Model" value={generation.request.model} />
              <ParamDisplay label="Sampler" value={generation.request.sampler} />
              <ParamDisplay label="Steps" value={String(generation.request.steps)} />
              <ParamDisplay label="CFG Scale" value={String(generation.request.cfg_scale)} />
              <ParamDisplay label="Size" value={`${generation.request.width}x${generation.request.height}`} />
              <ParamDisplay
                label="Seed"
                value={generation.seed !== null ? String(generation.seed) : 'random'}
              />
              {generation.duration !== null && (
                <ParamDisplay label="Duration" value={`${(generation.duration / 1000).toFixed(1)}s`} />
              )}
              <ParamDisplay label="Provider" value={generation.request.provider === 'comfyui' ? 'ComfyUI' : 'SD WebUI'} />
            </div>
              </>
            )}

            {/* Action buttons */}
            <div className="flex flex-wrap gap-2">
              <GalleryActionButton
                label="Download"
                icon={
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                }
                onClick={() => handleDownload(selectedImage)}
              />
        {downloadError && (
          <p role="alert" className="mt-1 text-[10px]" style={{ color: 'var(--c-danger)' }}>
            {downloadError}
          </p>
        )}
        {downloadNotice && (
          <p role="status" className="mt-1 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {downloadNotice}
          </p>
        )}
              {generation.seed !== null && generation.seed !== -1 && (
                <GalleryActionButton
                  label="Copy Seed"
                  icon={
                    <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                      <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
                    </svg>
                  }
                  onClick={() => handleCopySeed(generation.seed!)}
                />
              )}
              {/* P0-1620. Named for what it does, and absent when there is
                  nothing to do — a restored generation knows its file and not
                  its prompt, and this used to copy that empty string. */}
              {reusablePrompt && (
                <GalleryActionButton
                  label={t('imagegen.reusePrompt')}
                  icon={
                    <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 2v6h-6" />
                      <path d="M3 12a9 9 0 0115-6.7L21 8" />
                      <path d="M3 22v-6h6" />
                      <path d="M21 12a9 9 0 01-15 6.7L3 16" />
                    </svg>
                  }
                  onClick={handleReusePrompt}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {/* Generation history strip (bottom) */}
      {allGenerations.length > 1 && (
        <div
          className="shrink-0 border-t px-3 py-2"
          style={{ borderColor: 'var(--c-border)' }}
        >
          <label className="mb-1.5 block text-[10px] font-medium uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
            History
          </label>
          <div className="flex gap-1.5 overflow-x-auto pb-1">
            {allGenerations.map((gen) => (
              <HistoryStripItem
                key={gen.id}
                generation={gen}
                active={gen.id === generation?.id}
                onClick={() => handleGenerationSelect(gen.id)}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// GalleryImage — clickable image in the masonry grid
// ---------------------------------------------------------------------------

function GalleryImage({
  image,
  selected,
  onClick,
}: {
  image: GeneratedImage;
  selected: boolean;
  onClick: () => void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <button
      type="button"
      onClick={onClick}
      className="relative overflow-hidden rounded-xl transition-all focus-visible:outline-none focus-visible:ring-2"
      style={{
        // P0-471. A generation RESTORED from the file store has no dimensions:
        // P3-498 declared Width/Height an explicit non-goal on the image
        // metadata, so the file record genuinely does not carry them and this
        // component is handed 0. `aspectRatio: '0 / 0'` is invalid CSS and
        // collapses the tile. A square box is a LAYOUT default, not a claim
        // about the image -- which is why the dimension badge below is omitted
        // rather than given the same fallback.
        aspectRatio: image.width > 0 && image.height > 0
          ? `${image.width} / ${image.height}`
          : '1 / 1',
        backgroundColor: 'var(--c-bg-hover)',
        border: selected
          ? '2px solid var(--c-accent)'
          : '2px solid transparent',
        transform: hovered ? 'scale(1.02)' : 'scale(1)',
        boxShadow: hovered ? '0 4px 12px rgba(0,0,0,0.15)' : '0 1px 3px rgba(0,0,0,0.1)',
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      aria-label={`Select image ${image.index + 1}`}
    >
      {/* P0-241 / P3-99(2): a bearer token an <img> tag cannot send. */}
      <AuthenticatedImage
        src={`/v1/files/${image.file_id}`}
        alt={`Generated image ${image.index + 1}`}
        className="h-full w-full object-cover"
      />

      {/* Hover zoom icon */}
      {hovered && (
        <div
          className="absolute inset-0 flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.25)' }}
        >
          <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
            <line x1="11" y1="8" x2="11" y2="14" />
            <line x1="8" y1="11" x2="14" y2="11" />
          </svg>
        </div>
      )}

      {/* Dimensions badge. P0-471: shown only when the dimensions are KNOWN.
          A restored image's are not, and "0x0" over a picture that plainly has
          a size is a measurement claim the product cannot back. */}
      {image.width > 0 && image.height > 0 && (
        <div
          className="absolute bottom-1 right-1 rounded px-1 py-0.5 text-[10px] font-mono"
          style={{ backgroundColor: 'rgba(0,0,0,0.6)', color: '#fff' }}
        >
          {image.width}x{image.height}
        </div>
      )}
    </button>
  );
}

// ---------------------------------------------------------------------------
// ParamDisplay — key-value display for generation parameters
// ---------------------------------------------------------------------------

function ParamDisplay({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <span className="text-[10px] font-medium" style={{ color: 'var(--c-text-tertiary)' }}>
        {label}
      </span>
      <p className="truncate text-xs" style={{ color: 'var(--c-text-primary)' }}>
        {value || '-'}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// GalleryActionButton — action buttons in the info sidebar
// ---------------------------------------------------------------------------

function GalleryActionButton({
  label,
  icon,
  onClick,
}: {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1"
      style={{
        backgroundColor: 'var(--c-bg-surface)',
        borderColor: 'var(--c-border)',
        color: 'var(--c-text-secondary)',
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
        e.currentTarget.style.color = 'var(--c-text-primary)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
        e.currentTarget.style.color = 'var(--c-text-secondary)';
      }}
    >
      {icon}
      {label}
    </button>
  );
}

// ---------------------------------------------------------------------------
// HistoryStripItem — small thumbnail in the history strip
// ---------------------------------------------------------------------------

function HistoryStripItem({
  generation,
  active,
  onClick,
}: {
  generation: Generation;
  active: boolean;
  onClick: () => void;
}) {
  const isComplete = generation.status === 'complete';
  const isError = generation.status === 'error';
  const isGenerating = generation.status === 'generating' || generation.status === 'pending';

  return (
    <button
      type="button"
      onClick={onClick}
      className="relative h-12 w-12 shrink-0 overflow-hidden rounded-lg transition-all focus-visible:outline-none focus-visible:ring-1"
      style={{
        backgroundColor: 'var(--c-bg-surface)',
        border: active ? '2px solid var(--c-accent)' : '1px solid var(--c-border)',
      }}
      onMouseEnter={(e) => {
        if (!active) e.currentTarget.style.borderColor = 'var(--c-accent)';
      }}
      onMouseLeave={(e) => {
        if (!active) e.currentTarget.style.borderColor = 'var(--c-border)';
      }}
      title={generation.request.prompt.slice(0, 80)}
    >
      {isComplete && (
        <div className="flex h-full w-full items-center justify-center">
          <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="var(--c-text-tertiary)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
            <circle cx="8.5" cy="8.5" r="1.5" />
            <polyline points="21,15 16,10 5,21" />
          </svg>
        </div>
      )}
      {isError && (
        <div className="flex h-full w-full items-center justify-center">
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="var(--c-danger)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" />
            <line x1="15" y1="9" x2="9" y2="15" />
            <line x1="9" y1="9" x2="15" y2="15" />
          </svg>
        </div>
      )}
      {isGenerating && (
        <div className="flex h-full w-full items-center justify-center">
          <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="var(--c-accent)" strokeWidth="2">
            <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
          </svg>
        </div>
      )}
      {/* Progress bar */}
      {isGenerating && (
        <div
          className="absolute bottom-0 left-0 h-0.5"
          style={{
            width: `${generation.progress * 100}%`,
            background: 'linear-gradient(90deg, #8b5cf6, #3b82f6)',
          }}
        />
      )}
    </button>
  );
}
