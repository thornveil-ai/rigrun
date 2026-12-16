// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PARITY 6.8 -- nav continuity. Opening Artifacts left the application.
 *
 * The sidebar reached the gallery with `window.location.assign('/artifacts')`:
 * a hard navigation to a different Next page, which renders no Sidebar. The
 * entire left rail went with it -- conversation list, search, Projects,
 * Customize, the account footer -- and the only way back was a single
 * back-link. Every other view in the product keeps the nav you arrived by, and
 * so does claude.ai.
 *
 * Projects had the identical defect and took the identical fix as PARITY 5.1;
 * the comment in page.tsx that introduced its in-pane render actually pointed
 * at this row as the one still outstanding.
 *
 * THREE PROPERTIES, and the third is the one that keeps it honest:
 *
 *  1. Choosing Artifacts raises a flag the shell reads. It must not navigate.
 *  2. The nav highlights Artifacts while it is open. The old code had a
 *     three-branch `active` expression for a four-item nav, excused by a
 *     comment reasoning that there was no sidebar on that page to highlight.
 *     True then, and the excuse expired with the hard navigation.
 *  3. Exactly one main-pane view is open at a time. Two independent booleans
 *     deciding one slot is a race waiting to be written, and 'chats' -- which
 *     raises neither -- has to lower BOTH or it cannot get back to the chat.
 *
 * The gallery component itself is covered separately; what is asserted here is
 * the shell contract, because "the sidebar disappeared" is a fact about the
 * shell rather than about the gallery's markup.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { useSidebarStore } from '@/stores/sidebarStore';

beforeEach(() => {
  useSidebarStore.setState({
    projectsOpen: false,
    artifactsOpen: false,
    customizeOpen: false,
  } as never);
});

describe('the artifacts gallery is a pane, not a page', () => {
  it('opening it raises a flag the shell can render from', () => {
    useSidebarStore.getState().openArtifacts();
    expect(useSidebarStore.getState().artifactsOpen).toBe(true);
  });

  it('closing it puts the chat back', () => {
    useSidebarStore.getState().openArtifacts();
    useSidebarStore.getState().closeArtifacts();
    expect(useSidebarStore.getState().artifactsOpen).toBe(false);
  });

  // One slot, one occupant. Whichever order the user clicks in.
  it('opening Artifacts closes Projects, and the reverse', () => {
    useSidebarStore.getState().openProjects();
    useSidebarStore.getState().openArtifacts();
    expect(useSidebarStore.getState().projectsOpen).toBe(false);
    expect(useSidebarStore.getState().artifactsOpen).toBe(true);

    useSidebarStore.getState().openProjects();
    expect(useSidebarStore.getState().artifactsOpen).toBe(false);
    expect(useSidebarStore.getState().projectsOpen).toBe(true);
  });

  it('a reset leaves no pane open', () => {
    useSidebarStore.getState().openArtifacts();
    useSidebarStore.getState().reset();
    expect(useSidebarStore.getState().artifactsOpen).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The shell wiring. A source read, for the same reason request-payload-parity
// gives: the failure being guarded is "a line went back to what it was", and
// standing up the whole shell to observe a navigation that must NOT happen is
// a great deal of machinery to prove an absence.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';

const SIDEBAR = fs.readFileSync(
  path.resolve(__dirname, '..', '..', 'sidebar', 'sidebar.tsx'),
  'utf8',
);

/** Code only: the comments here narrate the removed navigation at length. */
const SIDEBAR_CODE = SIDEBAR.replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((l) => !/^\s*(\/\/|\*)/.test(l))
  .join('\n');

describe('the sidebar does not navigate away to show artifacts', () => {
  it('reads the file it thinks it does', () => {
    expect(SIDEBAR_CODE).toContain('handleNavChange');
  });

  it('calls openArtifacts instead of assigning a location', () => {
    expect(SIDEBAR_CODE).toContain('openArtifacts()');
    expect(
      SIDEBAR_CODE,
      'a hard navigation is back in the sidebar. It takes the whole left rail ' +
        'with it, which is the entire subject of PARITY 6.8.',
    ).not.toMatch(/window\.location\.assign/);
    expect(SIDEBAR_CODE).not.toContain('artifactsPath');
  });

  // Property 2: the highlight. Asserted on the expression rather than by
  // rendering, because what regressed before was the expression -- three
  // branches for four items.
  it('offers the nav a fourth answer', () => {
    expect(
      SIDEBAR_CODE,
      "the nav's `active` expression has no artifacts branch, so the rail shows " +
        'Chats while the gallery fills the pane',
    ).toMatch(/artifactsOpen[\s\S]{0,40}'artifacts'/);
  });
});
