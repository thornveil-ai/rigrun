// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSkillsStore, type Skill } from '@/stores/skillsStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useConversationStore } from '@/stores/conversationStore';
import { useTranslation } from '@/lib/use-translation';
import { useModalEscape, useModalLayer } from '@/hooks/use-modal-layer';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// SettingsSkillsTab — Skills management, as a tab in the Settings dialog.
//
// PARITY 7.5 and 7.6, which turned out to be one row.
//
// This was `CustomizePage`: a full-screen `fixed inset-0 z-[9999]` overlay,
// portalled to the body, reached from its own sidebar nav item. Settings, its
// sibling, is a centred modal. Two chromes for two halves of one idea, where
// claude.ai has one modal -- 7.6.
//
// Its left panel offered two destinations, Skills and Connectors, and the
// Connectors one rendered a sentence: "Connectors are managed in Settings,
// under Connectors". P3-115 wrote that sentence and was right to -- it
// replaced a "coming soon" that contradicted the real CRUD panel Settings
// already had -- but a panel whose content is directions to another panel is
// still a dead end, and it is 7.5.
//
// Both dissolve the same way. Skills becomes a Settings tab, so the modal
// that already owned Connectors owns Skills too, and the two sit one above
// the other in one list. There is nothing left to point at, and nothing left
// to give a second chrome to.
//
// What went with the overlay: its own nav (one item, once Connectors had
// somewhere real to be -- the Settings sidebar IS that nav now), its portal,
// its Escape layer, and its `isOpen` (the dialog owns all three). The list
// and detail panels are unchanged; they were never the problem.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Responsive styles
// ---------------------------------------------------------------------------

const customizeResponsiveStyles = `
/* Base: small screens (<640px) — single panel with back nav */
.customize-page { flex-direction: column; }
.customize-list-panel { width: 100%; border-right: none; }
.customize-detail-panel { display: none; }
.customize-page.show-detail .customize-list-panel { display: none; }
.customize-page.show-detail .customize-detail-panel { display: flex; width: 100%; }
.customize-mobile-back { display: flex; }

/* Medium: 640–899px — two panels (list + detail) */
@media (min-width: 640px) {
  .customize-page { flex-direction: row; }
  .customize-list-panel { width: 280px; flex-shrink: 0; border-right: 1px solid var(--c-border); }
  .customize-detail-panel { display: flex; flex: 1; }
  .customize-page.show-detail .customize-list-panel { display: flex; }
  .customize-page.show-detail .customize-detail-panel { display: flex; }
  .customize-mobile-back { display: none; }
}

/* Wide: >=900px. There is no third panel any more -- the Settings sidebar is
   the nav, and it is outside this tab. */
@media (min-width: 900px) {
  .customize-list-panel { width: 300px; }
}

/* Extra wide: >=1200px */
@media (min-width: 1200px) {
  .customize-list-panel { width: 340px; }
}
`;

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export const SettingsSkillsTab = React.memo(function SettingsSkillsTab() {
  const selectedSkillId = useSkillsStore((s) => s.selectedSkillId);
  const showDetail = !!selectedSkillId;

  // The overlay fetched on open. A tab mounts when it is selected and
  // unmounts when it is not, so mounting IS opening.
  const fetchSkills = useSkillsStore((s) => s.fetchSkills);
  useEffect(() => {
    fetchSkills();
  }, [fetchSkills]);

  return (
    <>
      <style>{customizeResponsiveStyles}</style>
      <div
        className={`customize-page flex h-full w-full ${showDetail ? 'show-detail' : ''}`}
        data-testid="settings-skills-tab"
      >
        <SkillsListPanel />
        <SkillDetailPanel />
      </div>
    </>
  );
});

// ---------------------------------------------------------------------------
// SkillsListPanel — Middle panel with search + skill list
// ---------------------------------------------------------------------------

