// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useMemo, useState } from 'react';
import { useImagegenStore, type Generation, type GeneratedImage } from '@/stores/imagegenStore';
import { useTranslation } from '@/lib/use-translation';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { AuthenticatedImage } from '@/components/authenticated-image';

// ---------------------------------------------------------------------------
// ImagegenMessageBlock
//
// Inline block rendered inside assistant message bubbles showing image
// generation progress and results. During generation shows a progress bar;
// after completion shows a thumbnail grid of generated images.
//
// Mirrors the pattern of CodegenMessageBlock.
// ---------------------------------------------------------------------------

// A Generation as this component displays it: every field of the store's
// Generation, but with the widened status that includes 'unknown'. Declared
// here rather than in the store because 'unknown' is a rendering state -- the
// store never produces it, only reconstruction from persisted metadata does.
type DisplayGeneration = Omit<Generation, 'status'> & { status: DisplayStatus };

interface ImagegenMessageBlockProps {
  imagegen: {
    generation_id?: string;
    status?: string;
    prompt?: string;
    model?: string;
    provider?: string;
    seed?: number;
    steps?: number;
    duration?: number;
    images?: Array<{ file_id: string; width: number; height: number }>;
    error?: string;
    progress?: number;
    currentStep?: number;
    totalSteps?: number;
  };
}

