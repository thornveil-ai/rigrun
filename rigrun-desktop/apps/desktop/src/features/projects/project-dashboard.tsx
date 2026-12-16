// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useProjectStore } from '@/stores/projectStore';
import { useConversationStore } from '@/stores/conversationStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useTranslation } from '@/lib/use-translation';
import { ProjectCard } from './project-card';
import { CreateProjectDialog } from './create-project-dialog';
import type { Project } from '@/stores/projectStore';

// ---------------------------------------------------------------------------
// ProjectDashboard
//
// Grid layout of project cards. Shows active (non-archived) projects with a
// "New Project" card. Users can click to set an active project, which filters
// conversations in the sidebar to only show those belonging to the project.
// ---------------------------------------------------------------------------

interface ProjectDashboardProps {
  onClose?: () => void;
}

export const ProjectDashboard = React.memo(function ProjectDashboard({
  onClose,
}: ProjectDashboardProps) {
  // Only the string this wave ADDED goes through t(). The rest of this file
  // is recorded debt in i18n-baseline.json; the rule is that it does not grow.
  const { t } = useTranslation('common');
  const projects = useProjectStore((s) => s.projects);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const setActiveProject = useProjectStore((s) => s.setActiveProject);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const archiveProject = useProjectStore((s) => s.archiveProject);
  const unarchiveProject = useProjectStore((s) => s.unarchiveProject);
  const deleteProject = useProjectStore((s) => s.deleteProject);
  const isLoading = useProjectStore((s) => s.isLoading);
  const error = useProjectStore((s) => s.error);
  const conversations = useConversationStore((s) => s.conversations);

  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [editProject, setEditProject] = useState<Project | null>(null);

  // Fetch projects on mount
  useEffect(() => {
    fetchProjects().catch((e) => console.error('[ProjectDashboard] Failed to fetch projects:', e));
  }, [fetchProjects]);

  // Count conversations per project
  const conversationCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const conv of conversations) {
      if (conv.project_id) {
        counts.set(conv.project_id, (counts.get(conv.project_id) ?? 0) + 1);
      }
    }
    return counts;
  }, [conversations]);

  // Filter to active (non-archived) projects
  const activeProjects = useMemo(() => {
    const all = Array.from(projects.values());
    return all.filter((p) => !p.archived_at);
  }, [projects]);

  // FINISH.md P3-130(1). THE ARCHIVED ONES ARE STILL THERE AND NOW HAVE A
  // PLACE TO BE. Before this the filter above was the only thing that looked
  // at `archived_at`, the store never asked the server for archived projects,
  // and `POST /projects/{id}/unarchive` had zero callers -- so Archive was
  // indistinguishable from Delete for anyone using the app, while the data
  // stayed on disk.
  const archivedProjects = useMemo(() => {
    return Array.from(projects.values()).filter((p) => p.archived_at);
  }, [projects]);

  const handleSelectProject = useCallback(
    (id: string) => {
      // Toggle: clicking the active project deactivates it
      if (activeProjectId === id) {
        setActiveProject(null);
      } else {
        setActiveProject(id);
      }
      onClose?.();
    },
    [activeProjectId, setActiveProject, onClose],
  );

  const handleArchive = useCallback(
    (id: string) => {
      // P3-130(1) put a confirmation on Archive, correctly: it was the only
      // destructive-looking action here without one. The confirmation has MOVED
      // rather than gone -- ProjectCard now arms the menu item and only calls
      // this on the second press, so the question is asked next to the control
      // instead of in an OS modal that blocks the renderer (PARITY 5.6).
      archiveProject(id).catch((e) => console.error('[ProjectDashboard] Failed to archive project:', e));
    },
    [archiveProject],
  );

  const handleUnarchive = useCallback(
    (id: string) => {
      unarchiveProject(id).catch((e) =>
        console.error('[ProjectDashboard] Failed to restore project:', e),
      );
    },
    [unarchiveProject],
  );

  const handleDelete = useCallback(
    (id: string) => {
      // The confirmation lives on the menu item now (ProjectCard's armed
      // delete), so reaching this function already means two deliberate
      // presses. It is not unguarded; the guard moved to where the user is.
      deleteProject(id).catch((e) => console.error('[ProjectDashboard] Failed to delete project:', e));
    },
    [deleteProject],
  );

  const handleSettings = useCallback(
    (id: string) => {
      const project = projects.get(id);
      if (project) {
        setEditProject(project);
        setIsCreateOpen(true);
      }
    },
    [projects],
  );

  const handleManageContext = useCallback(
    (id: string) => {
      useContentPanelStore.getState().open('project-context', { projectId: id });
    },
    [],
  );

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div
        className="flex items-center justify-between px-6 py-4"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        <div>
          <h2 className="text-base font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            Projects
          </h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--c-text-secondary)' }}>
            Organize conversations with shared context and custom instructions
          </p>
        </div>
        <div className="flex items-center gap-2">
          {activeProjectId && (
            <button
              type="button"
              className="rounded-md px-3 py-1.5 text-xs font-medium transition-colors rr-hover-bg"
              style={{
                color: 'var(--c-text-secondary)',
                border: '1px solid var(--c-border)',
              }}
              onClick={() => {
                setActiveProject(null);
                onClose?.();
              }}
            >
              Clear Project Filter
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-md transition-colors rr-hover-bg"
              style={{ color: 'var(--c-text-secondary)' }}
              aria-label="Close projects"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-6">
        {error ? (
          <div className="flex flex-col items-center justify-center py-12 gap-3">
            <svg className="h-10 w-10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" style={{ color: 'var(--c-text-tertiary)' }}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
            </svg>
            <p className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
              Projects Not Available
            </p>
            <p className="text-xs text-center max-w-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {error.includes('not configured')
                ? 'Project storage is not configured on the backend. Start the Go server with project storage enabled to use this feature.'
                : error}
            </p>
            <button
              type="button"
              className="mt-2 rounded-md px-3 py-1.5 text-xs font-medium transition-colors"
              style={{ color: 'var(--c-accent)', border: '1px solid var(--c-accent)' }}
              onClick={() => fetchProjects()}
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'color-mix(in srgb, var(--c-accent) 10%, transparent)'; }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent'; }}
            >
              Retry
            </button>
          </div>
        ) : isLoading && activeProjects.length === 0 ? (
          <div className="flex items-center justify-center py-12">
            <svg
              className="h-5 w-5 animate-spin"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
              style={{ color: 'var(--c-text-secondary)' }}
            >
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
          </div>
        ) : (
          /*
            FINISH.md P3-139. This used to be a one/two/three column class list
            whose two variants were Tailwind breakpoints, which key on the
            VIEWPORT. (Those variants are deliberately NOT re-spelled here: the
            guard in p3-139-cards-lay-out-against-their-container.test.tsx scans
            this file for them, and a comment quoting the old form is an
            instance of it as far as any scanner is concerned -- POSITION 1 of
            the P0-284 adversarial fixture, hit while writing the fix.) The
            dashboard renders inside a ~250px sidebar panel, so a 1600px window
            put THREE columns into 250px -- 66px per card. Measured: a card's
            kebab menu sat at x=161 on a card spanning x=24..90, i.e. 95px
            outside its own card, and `elementFromPoint` at its centre returned
            the grid container; on the second card it returned the New Project
            button. Settings, Archive and Delete were unreachable by mouse,
            which also closed the recovery path for P3-138.

            The replacement track list below keys on the CONTAINER, which is
            the fact the layout actually depends on. The inner `min(100%, ...)`
            is the part that matters at the narrow end: without it each track
            would take the full 14rem even when the container is 250px, and the
            card would overflow instead of the grid collapsing to one column.
            No breakpoint can be wrong here because there is none.

            SECOND INSTANCE OF THE SAME TRAP, recorded because it cost two
            rounds: this paragraph originally quoted the new track function,
            and the guard test looks for that string in this file -- so the
            test passed with the fix REVERTED, on the strength of the sentence
            describing it. Twice in one file, in both directions. A comment
            that re-spells what a scanner looks for is an instance of it.
          */
          <div
            className="grid gap-4"
            style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 14rem), 1fr))' }}
          >
            {/* Project cards */}
            {activeProjects.map((project) => (
              <ProjectCard
                key={project.id}
                project={project}
                isActive={activeProjectId === project.id}
                conversationCount={conversationCounts.get(project.id) ?? 0}
                onSelect={handleSelectProject}
                onArchive={handleArchive}
                onDelete={handleDelete}
                onSettings={handleSettings}
              />
            ))}

            {/* New Project card */}
            <button
              type="button"
              className="flex flex-col items-center justify-center gap-3 rounded-lg p-6 transition-colors group"
              style={{
                border: '2px dashed var(--c-border)',
                minHeight: 160,
              }}
              onClick={() => {
                setEditProject(null);
                setIsCreateOpen(true);
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = 'var(--c-accent)';
                e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'var(--c-border)';
                e.currentTarget.style.backgroundColor = 'transparent';
              }}
              aria-label="Create new project"
            >
              <div
                className="flex h-10 w-10 items-center justify-center rounded-full transition-colors"
                style={{ backgroundColor: 'var(--c-bg-surface)' }}
              >
                <svg
                  className="h-5 w-5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  strokeWidth={1.75}
                  style={{ color: 'var(--c-text-secondary)' }}
                  aria-hidden="true"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                </svg>
              </div>
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
                New Project
              </span>
            </button>
          </div>
        )}

        {/* P3-130(1): the way back. Rendered only when there is something in
            it, so a user who has never archived anything sees no new
            furniture. */}
        {archivedProjects.length > 0 && (
          <div className="mt-8">
            <h3
              className="mb-2 text-xs font-semibold uppercase tracking-wide"
              style={{ color: 'var(--c-text-secondary)' }}
            >
              {`Archived (${archivedProjects.length})`}
            </h3>
            <ul className="flex flex-col gap-1">
              {archivedProjects.map((project) => (
                <li
                  key={project.id}
                  className="flex items-center justify-between gap-3 rounded-md px-3 py-2"
                  style={{ border: '1px solid var(--c-border)' }}
                >
                  <span className="min-w-0 flex-1 truncate text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                    {project.name}
                  </span>
                  <button
                    type="button"
                    className="shrink-0 rounded-md px-2 py-1 text-xs font-medium transition-colors rr-hover-bg"
                    style={{ color: 'var(--c-accent)', border: '1px solid var(--c-border)' }}
                    onClick={() => handleUnarchive(project.id)}
                  >
                    {t('projects.restore')}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Active project context hint */}
        {activeProjectId && projects.get(activeProjectId) && (
          <div
            className="mt-6 rounded-lg p-4"
            style={{
              backgroundColor: `${projects.get(activeProjectId)!.color}10`,
              border: `1px solid ${projects.get(activeProjectId)!.color}30`,
            }}
          >
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                  Active: {projects.get(activeProjectId)!.name}
                </p>
                <p className="text-[10px] mt-0.5" style={{ color: 'var(--c-text-secondary)' }}>
                  New conversations will be created in this project. Context documents and instructions are automatically injected.
                </p>
              </div>
              <button
                type="button"
                className="rounded-md px-3 py-1.5 text-[10px] font-medium transition-colors"
                style={{
                  backgroundColor: `${projects.get(activeProjectId)!.color}20`,
                  color: projects.get(activeProjectId)!.color,
                }}
                onClick={() => handleManageContext(activeProjectId)}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = `${projects.get(activeProjectId)!.color}30`;
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = `${projects.get(activeProjectId)!.color}20`;
                }}
              >
                Manage Context
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Create/Edit dialog */}
      <CreateProjectDialog
        isOpen={isCreateOpen}
        onClose={() => {
          setIsCreateOpen(false);
          setEditProject(null);
        }}
        editProject={editProject}
      />
    </div>
  );
});
