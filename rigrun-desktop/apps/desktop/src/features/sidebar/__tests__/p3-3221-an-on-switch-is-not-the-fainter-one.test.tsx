// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-3221 -- two more toggles paint the same invisible knob.
//
// P3-120 measured it on `settings-dialog.tsx` and fixed one copy. The same
// component is written out THREE times in this tree, and the other two still
// set the knob to `--c-text-primary` in both states. On the accent fill that
// is 2.51:1 light and 2.21:1 dark -- under WCAG 1.4.11's 3:1, and FAINTER
// than the same knob in the OFF state (10.10:1 / 9.43:1), so an engaged
// switch scans as disengaged.
//
// TWO ARMS, because neither alone is a proof:
//
//   1. A RENDER arm. It drives the real component and reads the style the
//      browser would get. It proves the behaviour for the one site it can
//      reach.
//   2. A SOURCE arm, and this file says so rather than implying otherwise:
//      per WAVES.md, "a gate that greps proves a NAME; only a gate that RUNS
//      proves a behaviour". Here the subject genuinely IS a name -- which
//      CSS custom property is written into the ON branch -- and the arm
//      exists to cover the sites the render arm cannot mount and, more
//      importantly, a FOURTH copy somebody adds next month. It enumerates
//      every knob in the tree by the transform that defines one.
//
// WHAT NEITHER ARM CAN SEE: the rendered contrast. jsdom resolves no custom
// properties and computes no colour. The token values are gated separately by
// `p3-120-the-tablist-is-one-tab-stop.test.tsx`, which reads globals.css and
// asserts --c-accent-foreground on --c-accent clears 3:1 and beats half the
// OFF-state ratio. This file asserts the components ASK for that token; that
// file asserts the token is worth asking for. Deleting either leaves a hole.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';

const SIDEBAR_DIR = path.resolve(__dirname, '..');

/** The transform is what makes an element a toggle knob; the colour is what is under test. */
const KNOB_MARKER = 'translateX(22px)';

const ON_TOKEN = '--c-accent-foreground';
const OFF_TOKEN = '--c-text-primary';

// FINISH.md [[P0-225]] / ratchet `storeDoubleMocks`. The first draft of this
// file hand-mocked `@/stores/skillsStore` and `@/stores/conversationStore`,
// copying the pattern from `p3-1032-the-off-state-has-a-rendering.test.tsx` --
// and `ratchet-gate` counted both, correctly: a hand-written double can invent
// a store shape the product then calls, and the ceiling may only shrink. The
// real stores are SEEDED instead, which also means this file renders against
// whatever shape `Skill` actually has rather than a local guess at it.
import { seedStore } from '@/stores/__tests__/support/seed-store';
import { useSkillsStore } from '@/stores/skillsStore';
import { useSidebarStore } from '@/stores/sidebarStore';

const SKILLS = [
  { id: 'sk_on', name: 'Summarise', builtIn: true, enabled: true, tags: [], body: 'Summarise.' },
  { id: 'sk_off', name: 'Diagram', builtIn: true, enabled: false, tags: [], body: 'Diagram.' },
];

/** Seed the two real stores the customize page reads, with one skill selected. */
function seedSkills(selectedSkillId: string): void {
  seedStore(useSkillsStore, {
    skills: SKILLS,
    selectedSkillId,
    viewMode: 'preview',
  } as never);
}

import { SettingsSkillsTab } from '../settings-skills-tab';

afterEach(() => cleanup());

/** The knob is the only child span of the switch button. */
function knobStyleOf(sw: HTMLElement): string {
  const knob = sw.querySelector('span');
  expect(knob, 'the switch rendered no knob element at all').toBeTruthy();
  return (knob as HTMLElement).getAttribute('style') ?? '';
}

describe('P3-3221 -- an ON switch is not the fainter one', () => {
  it('render: the ON knob asks for the accent foreground', () => {
    seedSkills('sk_on');
    render(<SettingsSkillsTab />);

    const on = screen
      .getAllByRole('switch')
      .find((s) => s.getAttribute('aria-checked') === 'true');
    expect(on, 'no switch was in the ON state, so the ON colour was never read').toBeTruthy();

    const style = knobStyleOf(on as HTMLElement);
    // The whole finding in one assertion: before the fix this said
    // --c-text-primary, which is the OFF colour.
    expect(style).toContain(ON_TOKEN);
    expect(style).toContain(KNOB_MARKER);
  });

  it('render: the OFF knob is unchanged, so the fix did not just swap the bug over', () => {
    seedSkills('sk_off');
    render(<SettingsSkillsTab />);

    const off = screen
      .getAllByRole('switch')
      .find((s) => s.getAttribute('aria-checked') === 'false');
    expect(off, 'no switch was in the OFF state').toBeTruthy();

    const style = knobStyleOf(off as HTMLElement);
    expect(style).toContain(OFF_TOKEN);
    expect(style).not.toContain(ON_TOKEN);
  });

  it('source: every toggle knob in this directory branches on the ON token', () => {
    const files = fs
      .readdirSync(SIDEBAR_DIR)
      .filter((f) => f.endsWith('.tsx'))
      .map((f) => [f, fs.readFileSync(path.join(SIDEBAR_DIR, f), 'utf8')] as const)
      .filter(([, text]) => text.includes(KNOB_MARKER));

    // Calibration: if this drops to zero the arm has stopped measuring its
    // subject and would pass for the wrong reason. Three copies of one
    // component is itself the duplicate-implementation class this repository
    // files under a dozen names; the count is asserted so that consolidating
    // them is a deliberate edit here rather than a silent loss of coverage.
    expect(files.length, 'no file in this directory renders a toggle knob any more').toBe(3);

    for (const [name, text] of files) {
      // Read only the declaration block that carries the knob transform.
      const at = text.indexOf(KNOB_MARKER);
      const open = text.lastIndexOf('style={{', at);
      expect(open, `${name}: the knob transform is not inside a style block`).toBeGreaterThan(-1);
      // Strip line comments FIRST. WAVES.md: do not assert against your own
      // explanation -- the fix for this row carries a comment that names
      // `--c-accent-foreground` while explaining why the knob needs it, and a
      // raw substring search over the block therefore reads the documentation
      // of the fix as the fix. Measured: reverting the customize-page knob to
      // `--c-text-primary` left this arm GREEN until the strip was added.
      const lines = text.slice(open, at).split(/\r?\n/);
      const block = lines.map((l) => l.replace(/\/\/.*$/, '')).join(' ');

      expect(
        block,
        `${name}: the toggle knob does not paint ${ON_TOKEN} when it is on. On the accent `
          + 'track --c-text-primary is 2.51:1 light / 2.21:1 dark, which is under WCAG 1.4.11 '
          + 'and fainter than the same knob in the OFF state.',
      ).toContain(ON_TOKEN);

      expect(
        block,
        `${name}: the knob lost its OFF colour; ${OFF_TOKEN} is what it paints off the accent track.`,
      ).toContain(OFF_TOKEN);
    }
  });
});
