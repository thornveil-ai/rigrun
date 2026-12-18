// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The sidebar nav must name the view that is actually on screen.
 *
 * WHAT WAS WRONG. `active={projectsOpen ? 'projects' : 'chats'}` -- a
 * two-value rule for a four-item nav. Open Customize and the overlay filled
 * the screen while the nav went on saying Chats. The answer was already in the
 * component: `customizeOpen` is read three lines above the call site.
 *
 * WHY A TEST RATHER THAN JUST THE FIX. A ternary chain is exactly the shape
 * that silently loses a case when the next view is added: the new state gets a
 * store flag, a panel and a nav item, and the chain is not touched, so the nav
 * keeps confidently naming the wrong place. The failure is invisible -- nothing
 * throws, nothing renders blank, the highlight is simply on the wrong row.
 *
 * WHAT THE CHAIN OWES HAS CHANGED TWICE SINCE, which is the argument for the
 * test rather than against it -- both times the membership moved and nothing
 * else had to.
 *
 * Artifacts was excused here: a hard navigation to /artifacts, which rendered
 * no Sidebar, so there was no highlight to get wrong. PARITY 6.8 put the
 * gallery in the main pane and the excuse expired -- it is owed now.
 *
 * Customize went the other way. PARITY 7.5 / 7.6 folded it into the Settings
 * dialog as a Skills tab, so the nav item opens a MODAL. A modal is not a
 * place in the nav, any more than Settings is, and the shell behind it
 * genuinely is still showing Chats. Claiming Customize would now be the lie
 * this file was written to catch, pointed the other way.
 */

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { SidebarNav, type NavItem } from '@/features/sidebar/sidebar-nav';

afterEach(cleanup);

/** Which nav row is marked current, by its label. */
function activeRow(): string | null {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('nav button'));
  const marked = rows.filter(
    (r) => r.getAttribute('aria-current') === 'page' || r.getAttribute('aria-selected') === 'true',
  );
  // More than one marked row is its own defect: "you are here" cannot be two
  // places, and a reader would have no way to tell which is meant.
  expect(
    marked.length,
    `${marked.length} nav rows claim to be current: ${marked.map((m) => m.textContent).join(', ')}`,
  ).toBeLessThan(2);
  return marked[0]?.textContent?.trim() ?? null;
}

describe('the sidebar nav says where you are', () => {
  // Positive control first. If SidebarNav marks nothing at all, every
  // expectation below about WHICH row is marked would be satisfied by null.
  it('marks a row at all', () => {
    render(<SidebarNav active="chats" />);
    expect(
      activeRow(),
      'no nav row is marked current, so the highlight this file is about does not exist',
    ).toBeTruthy();
  });

  // SidebarNav can render any of them as current; which ones the CALL SITE
  // may legitimately pass is the separate question below.
  it.each<[NavItem, string]>([
    ['chats', 'Chats'],
    ['projects', 'Projects'],
    ['artifacts', 'Artifacts'],
    ['customize', 'Customize'],
  ])('marks %s', (item, label) => {
    render(<SidebarNav active={item} />);
    expect(activeRow(), `active="${item}" did not mark the ${label} row`).toContain(label);
  });

  // The other half, and the one that actually regressed: the call site has to
  // PASS the case. A component that can render a state correctly while nothing
  // ever asks it to is this codebase's signature defect -- a feature fully
  // built and never joined up.
  //
  // Derived from the nav's OWN item list rather than from a copy of it, so
  // adding a fifth item fails here until the chain is taught about it. That is
  // the failure this file exists for: nothing throws, nothing renders blank,
  // the highlight is simply on the wrong row.
  it('the active expression covers every in-shell view, and claims no modal', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const here = (f: string) =>
      fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');

    const navItems = [...here('sidebar-nav.tsx').matchAll(/^\s*id: '([a-z]+)',$/gm)].map(
      (m) => m[1],
    );
    expect(navItems.length, 'no nav items were found to check against').toBeGreaterThan(3);

    const call = here('sidebar.tsx').match(/active=\{[\s\S]*?\n\s*\}/);
    expect(
      call?.[0],
      'no `active={...}` prop was found on SidebarNav in sidebar.tsx. Either the prop ' +
        'moved -- teach this check its new shape -- or the nav no longer says where you are.',
    ).toBeTruthy();
    const expr = call![0];

    // Customize opens the Settings dialog (PARITY 7.5 / 7.6). Everything else
    // in the nav is a view rendered in the main pane, beside this rail.
    const MODAL_ITEMS = ['customize'];

    for (const item of navItems) {
      if (MODAL_ITEMS.includes(item)) {
        expect(
          expr,
          `the nav claims '${item}' as the current view, but it opens a modal. ` +
            'Nothing in the rail is current while a dialog is up -- the shell behind ' +
            'it is still showing whatever it was showing.',
        ).not.toContain(`'${item}'`);
        continue;
      }
      expect(
        expr,
        `the nav's active view is computed as \`${expr}\`, which can never be ` +
          `'${item}' -- so that view fills the pane while the rail names a different ` +
          'one. Every in-shell view needs a branch.',
      ).toContain(`'${item}'`);
    }
  });
});
