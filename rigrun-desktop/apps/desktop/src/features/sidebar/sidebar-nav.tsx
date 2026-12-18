// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';
import { useProjectStore } from '@/stores/projectStore';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// SidebarNav
//
// Navigation links below the sidebar header: Chats, Projects and Artifacts.
// "Chats" is the default active view. "Projects" opens the project
// dashboard overlay. "Artifacts" leaves the shell for the /artifacts gallery.
//
// FINISH.md P1-18: that gallery route shipped in Phase 9.2 and nothing in the
// app ever linked to it, so the only way to open it was to type the URL. It is
// nav rather than a per-conversation control on purpose — the page's whole
// point is the artifacts you CANNOT find, the ones in some other conversation.
// ---------------------------------------------------------------------------

export type NavItem = 'chats' | 'projects' | 'artifacts' | 'customize';

interface SidebarNavProps {
  active?: NavItem;
  onNavChange?: (item: NavItem) => void;
}

// The label is a KEY now, resolved at render.
//
// These four were hardcoded English in a component that already called
// useTranslation('sidebar') -- for its aria-label. So picking العربية flipped
// the window to RTL and left the primary navigation in English, which is the
// first thing anyone looks at. Measured: 5 of 30 sidebar lines contained any
// Arabic, and the wizard's own promise is "Applies to the sidebar today".
const NAV_ITEMS: { id: NavItem; labelKey: string; icon: React.ReactNode }[] = [
  {
    id: 'chats',
    labelKey: 'nav.chats',
    icon: (
      <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75}
          d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
        />
      </svg>
    ),
  },
  {
    id: 'projects',
    labelKey: 'nav.projects',
    icon: (
      <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75}
          d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"
        />
      </svg>
    ),
  },
  {
    id: 'artifacts',
    labelKey: 'nav.artifacts',
    icon: (
      <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75}
          d="M4 7.5L12 3l8 4.5v9L12 21l-8-4.5v-9z M4 7.5L12 12m0 0l8-4.5M12 12v9"
        />
      </svg>
    ),
  },
  {
    id: 'customize',
    labelKey: 'nav.customize',
    icon: (
      <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75}
          d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4"
        />
      </svg>
    ),
  },
];

/**
 * The nav label, as four LITERAL t() calls.
 *
 * `t(item.labelKey)` reads better and is invisible to i18n-gate's extractor,
 * which can only follow a literal key -- so all four keys were counted as
 * unused the moment they were added. The gate says why that matters: 51 of 325
 * keys had once stopped matching any string in the source, and a key nothing
 * can see is a key nobody maintains.
 */
function navLabel(t: (k: string) => string, id: NavItem): string {
  switch (id) {
    case 'chats':
      return t('nav.chats');
    case 'projects':
      return t('nav.projects');
    case 'artifacts':
      return t('nav.artifacts');
    case 'customize':
      return t('nav.customize');
  }
}

export const SidebarNav = React.memo(function SidebarNav({
  active = 'chats',
  onNavChange,
}: SidebarNavProps) {
  const { t } = useTranslation('sidebar');
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const projects = useProjectStore((s) => s.projects);
  const activeProject = activeProjectId ? projects.get(activeProjectId) : null;

  return (
    <nav
      className="flex flex-col gap-0.5 px-3 py-2"
      style={{ borderBottom: '1px solid var(--c-border)' }}
      aria-label={t('navigation')}
    >
      {NAV_ITEMS.map((item) => {
        const isActive = item.id === active;
        return (
          <button
            key={item.id}
            type="button"
            className="flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors"
            style={{
              color: isActive ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
              backgroundColor: isActive ? 'var(--c-border)' : 'transparent',
            }}
            onClick={() => onNavChange?.(item.id)}
            onMouseEnter={(e) => {
              if (!isActive) {
                e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
                e.currentTarget.style.color = 'var(--c-text-primary)';
              }
            }}
            onMouseLeave={(e) => {
              if (!isActive) {
                e.currentTarget.style.backgroundColor = 'transparent';
                e.currentTarget.style.color = 'var(--c-text-secondary)';
              }
            }}
            aria-current={isActive ? 'page' : undefined}
          >
            {item.icon}
            <span>{navLabel(t, item.id)}</span>

            {/* Active project indicator on the Projects nav item */}
            {item.id === 'projects' && activeProject && !isActive && (
              <span
                className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium truncate max-w-[100px]"
                style={{
                  backgroundColor: `${activeProject.color}20`,
                  color: activeProject.color,
                }}
              >
                <span
                  className="h-1.5 w-1.5 rounded-full shrink-0"
                  style={{ backgroundColor: activeProject.color }}
                />
                {activeProject.name}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
});
