// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useRef, useState } from 'react';
import type { Project } from '@/stores/projectStore';
import { useTranslation } from '@/lib/use-translation';
import { HAS_DOD_POSTURE } from '@/lib/dod-posture';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { useArmedAction } from '@/lib/use-armed-action';

// ---------------------------------------------------------------------------
// ProjectCard
//
// Individual project card for the dashboard grid. Shows color-coded left
// border, icon, name, description, classification floor badge, and an
// "Active" indicator when selected. Right-click or kebab menu for
// archive/delete/settings actions.
// ---------------------------------------------------------------------------

/** Map icon names to simple SVG paths. */
const ICON_MAP: Record<string, string> = {
  folder: 'M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z',
  code: 'M16 18l6-6-6-6M8 6l-6 6 6 6',
  book: 'M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253',
  shield: 'M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z',
  globe: 'M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9',
  beaker: 'M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z',
  lightning: 'M13 10V3L4 14h7v7l9-11h-7z',
  star: 'M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z',
};

/**
 * Classification floor badge colours, keyed by the floors the SERVER accepts.
 *
 * FINISH.md P3-129. This map used to hold `UNCLASSIFIED, CUI, FOUO,
 * CLASSIFIED` and fall back to `CLASSIFICATION_COLORS.UNCLASSIFIED` on a miss,
 * while `storage.validClassificationFloors` accepts `unclassified, cui, fouo,
 * confidential, secret, top_secret`. Three of the server's six floors --
 * `confidential`, `secret` and `top_secret` -- therefore missed, and the
 * fallback painted every one of them in UNCLASSIFIED GREEN, beside a label
 * printing the true word. A SECRET project was colour-marked identically to an
 * UNCLASSIFIED one. `CLASSIFIED` was never a valid server value at all.
 *
 * Two rules, both load-bearing, and they are the whole of the fix:
 *
 *  1. THE KEYS ARE THE SERVER'S VOCABULARY, spelled the way the server spells
 *     it. Lookup lower-cases the incoming value rather than upper-casing it,
 *     so `top_secret` resolves -- `TOP_SECRET` was never a key any casing of
 *     the old map could have produced.
 *  2. THERE IS NO FALLBACK TO A LOWER MARKING. An unrecognised floor is an
 *     UNKNOWN floor, and the one thing a marking may never be rendered as is
 *     something less sensitive than it is. Unknown gets its own neutral
 *     treatment and says so on hover; it does not borrow UNCLASSIFIED's green.
 */
const CLASSIFICATION_COLORS: Record<string, { bg: string; text: string }> = {
  unclassified: { bg: 'rgba(34, 197, 94, 0.15)', text: 'rgb(34, 197, 94)' },
  cui: { bg: 'rgba(234, 179, 8, 0.15)', text: 'rgb(234, 179, 8)' },
  fouo: { bg: 'rgba(249, 115, 22, 0.15)', text: 'rgb(249, 115, 22)' },
  confidential: { bg: 'rgba(59, 130, 246, 0.15)', text: 'rgb(59, 130, 246)' },
  secret: { bg: 'rgba(239, 68, 68, 0.15)', text: 'rgb(239, 68, 68)' },
  top_secret: { bg: 'rgba(217, 70, 239, 0.18)', text: 'rgb(217, 70, 239)' },
};

/** The treatment for a floor this build does not recognise. Never green. */
const CLASSIFICATION_UNKNOWN = {
  bg: 'rgba(148, 163, 184, 0.18)',
  text: 'var(--c-text-primary)',
};

/**
 * The badge colours for a floor, and whether the floor was recognised.
 *
 * Exported for the test that asserts rule 2: every server floor resolves, and
 * anything else resolves to UNKNOWN rather than to a lower marking.
 */
export function classificationBadge(floor: string | null | undefined): {
  colors: { bg: string; text: string };
  known: boolean;
} {
  const key = (floor ?? '').trim().toLowerCase();
  const hit = Object.prototype.hasOwnProperty.call(CLASSIFICATION_COLORS, key)
    ? CLASSIFICATION_COLORS[key]
    : undefined;
  return hit ? { colors: hit, known: true } : { colors: CLASSIFICATION_UNKNOWN, known: false };
}

