// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useModalEscape, useModalLayer } from '@/hooks/use-modal-layer';
import { apiFetch } from '@/lib/api';
import { getFeature, useShowExperimentalFeatures } from '@/lib/feature-registry';
import { openWorkUrl } from '@/lib/public-repo';
import { useTranslation } from '@/lib/use-translation';

export interface FeatureTierTagProps {
  featureId: string;
  /** Render a non-interactive pill when nested inside a button (such as a menu item). */
  decorative?: boolean;
  /** Optional tabIndex override (e.g. -1 inside a roving-tabindex tablist). */
  tabIndex?: number;
  /** Optional data-testid override when multiple tags for the same feature appear together. */
  testId?: string;
}

export const FeatureTierTag = React.memo(function FeatureTierTag({
  featureId,
  decorative = false,
  tabIndex,
  testId,
}: FeatureTierTagProps) {
  const { t } = useTranslation('common');
  const [showExperimental] = useShowExperimentalFeatures();
  const [open, setOpen] = useState(false);
  const [airGapped, setAirGapped] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  const feature = getFeature(featureId);

  // M8: Check Air-gapped posture only when an Experimental popover opens so
  // "Help finish this" never offers an external GitHub link while offline.
  useEffect(() => {
    if (!open || feature?.tier !== 'experimental') return;
    let cancelled = false;
    apiFetch('/health')
      .then((res: unknown) => {
        const record =
          typeof res === 'object' && res !== null ? (res as Record<string, unknown>) : null;
        if (!cancelled) setAirGapped(record?.air_gapped === true);
      })
      .catch(() => {});
    const onPosture = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      if (typeof detail === 'boolean') setAirGapped(detail);
    };
    window.addEventListener('paranoid-mode-changed', onPosture);
    return () => {
      cancelled = true;
      window.removeEventListener('paranoid-mode-changed', onPosture);
    };
  }, [open, feature?.tier]);

  const closePopover = useCallback(() => {
    setOpen(false);
  }, []);

  const modalLayer = useModalLayer(open);
  const handleEscape = useCallback(() => {
    closePopover();
    triggerRef.current?.focus();
  }, [closePopover]);
  useModalEscape(open, handleEscape, modalLayer);

  useEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const btn = triggerRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const width = 280;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      const preferBelow = rect.bottom + 8 + 140 <= window.innerHeight;
      const top = preferBelow ? rect.bottom + 6 : Math.max(8, rect.top - 120);
      setCoords({ top, left });
    };
    updatePosition();

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      closePopover();
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, closePopover]);

  if (!feature || feature.tier === 'core') {
    return null;
  }
  if (feature.tier === 'experimental' && !showExperimental) {
    return null;
  }

  const isPreview = feature.tier === 'preview';
  const badgeText = isPreview ? t('featureTier.preview') : t('featureTier.experimental');
  const pillStyle: React.CSSProperties = isPreview
    ? {
        color: 'var(--c-warning)',
        backgroundColor: 'color-mix(in srgb, var(--c-warning) 14%, transparent)',
        border: '1px solid color-mix(in srgb, var(--c-warning) 35%, transparent)',
      }
    : {
        color: 'var(--c-accent)',
        backgroundColor: 'color-mix(in srgb, var(--c-accent) 14%, transparent)',
        border: '1px solid color-mix(in srgb, var(--c-accent) 35%, transparent)',
      };

  if (decorative) {
    return (
      <span
        aria-hidden="true"
        data-feature-tag={feature.id}
        data-feature-tier={feature.tier}
        className="inline-flex shrink-0 cursor-default items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none"
        style={pillStyle}
      >
        {badgeText}
      </span>
    );
  }

  const openWorkHref = openWorkUrl(feature.openWorkLink);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        tabIndex={tabIndex}
        data-testid={testId ?? `feature-tag-${feature.id}`}
        data-feature-tag={feature.id}
        data-feature-tier={feature.tier}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={
          isPreview
            ? t('featureTier.previewAria', { name: feature.name })
            : t('featureTier.experimentalAria', { name: feature.name })
        }
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
        className="inline-flex shrink-0 cursor-pointer items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-1"
        style={pillStyle}
      >
        {badgeText}
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label={feature.name}
            data-testid={`feature-popover-${feature.id}`}
            onClick={(e) => e.stopPropagation()}
            className="fixed z-[10050] w-[280px] rounded-lg p-3 text-xs shadow-xl"
            style={{
              top: coords?.top ?? 24,
              left: coords?.left ?? 24,
              backgroundColor: 'var(--c-bg-elevated)',
              color: 'var(--c-text-primary)',
              border: '1px solid var(--c-border)',
            }}
          >
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="font-semibold" style={{ color: 'var(--c-text-primary)' }}>
                {feature.name}
              </span>
              <span
                className="rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none"
                style={pillStyle}
              >
                {badgeText}
              </span>
            </div>
            <p className="leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
              {feature.limit}
            </p>
            {feature.tier === 'experimental' && (
              <div
                className="mt-2 flex flex-wrap items-center justify-between gap-2 pt-1.5"
                style={{ borderTop: '1px solid var(--c-border)' }}
              >
                {airGapped ? (
                  <span
                    data-testid={`feature-help-offline-${feature.id}`}
                    className="text-[11px]"
                    style={{ color: 'var(--c-text-secondary)' }}
                  >
                    {t('featureTier.helpFinishOffline')}
                  </span>
                ) : (
                  <a
                    href={openWorkHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid={`feature-help-link-${feature.id}`}
                    className="font-medium underline underline-offset-2"
                    style={{ color: 'var(--c-accent)' }}
                  >
                    {t('featureTier.helpFinishThis')}
                  </a>
                )}
                {feature.openWorkLink && (
                  <code className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
                    {feature.openWorkLink}
                  </code>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
});
