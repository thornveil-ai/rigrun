// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-139 -- EVERY PROJECT CARD'S MENU WAS UNCLICKABLE, AND ON THE
// SECOND CARD THE CLICK LANDED ON A DIFFERENT BUTTON.
//
// One root cause, and it is a single class list. The grid was
// `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3`, and every one of those
// breakpoints keys on the VIEWPORT. The dashboard renders inside a ~250px
// sidebar panel, so a 1600px window put THREE columns into 250px: 66px per
// card. Measured then: the kebab sat at x=161 on a card spanning x=24..90 --
// 95px outside its own card -- and `elementFromPoint` at its centre returned
// the grid container, or on the second card the New Project button. Settings,
// Archive and Delete were unreachable by mouse, which also closed the recovery
// path for P3-138.
//
// WHAT THIS FILE CAN AND CANNOT PROVE, said first rather than implied.
// jsdom has NO LAYOUT ENGINE: it computes no widths, so the x=161 measurement
// cannot be reproduced here and neither can `elementFromPoint`. Asserting a
// pixel in jsdom would be asserting on nothing, which is the defect class this
// repository files most often.
//
// So the assertions are on the two PROPERTIES that made the pixels wrong, and
// each one fails if the old code comes back:
//
//   1. The dashboard's column count is derived from the CONTAINER, and no
//      viewport breakpoint variant decides it. Read from the source, because
//      rendering the dashboard would need five stores and would still not
//      lay anything out.
//   2. A card's title can shorten -- `truncate` needs `min-w-0` on every flex
//      ancestor, because a flex item's default `min-width: auto` is its
//      content width. Without it the name pushed the row wider instead of
//      ellipsing, which is why the classification badge bled outside the card
//      border. Driven on the real component, not read.
//
// The real pixel proof belongs to a browser and is owed to e2e; that is stated
// here so a green run is not read as one.
// ---------------------------------------------------------------------------

import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('@/stores/projectStore', () => ({
  useProjectStore: (selector: (s: unknown) => unknown) => selector({}),
}));

import { ProjectCard } from '../project-card';

const DESKTOP_ROOT = join(__dirname, '..', '..', '..', '..', '..', '..');
const DASHBOARD = join(
  DESKTOP_ROOT, 'apps', 'desktop', 'src', 'features', 'projects', 'project-dashboard.tsx',
);

/** The dashboard source with whole-line comments dropped, so the explanation
 *  of the defect is never read as an instance of it (FINISH.md P0-284). */
function dashboardCode(): string {
  return readFileSync(DASHBOARD, 'utf8')
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
}

const PROJECT = {
  id: 'p1',
  name: 'A project whose name is far too long to fit inside a narrow card',
  description: 'Cold storage for the things that do not fit anywhere else, at length.',
  color: '#4DACB0',
  icon: 'folder',
  classification: 'unclassified',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

describe('P3-139 -- cards lay out against their container', () => {
  afterEach(cleanup);

  it('the column count is derived from the container, not from the viewport', () => {
    const code = dashboardCode();
    expect(
      code,
      'the project grid no longer states a container-relative track list; a viewport ' +
        'breakpoint deciding the column count inside a 250px panel is the whole defect',
    ).toContain('repeat(auto-fill');
  });

  it('no viewport breakpoint variant sets the project grid column count', () => {
    const code = dashboardCode();
    // `sm:` and `lg:` are MEDIA queries in Tailwind: they ask how wide the
    // WINDOW is, and the window is not what this grid lives in.
    const offenders = [...code.matchAll(/\b(?:sm|md|lg|xl|2xl):grid-cols-\d/g)].map((m) => m[0]);
    expect(
      offenders,
      'a viewport breakpoint is deciding the column count again: ' + offenders.join(', '),
    ).toEqual([]);
  });

  it('a long project name can shorten: every flex ancestor of the title allows it', () => {
    render(
      <ProjectCard
        project={PROJECT as never}
        isActive={false}
        conversationCount={3}
        onSelect={() => {}}
        onArchive={() => {}}
        onDelete={() => {}}
        onSettings={() => {}}
      />,
    );

    const title = screen.getByText(PROJECT.name);
    expect(title.className, 'the title lost `truncate`').toContain('truncate');

    // THE ASSERTION THAT BITES. `truncate` is `overflow:hidden;text-overflow:
    // ellipsis;white-space:nowrap` and it does nothing inside a flex item
    // whose min-width is auto. Walk up to the card root and require min-w-0 on
    // every flex box in between.
    // Only a child of a ROW flex is at risk: in a COLUMN flex the horizontal
    // axis is the cross axis, where `min-width: auto` does not apply. Testing
    // every flex box on the chain over-matched on the first draft and reported
    // two boxes that are fine.
    const offenders: string[] = [];
    let node: HTMLElement | null = title.parentElement;
    while (node && !node.className.includes('rounded-lg')) {
      const parentCls = (node.parentElement?.className as string) || '';
      const inRowFlex = parentCls.includes('flex') && !parentCls.includes('flex-col');
      const cls = (node.className as string) || '';
      if (inRowFlex && !cls.includes('min-w-0')) offenders.push(cls || '(no class)');
      node = node.parentElement;
    }
    expect(
      offenders,
      'an ancestor of the project title is a flex item with min-width:auto, so `truncate` ' +
        'cannot shorten the name and it widens the row instead -- which is what pushed the ' +
        'classification badge outside the card border: ' + offenders.join(' | '),
    ).toEqual([]);
  });

  it('the title carries no fixed pixel ceiling standing in for the container width', () => {
    render(
      <ProjectCard
        project={PROJECT as never}
        isActive={false}
        conversationCount={0}
        onSelect={() => {}}
        onArchive={() => {}}
        onDelete={() => {}}
        onSettings={() => {}}
      />,
    );
    const title = screen.getByText(PROJECT.name);
    expect(
      /max-w-\[\d+px\]/.test(title.className),
      'the title is back to a hardcoded max-width. That is the same mistake as the ' +
        'breakpoint grid one level down: a constant standing in for a width nobody measured.',
    ).toBe(false);
  });
});