interface ProjectCardProps {
  project: Project;
  isActive: boolean;
  conversationCount: number;
  onSelect: (id: string) => void;
  onArchive: (id: string) => void;
  onDelete: (id: string) => void;
  onSettings: (id: string) => void;
}

export const ProjectCard = React.memo(function ProjectCard({
  project,
  isActive,
  conversationCount,
  onSelect,
  onArchive,
  onDelete,
  onSettings,
}: ProjectCardProps) {
  const [showExperimental] = useShowExperimentalFeatures();
  const [showMenu, setShowMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setShowMenu(true);
  }, []);

  // The two destructive items ask twice, HERE, next to the control that was
  // pressed -- replacing the window.confirm the dashboard used to raise. A
  // native modal blocks the renderer (PARITY 5.6 was blocked on exactly that),
  // renders outside the product, and cannot offer an Undo.
  const armedArchive = useArmedAction(() => {
    setShowMenu(false);
    onArchive(project.id);
  });
  const armedDelete = useArmedAction(() => {
    setShowMenu(false);
    onDelete(project.id);
  });

  const handleMenuAction = useCallback((action: 'settings') => {
    setShowMenu(false);
    if (action === 'settings') onSettings(project.id);
  }, [project.id, onSettings]);

  // An armed control left armed behind a closed menu is a trap for whoever
  // opens it next.
  React.useEffect(() => {
    if (!showMenu) { armedArchive.disarm(); armedDelete.disarm(); }
  }, [showMenu, armedArchive, armedDelete]);

  // Close menu on outside click
  React.useEffect(() => {
    if (!showMenu) return;
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setShowMenu(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [showMenu]);

  // P3-129. Only the unknown-floor hover below is translated; the rest of
  // this card's copy is recorded i18n debt that predates this row.
  const { t } = useTranslation('chat');
  const iconPath = ICON_MAP[project.icon] ?? ICON_MAP.folder;
  const { colors: classColors, known: classKnown } = classificationBadge(project.classification_floor);

  // Time since last active
  const lastActive = new Date(project.updated_at);
  const now = new Date();
  const diffMs = now.getTime() - lastActive.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  const timeAgo = diffDays === 0 ? 'Today' : diffDays === 1 ? 'Yesterday' : `${diffDays}d ago`;

  return (
    <div
      className="relative flex flex-col rounded-lg overflow-hidden transition-all cursor-pointer group"
      style={{
        backgroundColor: 'var(--c-bg-surface)',
        border: isActive ? `2px solid ${project.color}` : '1px solid var(--c-border)',
        boxShadow: isActive ? `0 0 0 1px ${project.color}40` : 'none',
      }}
      onClick={() => onSelect(project.id)}
      onContextMenu={handleContextMenu}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(project.id);
        }
      }}
      aria-label={`Project: ${project.name}${isActive ? ' (active)' : ''}`}
    >
      {/* Color stripe at top */}
      <div
        className="h-1.5 w-full"
        style={{ backgroundColor: project.color }}
      />

      {/* Card body */}
      <div className="flex flex-col gap-2 p-4">
        {/* Header: icon + name + active badge */}
        <div className="flex items-start justify-between gap-2">
          {/*
            FINISH.md P3-139. `min-w-0` on BOTH the flex child and the heading's
            wrapper: a flex item's default `min-width: auto` is its content
            width, so `truncate` on the h3 below could never shorten anything --
            the name pushed the row wider instead, which is why the classification
            badge bled 42px outside the card border. The fixed `max-w-[160px]`
            that used to stand in for this is gone: it is a viewport-blind
            constant of exactly the kind the grid above was just cured of.
          */}
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              className="flex h-8 w-8 items-center justify-center rounded-md"
              style={{ backgroundColor: `${project.color}20` }}
            >
              <svg
                className="h-4 w-4"
                fill="none"
                stroke={project.color}
                viewBox="0 0 24 24"
                strokeWidth={1.75}
                aria-hidden="true"
              >
                <path strokeLinecap="round" strokeLinejoin="round" d={iconPath} />
              </svg>
            </div>
            <div className="min-w-0">
              <h3
                className="text-sm font-medium leading-tight truncate"
                style={{ color: 'var(--c-text-primary)' }}
              >
                {project.name}
              </h3>
            </div>
          </div>

          <div className="flex items-center gap-1">
            {/* Active indicator */}
            {isActive && (
              <span
                className="flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                style={{
                  backgroundColor: `${project.color}20`,
                  color: project.color,
                }}
              >
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: project.color }}
                />
                Active
              </span>
            )}

            {/* BUG FIX: Kebab menu button now renders for ALL projects, not just inactive ones. */}
            <button
              type="button"
              className="flex h-6 w-6 items-center justify-center rounded opacity-0 group-hover:opacity-100 transition-opacity"
              style={{ color: 'var(--c-text-secondary)' }}
              onClick={(e) => {
                e.stopPropagation();
                setShowMenu(!showMenu);
              }}
              aria-label="Project actions"
            >
              <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 6a2 2 0 110-4 2 2 0 010 4zM10 12a2 2 0 110-4 2 2 0 010 4zM10 18a2 2 0 110-4 2 2 0 010 4z" />
              </svg>
            </button>
          </div>
        </div>

        {/* Description */}
        {project.description && (
          <p
            className="text-xs leading-relaxed line-clamp-2"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {project.description}
          </p>
        )}

        {/* Footer: classification badge + stats.

            The badge is gated on the DoD posture -- in a public build it
            read UNCLASSIFIED on every card, which is the same thing on
            every row and therefore says nothing. `justify-between` keeps
            the stats on the right either way. */}
        <div className="flex items-center justify-between mt-1">
          {HAS_DOD_POSTURE && showExperimental ? (
          <span
            className="rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider"
            style={{
              backgroundColor: classColors.bg,
              color: classColors.text,
            }}
            data-classification-known={classKnown ? 'true' : 'false'}
            title={
              classKnown
                ? undefined
                : t('project.classificationUnknownTitle', {
                    floor: project.classification_floor,
                  })
            }
          >
            {project.classification_floor}
          </span>
          ) : (
            // Nothing to mark, but the row still needs its left-hand child
            // so `justify-between` keeps the stats where they were.
            <span />
          )}
          <div
            className="flex items-center gap-3 text-[10px]"
            style={{ color: 'var(--c-text-tertiary)' }}
          >
            <span>{conversationCount} chats</span>
            <span>{timeAgo}</span>
          </div>
        </div>
      </div>

      {/* Context menu */}
      {showMenu && (
        <div
          ref={menuRef}
          className="absolute right-2 top-10 z-20 rounded-lg py-1 shadow-large"
          style={{
            backgroundColor: 'var(--c-bg-surface)',
            border: '1px solid var(--c-border)',
            minWidth: 140,
          }}
        >
          <button
            type="button"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-primary)' }}
            onClick={(e) => { e.stopPropagation(); handleMenuAction('settings'); }}
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            Settings
          </button>
          <button
            type="button"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-primary)' }}
            // aria-label is FIXED. Only the visible text changes when armed;
            // see the note on useArmedAction and crawl.ts's P1-37.
            aria-label={t('project.archiveAria')}
            onClick={(e) => { e.stopPropagation(); armedArchive.press(); }}
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75} d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" />
            </svg>
            {armedArchive.armed ? t('armed.confirmArchive') : t('project.archive')}
          </button>
          <div className="my-1" style={{ borderTop: '1px solid var(--c-border)' }} />
          <button
            type="button"
            className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors rr-hover-bg"
            style={{ color: 'var(--c-error)' }}
            aria-label={t('project.deleteAria')}
            onClick={(e) => { e.stopPropagation(); armedDelete.press(); }}
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </svg>
            {armedDelete.armed ? t('armed.confirmDelete') : t('project.delete')}
          </button>
        </div>
      )}
    </div>
  );
});
