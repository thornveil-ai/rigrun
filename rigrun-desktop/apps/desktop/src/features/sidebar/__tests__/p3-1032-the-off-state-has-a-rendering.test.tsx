// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1032 -- "Skills lists 11 built-in skills; 5 say Active and 6
// have a blank second line", 2026-09-15 dumb-user audit.
//
// Not "Inactive" -- NOTHING. `{skill.enabled && <span>Active</span>}` gave the
// negative case no rendering at all, so six rows came out physically shorter
// than the five beside them, which reads as data that failed to load rather
// than as a state. The audit checked the data and found it right: Settings ->
// Capabilities independently agrees on "5 skills active". The defect was
// entirely in what the OFF state looked like, which was nothing.
//
// The general shape, which is why it is worth a test rather than a one-line
// diff: a conditional render is a decision that the false branch has no
// information in it. Here it had the same information as the true branch.
//
// WHAT THIS FILE CANNOT SEE: the row HEIGHTS the audit actually measured.
// jsdom computes no layout. It asserts the thing that caused them -- that
// every skill row carries a state line, whichever state it is in.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';

interface FakeSkill {
  id: string;
  name: string;
  builtIn: boolean;
  enabled: boolean;
  description?: string;
}

const SKILLS: FakeSkill[] = [
  { id: 'sk_on_1', name: 'Summarise', builtIn: true, enabled: true },
  { id: 'sk_on_2', name: 'Translate', builtIn: true, enabled: true },
  { id: 'sk_off_1', name: 'Diagram', builtIn: true, enabled: false },
  { id: 'sk_off_2', name: 'Cite sources', builtIn: true, enabled: false },
  { id: 'sk_off_3', name: 'Proofread', builtIn: true, enabled: false },
];

const storeState = {
  skills: SKILLS,
  searchQuery: '',
  setSearch: vi.fn(),
  selectedSkillId: null as string | null,
  setSelectedSkillId: vi.fn(),
  fetchSkills: vi.fn(),
  createSkill: vi.fn(),
  viewMode: 'preview',
  setViewMode: vi.fn(),
  updateSkill: vi.fn(),
  deleteSkill: vi.fn(),
};

vi.mock('@/stores/skillsStore', () => {
  const useSkillsStore = <T,>(selector: (s: typeof storeState) => T): T => selector(storeState);
  useSkillsStore.getState = () => storeState;
  return { useSkillsStore };
});

vi.mock('@/stores/sidebarStore', () => ({
  useSidebarStore: <T,>(selector: (s: Record<string, unknown>) => T): T =>
    selector({ closeSettings: vi.fn() }),
}));

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: <T,>(selector: (s: Record<string, unknown>) => T): T =>
    selector({ activeConversationId: null, conversations: new Map() }),
}));

import { SettingsSkillsTab } from '../settings-skills-tab';

afterEach(() => cleanup());

describe('every skill row states its state (P3-1032)', () => {
  it('a disabled skill is labelled, not left blank', () => {
    render(<SettingsSkillsTab />);

    for (const s of SKILLS) {
      const line = screen.getByTestId(`skill-state-${s.id}`);
      // The finding in one assertion: before the fix, three of these five
      // elements did not exist.
      expect(line.textContent?.trim()).not.toBe('');
    }
  });

  it('the two states are different words, so the label carries the fact', () => {
    render(<SettingsSkillsTab />);

    const on = screen.getByTestId('skill-state-sk_on_1').textContent?.trim();
    const off = screen.getByTestId('skill-state-sk_off_1').textContent?.trim();

    // A fix that rendered the SAME word for both would satisfy the case
    // above while telling the user nothing, which is the failure mode of
    // "just make the row the right height".
    expect(on).not.toEqual(off);
    expect(on).toBeTruthy();
    expect(off).toBeTruthy();
  });

  it('the count of active rows still matches the data', () => {
    render(<SettingsSkillsTab />);

    const active = screen.getByTestId('skill-state-sk_on_1').textContent?.trim();
    const labelled = SKILLS.filter(
      (s) => screen.getByTestId(`skill-state-${s.id}`).textContent?.trim() === active,
    );
    // The audit's other half: the DATA was right the whole time. Two of five
    // here, and the rendering must not have quietly changed that.
    expect(labelled.map((s) => s.id)).toEqual(['sk_on_1', 'sk_on_2']);
  });
});