function SkillsListPanel() {
  const skills = useSkillsStore((s) => s.skills);
  const searchQuery = useSkillsStore((s) => s.searchQuery);
  const setSearch = useSkillsStore((s) => s.setSearch);
  const selectedSkillId = useSkillsStore((s) => s.selectedSkillId);
  const setSelectedSkillId = useSkillsStore((s) => s.setSelectedSkillId);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [showAddMenu, setShowAddMenu] = useState(false);
  const addMenuRef = useRef<HTMLDivElement>(null);

  // FINISH.md P3-180. Escape used to be a CAPTURE-phase listener calling
  // stopImmediatePropagation, which is how this menu beat the page overlay
  // behind it. That works only because both handlers live in this file and
  // agree about the phase -- a capture listener beats the modal layer by
  // design, so it also beat every surface that does play by the rules.
  // Registering as a layer says the same thing structurally: this menu is
  // above the page, so it takes Escape first, and it stops there.
  const addMenuLayer = useModalLayer(showAddMenu);
  const closeAddMenu = useCallback(() => setShowAddMenu(false), []);
  useModalEscape(showAddMenu, closeAddMenu, addMenuLayer);

  // Close add menu on outside click
  useEffect(() => {
    if (!showAddMenu) return;
    const clickHandler = (e: MouseEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) {
        setShowAddMenu(false);
      }
    };
    document.addEventListener('mousedown', clickHandler);
    return () => {
      document.removeEventListener('mousedown', clickHandler);
    };
  }, [showAddMenu]);

  const filtered = useMemo(() => {
    const q = searchQuery.toLowerCase();
    return skills.filter((s) => {
      if (q && !s.name.toLowerCase().includes(q) && !s.description.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [skills, searchQuery]);

  const userSkills = useMemo(() => filtered.filter((s) => !s.builtIn), [filtered]);
  const exampleSkills = useMemo(() => filtered.filter((s) => s.builtIn), [filtered]);

  const handleCreateSkill = useCallback((data: { name: string; description: string; body: string }) => {
    useSkillsStore.getState().createSkill(data);
    setShowCreateDialog(false);
  }, []);

  return (
    <div
      className="customize-list-panel flex flex-col"
      style={{ backgroundColor: 'var(--c-bg-primary)' }}
    >
      {/* Header */}
      <div
        className="flex items-center justify-between px-4 py-3"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            Skills
          </span>
          <FeatureTierTag featureId="skills" />
        </div>
        <div className="relative flex items-center gap-1" ref={addMenuRef}>
          <button
            type="button"
            onClick={() => setShowAddMenu((v) => !v)}
            className="flex h-7 w-7 items-center justify-center rounded-md transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-secondary)' }}
            aria-label="Add skill"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
            </svg>
          </button>
          {showAddMenu && (
            <div
              className="absolute right-0 top-8 z-10 w-48 rounded-lg py-1 shadow-lg"
              style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
            >
              <button
                type="button"
                className="flex w-full items-center gap-2 px-3 py-2 text-xs transition-colors rr-hover-bg"
                style={{ color: 'var(--c-text-primary)' }}
                onClick={() => { setShowAddMenu(false); setShowCreateDialog(true); }}
              >
                <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                </svg>
                Write instructions
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Search */}
      <div className="px-3 py-2">
        <div className="relative">
          <svg
            className="absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2"
            fill="none"
            stroke="var(--c-text-secondary)"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="8" strokeWidth="2" />
            <path d="M21 21l-4.35-4.35" strokeWidth="2" strokeLinecap="round" />
          </svg>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search skills..."
            className="w-full rounded-md py-1.5 pl-8 pr-3 text-[11px] outline-none"
            style={{ backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-primary)', border: '1px solid var(--c-border)' }}
            aria-label="Search skills"
          />
        </div>
      </div>

      {/* Skill list */}
      <div className="flex-1 overflow-y-auto px-2 pb-3">
        {/* User skills section */}
        {userSkills.length > 0 && (
          <>
            <div className="px-2 pb-1 pt-3">
              <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
                Your Skills
              </span>
            </div>
            {userSkills.map((skill) => (
              <SkillListItem
                key={skill.id}
                skill={skill}
                isSelected={selectedSkillId === skill.id}
                onSelect={() => setSelectedSkillId(skill.id)}
              />
            ))}
          </>
        )}

        {/* DUMB-USER D10: Section was "Examples" but half the entries had
            "Active" badges, which made the taxonomy read as inconsistent
            ("Why are examples active?"). Renamed to "Built-in skills" and
            sorted active items first so the eye scans them quickly. */}
        {exampleSkills.length > 0 && (
          <>
            <div className="px-2 pb-1 pt-3">
              <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
                Built-in skills
              </span>
            </div>
            {[...exampleSkills]
              .sort((a, b) => Number(b.enabled ?? false) - Number(a.enabled ?? false))
              .map((skill) => (
                <SkillListItem
                  key={skill.id}
                  skill={skill}
                  isSelected={selectedSkillId === skill.id}
                  onSelect={() => setSelectedSkillId(skill.id)}
                />
              ))}
          </>
        )}

        {filtered.length === 0 && (
          <div className="flex items-center justify-center py-8">
            <span className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
              No skills found
            </span>
          </div>
        )}
      </div>

      {/* Create skill dialog */}
      {showCreateDialog && (
        <CreateSkillOverlay
          onClose={() => setShowCreateDialog(false)}
          onCreate={handleCreateSkill}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// SkillListItem — Single row in the skills list
// ---------------------------------------------------------------------------

function SkillListItem({
  skill,
  isSelected,
  onSelect,
}: {
  skill: Skill;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <button
      type="button"
      className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left transition-colors"
      style={{
        backgroundColor: isSelected ? 'var(--c-bg-hover)' : 'transparent',
        color: isSelected ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
      }}
      onClick={onSelect}
      onMouseEnter={(e) => {
        if (!isSelected) e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
      }}
      onMouseLeave={(e) => {
        if (!isSelected) e.currentTarget.style.backgroundColor = 'transparent';
      }}
    >
      {/* Skill icon */}
      <svg className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75}
          d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
        />
      </svg>
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-xs font-medium">{skill.name}</span>
        {/* FINISH.md P3-1032. THE NEGATIVE CASE HAD NO RENDERING AT ALL.
            `{skill.enabled && ...}` meant five of the eleven built-in skills
            carried an "Active" line and the other six carried a blank second
            line -- six rows physically shorter than their neighbours, which
            reads as data that failed to load rather than as a state. The data
            was right the whole time (Settings -> Capabilities independently
            agrees on "5 skills active"); it was the OFF state that was
            missing a rendering.

            Tertiary rather than accent, because the point is to occupy the
            line and name the state, not to advertise it. */}
        <span
          className="text-[10px]"
          style={{ color: skill.enabled ? 'var(--c-accent)' : 'var(--c-text-tertiary)' }}
          data-testid={`skill-state-${skill.id}`}
        >
          {skill.enabled ? t('skills.stateActive') : t('skills.stateInactive')}
        </span>
      </div>
    </button>
  );
}

// ---------------------------------------------------------------------------
// SkillDetailPanel — Right panel with full skill detail + preview/code
// ---------------------------------------------------------------------------

// `onClose` used to be a prop here and this function never once read it: the
// detail panel has no close of its own, only a mobile back-to-list button.
function SkillDetailPanel() {
  const selectedSkillId = useSkillsStore((s) => s.selectedSkillId);
  const setSelectedSkillId = useSkillsStore((s) => s.setSelectedSkillId);
  const viewMode = useSkillsStore((s) => s.viewMode);
  const setViewMode = useSkillsStore((s) => s.setViewMode);
  const skills = useSkillsStore((s) => s.skills);
  const toggleSkill = useSkillsStore((s) => s.toggleSkill);
  const deleteSkill = useSkillsStore((s) => s.deleteSkill);

  const skill = useMemo(
    () => skills.find((s) => s.id === selectedSkillId) ?? null,
    [skills, selectedSkillId],
  );

  const [showMenu, setShowMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // FINISH.md P3-180. Same migration as the add menu above: a capture-phase
  // listener with stopImmediatePropagation, replaced by a layer.
  const skillMenuLayer = useModalLayer(showMenu);
  const closeSkillMenu = useCallback(() => setShowMenu(false), []);
  useModalEscape(showMenu, closeSkillMenu, skillMenuLayer);

  // Close menu on outside click
  useEffect(() => {
    if (!showMenu) return;
    const clickHandler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setShowMenu(false);
      }
    };
    document.addEventListener('mousedown', clickHandler);
    return () => {
      document.removeEventListener('mousedown', clickHandler);
    };
  }, [showMenu]);

  const handleTryInChat = useCallback(() => {
    if (!skill) return;
    if (!skill.enabled) toggleSkill(skill.id);
    useConversationStore.getState().createConversation({
      title: `Try: ${skill.name}`,
      model: 'auto',
    }).catch(() => {});
    // Trying a skill opens a conversation, so the dialog has to get out of
    // the way. It used to be this tab's own overlay that closed.
    useSidebarStore.getState().closeSettings();
  }, [skill, toggleSkill]);

  const handleDelete = useCallback(() => {
    if (!skill || skill.builtIn) return;
    deleteSkill(skill.id);
    setSelectedSkillId(null);
    setShowMenu(false);
  }, [skill, deleteSkill, setSelectedSkillId]);

  if (!skill) {
    return (
      <div
        className="customize-detail-panel flex-col items-center justify-center gap-3"
        style={{ backgroundColor: 'var(--c-bg-primary)' }}
      >
        <svg className="h-12 w-12" fill="none" stroke="var(--c-text-tertiary)" viewBox="0 0 24 24" aria-hidden="true" style={{ opacity: 0.4 }}>
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1}
            d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"
          />
        </svg>
        <span className="text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
          Select a skill to view details
        </span>
      </div>
    );
  }

  return (
    <div
      className="customize-detail-panel flex-col"
      style={{ backgroundColor: 'var(--c-bg-primary)' }}
    >
      {/* Header */}
      <div
        className="flex items-center justify-between px-5 py-4"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        <div className="flex items-center gap-3">
          {/* Mobile back button */}
          <button
            type="button"
            className="customize-mobile-back hidden h-7 w-7 items-center justify-center rounded-md transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={() => setSelectedSkillId(null)}
            aria-label="Back to list"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </button>
          <span className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            {skill.name}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {/* Toggle */}
          <ToggleSwitch
            checked={skill.enabled}
            onChange={() => toggleSkill(skill.id)}
            ariaLabel={`${skill.enabled ? 'Disable' : 'Enable'} ${skill.name}`}
          />

          {/* Three-dot menu */}
          <div className="relative" ref={menuRef}>
            <button
              type="button"
              className="flex h-7 w-7 items-center justify-center rounded-md transition-colors rr-hover-bg"
              style={{ color: 'var(--c-text-secondary)' }}
              onClick={() => setShowMenu((v) => !v)}
              aria-label="More options"
            >
              <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="5" r="1.5" />
                <circle cx="12" cy="12" r="1.5" />
                <circle cx="12" cy="19" r="1.5" />
              </svg>
            </button>
            {showMenu && (
              <div
                className="absolute right-0 top-8 z-10 w-44 rounded-lg py-1 shadow-lg"
                style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
              >
                <button
                  type="button"
                  className="flex w-full items-center gap-2 px-3 py-2 text-xs transition-colors rr-hover-bg"
                  style={{ color: 'var(--c-text-primary)' }}
                  onClick={() => { setShowMenu(false); handleTryInChat(); }}
                >
                  Try in chat
                </button>
                {!skill.builtIn && (
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 px-3 py-2 text-xs transition-colors rr-hover-bg"
                    style={{ color: '#ef4444' }}
                    onClick={handleDelete}
                  >
                    Delete
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Metadata */}
      <div className="px-5 py-3" style={{ borderBottom: '1px solid var(--c-border)' }}>
        <div className="mb-2 flex items-center gap-1.5">
          <span className="text-[10px] font-medium" style={{ color: 'var(--c-text-tertiary)' }}>
            Added by
          </span>
          <span className="text-[10px] font-semibold" style={{ color: 'var(--c-text-secondary)' }}>
            {skill.builtIn ? 'Built-in' : 'You'}
          </span>
        </div>
        {skill.description && (
          <p className="text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
            {skill.description}
          </p>
        )}
        {skill.tags.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {skill.tags.map((tag) => (
              <span
                key={tag}
                className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-tertiary)' }}
              >
                {tag}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Preview/Code toggle */}
      <div
        className="flex items-center gap-1 px-5 py-2"
        style={{ borderBottom: '1px solid var(--c-border)' }}
      >
        <button
          type="button"
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors"
          style={{
            backgroundColor: viewMode === 'preview' ? 'var(--c-bg-hover)' : 'transparent',
            color: viewMode === 'preview' ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
          }}
          onClick={() => setViewMode('preview')}
          aria-pressed={viewMode === 'preview'}
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
          Preview
        </button>
        <button
          type="button"
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors"
          style={{
            backgroundColor: viewMode === 'code' ? 'var(--c-bg-hover)' : 'transparent',
            color: viewMode === 'code' ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
          }}
          onClick={() => setViewMode('code')}
          aria-pressed={viewMode === 'code'}
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <polyline points="16 18 22 12 16 6" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} />
            <polyline points="8 6 2 12 8 18" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} />
          </svg>
          Code
        </button>
      </div>

      {/* Body content */}
      <div className="flex-1 overflow-y-auto px-5 py-4">
        {viewMode === 'preview' ? (
          <div
            className="prose-sm text-xs leading-relaxed"
            style={{ color: 'var(--c-text-primary)' }}
          >
            {/* Simple formatted preview — render paragraphs and headers */}
            {skill.body.split('\n').map((line, i) => {
              const trimmed = line.trim();
              if (trimmed === '') return <br key={i} />;
              if (trimmed === '---') return <hr key={i} style={{ borderColor: 'var(--c-border)', margin: '12px 0' }} />;
              // Bold lines (all-caps or ending with colon) as mini-headers
              if (/^[A-Z][A-Z\s&/—]+:/.test(trimmed) || /^#+\s/.test(trimmed)) {
                const text = trimmed.replace(/^#+\s*/, '');
                return (
                  <p key={i} className="mb-1 mt-3 text-xs font-semibold" style={{ color: 'var(--c-text-primary)' }}>
                    {text}
                  </p>
                );
              }
              return (
                <p key={i} className="mb-1" style={{ color: 'var(--c-text-secondary)' }}>
                  {trimmed}
                </p>
              );
            })}
          </div>
        ) : (
          <pre
            className="whitespace-pre-wrap text-[11px] leading-relaxed"
            style={{
              color: 'var(--c-text-secondary)',
              fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
            }}
          >
            <code>{skill.body}</code>
          </pre>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ToggleSwitch — Reusable toggle (same as settings-capabilities-tab)
// ---------------------------------------------------------------------------

function ToggleSwitch({
  checked,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  onChange: () => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={onChange}
      className="relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors"
      style={{ backgroundColor: checked ? 'var(--c-accent)' : 'var(--c-toggle-track)' }}
    >
      <span
        className="pointer-events-none inline-block h-4 w-4 rounded-full shadow-sm transition-transform"
        style={{
          // FINISH.md P3-3221, the same defect P3-120 measured on the settings
          // toggle. `--c-text-primary` in BOTH states puts a dark knob on the
          // accent fill when the switch is ON: 2.51:1 light, 2.21:1 dark,
          // under WCAG 1.4.11's 3:1 and FAINTER than the same knob in the OFF
          // state, so an engaged switch scans as disengaged.
          // `--c-accent-foreground` is the token for whatever sits on an
          // accent fill: 5.92:1 and 6.56:1.
          backgroundColor: checked ? 'var(--c-accent-foreground)' : 'var(--c-text-primary)',
          // FINISH.md P3-117. A PHYSICAL anchor, deliberately, and it is the
          // whole fix for the RTL half of that row. The knob is `absolute`
          // with no inset, so its static position is the CONTENT START -- the
          // track's RIGHT edge under dir="rtl" -- and `translateX(+22px)` then
          // pushes it clear of the pill. Every switch in Settings rendered its
          // knob outside its track in Arabic.
          //
          // `insetInlineStart` would reproduce the bug exactly: it IS the
          // content start. `left: 0` pins both directions to the same origin,
          // which the positive transform is written against.
          //
          // WHAT THIS DOES NOT DO: make the ON position idiomatic for RTL. The
          // knob travels left-to-right in both directions, i.e. it is inside
          // the track and readable but still moves the LTR way. Flipping the
          // travel needs a direction-aware transform, and the transform string
          // is the marker p3-3221-*.test.tsx enumerates knobs by, so that is a
          // change for whoever owns both rows at once.
          left: 0,
          transform: checked ? 'translateX(22px)' : 'translateX(3px)',
        }}
      />
    </button>
  );
}

// ---------------------------------------------------------------------------
// CreateSkillOverlay — Modal for creating new skills
// ---------------------------------------------------------------------------

function CreateSkillOverlay({
  onClose,
  onCreate,
}: {
  onClose: () => void;
  onCreate: (data: { name: string; description: string; body: string }) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');

  const handleSubmit = useCallback((e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !body.trim()) return;
    onCreate({ name: name.trim(), description: description.trim(), body: body.trim() });
  }, [name, description, body, onCreate]);

  return (
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center"
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <form
        onSubmit={handleSubmit}
        className="flex w-full max-w-lg flex-col gap-4 rounded-xl p-6 shadow-xl"
        style={{ backgroundColor: 'var(--c-bg-surface)', border: '1px solid var(--c-border)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
          Create Skill
        </h3>

        <div className="flex flex-col gap-1.5">
          <label className="text-[10px] font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            Name
          </label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={128}
            className="rounded-md px-3 py-2 text-xs outline-none"
            style={{ backgroundColor: 'var(--c-bg-primary)', color: 'var(--c-text-primary)', border: '1px solid var(--c-border)' }}
            placeholder="e.g., Code Review Expert"
            autoFocus
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="text-[10px] font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            Description
          </label>
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={256}
            className="rounded-md px-3 py-2 text-xs outline-none"
            style={{ backgroundColor: 'var(--c-bg-primary)', color: 'var(--c-text-primary)', border: '1px solid var(--c-border)' }}
            placeholder="Brief description of what this skill does"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="text-[10px] font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            Instructions
          </label>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={8}
            className="resize-y rounded-md px-3 py-2 text-xs leading-relaxed outline-none"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              color: 'var(--c-text-primary)',
              border: '1px solid var(--c-border)',
              fontFamily: "'JetBrains Mono', monospace",
              // FINISH.md P3-61. The global `code, pre, kbd, samp` rule in
              // globals.css turns JetBrains Mono's programming ligatures off
              // everywhere the product DRAWS code; a <textarea> is where the
              // user WRITES it, and no element selector reaches it. Without
              // this, an instruction containing `!=` or `<=` is displayed back
              // to its own author as a character they did not type and cannot
              // select half of.
              fontVariantLigatures: 'none',
              fontFeatureSettings: "'calt' 0, 'liga' 0, 'clig' 0",
            }}
            placeholder="Write the instructions the AI should follow..."
          />
        </div>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-4 py-2 text-xs font-medium transition-colors rr-hover-bg"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!name.trim() || !body.trim()}
            className="rounded-md px-4 py-2 text-xs font-medium transition-colors"
            style={{
              backgroundColor: name.trim() && body.trim() ? 'var(--c-accent)' : 'var(--c-bg-hover)',
              color: name.trim() && body.trim() ? '#fff' : 'var(--c-text-tertiary)',
              cursor: name.trim() && body.trim() ? 'pointer' : 'not-allowed',
            }}
          >
            Create
          </button>
        </div>
      </form>
    </div>
  );
}