export const ImagegenMessageBlock = React.memo(function ImagegenMessageBlock({
  imagegen,
}: ImagegenMessageBlockProps) {
  const { t } = useTranslation('chat');
  const generationId = imagegen.generation_id ?? '';

  // Try live store first (for streaming progress), fall back to metadata
  const liveGeneration = useImagegenStore((s) => s.generations.get(generationId) ?? null);
  const generateImages = useImagegenStore((s) => s.generateImages);
  const openPanel = useContentPanelStore((s) => s.open);

  // Build effective generation data from live store or persisted metadata
  const generation = useMemo((): DisplayGeneration | null => {
    if (liveGeneration) return liveGeneration;
    if (!generationId) return null;

    // Reconstruct from persisted metadata
    return {
      id: generationId,
      request: {
        prompt: imagegen.prompt ?? '',
        negative_prompt: '',
        width: 512,
        height: 512,
        steps: imagegen.steps ?? 30,
        cfg_scale: 7,
        seed: imagegen.seed ?? -1,
        sampler: 'euler_a',
        model: imagegen.model ?? '',
        batch_size: 1,
        provider: (imagegen.provider as 'comfyui' | 'sdwebui') ?? 'comfyui',
      },
      status: narrowStatus(imagegen.status),
      progress: imagegen.progress ?? (imagegen.status === 'complete' ? 1.0 : 0),
      currentStep: imagegen.currentStep ?? imagegen.steps ?? 0,
      totalSteps: imagegen.totalSteps ?? imagegen.steps ?? 30,
      images: (imagegen.images ?? []).map((img, i) => ({
        ...img,
        index: i,
      })),
      seed: imagegen.seed ?? null,
      duration: imagegen.duration ?? null,
      error: imagegen.error ?? null,
      createdAt: Date.now(),
    };
  }, [liveGeneration, generationId, imagegen]);

  if (!generation) return null;

  const isGenerating = generation.status === 'generating' || generation.status === 'pending';
  const isComplete = generation.status === 'complete';
  const isError = generation.status === 'error';
  const isUnknown = !isGenerating && !isComplete && !isError;

  return (
    <div
      className="my-2 rounded-xl border"
      style={{
        backgroundColor: 'var(--c-bg-primary)',
        borderColor: 'var(--c-border)',
      }}
    >
      {/* Header */}
      <div
        className="flex items-center gap-2 px-3 py-2"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        <ImagegenIcon />
        <span className="flex-1 text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
          Image Generation
        </span>
        {generation.request.provider && (
          <ProviderBadge provider={generation.request.provider} />
        )}
      </div>

      {/* Progress state */}
      {isGenerating && (
        <div className="px-3 py-3">
          {/* Progress bar */}
          <div className="mb-2 flex items-center gap-2">
            <div
              className="h-2 flex-1 overflow-hidden rounded-full"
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
            <span className="shrink-0 text-xs font-mono" style={{ color: 'var(--c-text-secondary)' }}>
              {Math.round(generation.progress * 100)}%
            </span>
          </div>

          {/* Step count */}
          <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            <svg className="h-3.5 w-3.5 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
            </svg>
            Step {generation.currentStep} / {generation.totalSteps}
          </div>

          {/* Prompt (truncated) */}
          {generation.request.prompt && (
            <p className="mt-2 truncate text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
              {generation.request.prompt}
            </p>
          )}
        </div>
      )}

      {/* Complete state — image grid */}
      {isComplete && generation.images.length > 0 && (
        <div className="p-3">
          <ImageGrid
            images={generation.images}
            generationId={generation.id}
            onImageClick={(genId) => {
              openPanel('imagegen-gallery', { generationId: genId });
            }}
          />

          {/* Metadata */}
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {generation.request.model && (
              <span>{generation.request.model}</span>
            )}
            {generation.seed !== null && generation.seed !== -1 && (
              <SeedBadge seed={generation.seed} />
            )}
            {generation.request.steps > 0 && (
              <span>{generation.request.steps} steps</span>
            )}
            {generation.duration !== null && (
              <span>{(generation.duration / 1000).toFixed(1)}s</span>
            )}
          </div>

          {/* Prompt (truncated) */}
          {generation.request.prompt && (
            <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
              {generation.request.prompt.length > 150
                ? generation.request.prompt.slice(0, 150) + '...'
                : generation.request.prompt}
            </p>
          )}

          {/* Action buttons */}
          <div className="mt-2 flex gap-2">
            <ActionButton
              label="Regenerate"
              icon={
                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M2.5 2v6h6M21.5 22v-6h-6" />
                  <path d="M22 11.5A10 10 0 003.2 7.2M2 12.5a10 10 0 0018.8 4.2" />
                </svg>
              }
              onClick={() => {
                generateImages(generation.request).catch((err) => {
                  if (process.env.NODE_ENV === 'development') {
                    console.warn('[imagegen] Regenerate failed:', err);
                  }
                });
              }}
            />
            <ActionButton
              label="Variations"
              icon={
                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="2" width="8" height="8" rx="1" />
                  <rect x="14" y="2" width="8" height="8" rx="1" />
                  <rect x="2" y="14" width="8" height="8" rx="1" />
                  <rect x="14" y="14" width="8" height="8" rx="1" />
                </svg>
              }
              onClick={() => {
                // Generate variations with same seed and slightly modified prompt
                const variationRequest = {
                  ...generation.request,
                  seed: generation.seed ?? -1,
                  batch_size: Math.min(generation.request.batch_size, 4),
                };
                generateImages(variationRequest).catch((err) => {
                  if (process.env.NODE_ENV === 'development') {
                    console.warn('[imagegen] Variations failed:', err);
                  }
                });
              }}
            />
          </div>
        </div>
      )}

      {/* Unknown state — FINISH.md P3-66.
          Reconstructing from persisted metadata used to end in `?? 'complete'`,
          so a generation whose status never made it into the message rendered
          as a finished one. It then drew an empty success body, because the
          image grid is also gated on having images. Saying nothing at all was
          the second half of the defect: the block claimed a completed run and
          then showed no evidence of it. This says what is actually known. */}
      {isUnknown && (
        <div className="px-3 py-3 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          {t('imagegen.statusUnknown')}
        </div>
      )}

      {/* Error state */}
      {isError && (
        <div className="p-3">
          <div className="flex items-start gap-2">
            <svg
              className="mt-0.5 h-4 w-4 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--c-danger)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <div>
              <p className="text-xs font-medium" style={{ color: 'var(--c-danger)' }}>
                Image generation failed
              </p>
              <p className="mt-0.5 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                {generation.error ?? 'An unknown error occurred'}
              </p>
            </div>
          </div>

          {/* Retry button */}
          <button
            type="button"
            onClick={() => {
              generateImages(generation.request).catch((err) => {
                if (process.env.NODE_ENV === 'development') {
                  console.warn('[imagegen] Retry failed:', err);
                }
              });
            }}
            className="mt-2 rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-danger) 15%, transparent)',
              color: 'var(--c-danger)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-danger) 25%, transparent)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-danger) 15%, transparent)';
            }}
          >
            Retry
          </button>
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// narrowStatus — anything this component has not been taught is unknown
//
// The argument comes off persisted message metadata, so it is whatever some
// past or future version of the backend wrote. Returning the closed set the
// component renders means a status added on the backend without being added
// here shows as unknown, not as a completed generation. Deliberately widened
// to include 'unknown' rather than defaulting into Generation['status'].
// ---------------------------------------------------------------------------

type DisplayStatus = Generation['status'] | 'unknown';

function narrowStatus(raw: string | null | undefined): DisplayStatus {
  return raw === 'pending' || raw === 'generating' || raw === 'complete' || raw === 'error'
    ? raw
    : 'unknown';
}

// ---------------------------------------------------------------------------
// ImageGrid — 2x2 grid for batch results, single for 1 image
// ---------------------------------------------------------------------------

function ImageGrid({
  images,
  generationId,
  onImageClick,
}: {
  images: GeneratedImage[];
  generationId: string;
  onImageClick: (generationId: string) => void;
}) {
  const cols = images.length >= 4 ? 2 : images.length >= 2 ? 2 : 1;

  return (
    <div
      className="grid gap-2"
      style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}
    >
      {images.map((img) => (
        <ImageThumbnail
          key={img.file_id}
          image={img}
          onClick={() => onImageClick(generationId)}
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ImageThumbnail — clickable image preview
// ---------------------------------------------------------------------------

function ImageThumbnail({
  image,
  onClick,
}: {
  image: GeneratedImage;
  onClick: () => void;
}) {
  const [hovered, setHovered] = useState(false);

  // P0-241. This used to resolve the backend origin into `fileBase` and render
  // a placeholder icon until it arrived -- FOREVER, whenever the resolved value
  // is legitimately the empty string. In the browser and the dev server that is
  // the normal answer: `getBackendUrlAsync()` returns SAME_ORIGIN ('') so the
  // Next rewrite decides, and `fileBase ? ... : <placeholder/>` read that as
  // "no backend". Measured in the e2e harness: four tiles, four placeholder
  // SVGs, zero <img> elements, with `rigrun_backend_url` set.
  //
  // AuthenticatedImage resolves a bare path itself, so the origin no longer
  // belongs in this component at all.

  return (
    <button
      type="button"
      onClick={onClick}
      className="group relative overflow-hidden rounded-lg transition-all focus-visible:outline-none focus-visible:ring-2"
      style={{
        aspectRatio: `${image.width} / ${image.height}`,
        backgroundColor: 'var(--c-bg-hover)',
        transform: hovered ? 'scale(1.02)' : 'scale(1)',
        boxShadow: hovered ? '0 4px 12px rgba(0,0,0,0.15)' : '0 1px 3px rgba(0,0,0,0.1)',
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      aria-label={`View generated image ${image.index + 1}`}
    >
      {/* P0-241 / P3-76(5): /v1/files/{id} needs a bearer token an <img> tag
          cannot send, so the bytes are fetched and handed over as a blob. */}
      <AuthenticatedImage
        src={`/v1/files/${image.file_id}`}
        alt={`Generated image ${image.index + 1}`}
        className="h-full w-full object-cover"
      />

      {/* Hover overlay */}
      {hovered && (
        <div
          className="absolute inset-0 flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.3)' }}
        >
          <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 3h6v6M14 10l6.1-6.1M9 21H3v-6M10 14l-6.1 6.1" />
          </svg>
        </div>
      )}

      {/* Image dimensions badge */}
      <div
        className="absolute bottom-1 right-1 rounded px-1 py-0.5 text-[10px] font-mono"
        style={{ backgroundColor: 'rgba(0,0,0,0.6)', color: '#fff' }}
      >
        {image.width}x{image.height}
      </div>
    </button>
  );
}

// ---------------------------------------------------------------------------
// SeedBadge — clickable seed value (copies to clipboard)
// ---------------------------------------------------------------------------

function SeedBadge({ seed }: { seed: number }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(String(seed));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access may fail in some contexts
    }
  }, [seed]);

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-0.5 transition-colors"
      style={{ color: copied ? 'var(--c-accent)' : 'var(--c-text-tertiary)' }}
      title="Copy seed"
    >
      <svg className="h-2.5 w-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
        <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
      </svg>
      {copied ? 'copied' : `seed: ${seed}`}
    </button>
  );
}

// ---------------------------------------------------------------------------
// ProviderBadge
// ---------------------------------------------------------------------------

function ProviderBadge({ provider }: { provider: string }) {
  const color = provider === 'comfyui' ? '#22c55e' : '#3b82f6';
  const label = provider === 'comfyui' ? 'ComfyUI' : 'SD WebUI';

  return (
    <span
      className="rounded-md px-1.5 py-0.5 text-[10px] font-medium"
      style={{
        backgroundColor: `color-mix(in srgb, ${color} 15%, transparent)`,
        color,
      }}
    >
      {label}
    </span>
  );
}

// ---------------------------------------------------------------------------
// ActionButton — small inline action (Regenerate, Variations)
// ---------------------------------------------------------------------------

function ActionButton({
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
      className="flex items-center gap-1 rounded-md px-2 py-1 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1"
      style={{
        backgroundColor: 'var(--c-bg-surface)',
        color: 'var(--c-text-secondary)',
        border: '1px solid var(--c-border)',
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
// ImagegenIcon
// ---------------------------------------------------------------------------

function ImagegenIcon() {
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ color: '#8b5cf6' }}
    >
      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
      <circle cx="8.5" cy="8.5" r="1.5" />
      <polyline points="21,15 16,10 5,21" />
    </svg>
  );
}
