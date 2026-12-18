// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-112 and P3-118 -- the clause that outlived the rest of both rows.
 *
 * Everything else in those two rows is closed: the per-component
 * AuthStateMachine became one module-scoped machine, `last_used` became
 * `last_active`, `current: i === 0` became the server's `is_current`, the
 * hand-written "This device / Local / Now / Current" seed row is gone, and the
 * font selector gained a boot path. This did not move:
 *
 *     {session?.role ?? 'user'}
 *
 * rendered in `var(--c-success)` -- the colour this design system uses for
 * "this is fine". On a profile with NO SESSION the same panel shows
 * 'Unknown user' and 'User ID: ---' two lines above, and then asserts a
 * confident 'user' beside them in green. That is the absent-versus-known
 * conflation this repository files constantly, on the one screen whose entire
 * job is answering "who am I signed in as".
 *
 * THIS TEST READS THE COMPONENT SOURCE, deliberately. The account tab pulls in
 * the auth machine, the sessions endpoint, the display-name store and three
 * confirm flows; rendering it to assert one span would put the harness between
 * the assertion and the defect, and the defect IS one expression. The rule
 * being pinned is a source-level rule: no branch of this badge may substitute
 * a role when none was read.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

const SRC = readFileSync(
  join(process.cwd(), 'apps', 'desktop', 'src', 'features', 'sidebar', 'settings-account-tab.tsx'),
  'utf8',
);

/** The file minus its comments, so a quotation of the old defect is not a match. */
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('P3-112 an unestablished role is not rendered as one', () => {
  it('does not substitute a default role for an absent session', () => {
    expect(CODE).not.toMatch(/session\?\.role\s*\?\?\s*'user'/);
    expect(CODE).not.toMatch(/session\?\.role\s*\?\?\s*'admin'/);
    expect(CODE).not.toMatch(/session\?\.role\s*\|\|\s*'/);
  });

  it('distinguishes a read role from an unread one', () => {
    // The distinction has to EXIST in the component, or "render nothing" and
    // "render a guess" are the same code.
    expect(CODE).toMatch(/roleKnown/);
    expect(CODE).toMatch(/data-role-known=/);
  });

  it('does not colour an unknown role as a success state', () => {
    const badge = CODE.match(/const roleBadgeColor =[\s\S]*?;/);
    expect(badge, 'roleBadgeColor moved or was renamed -- re-pin it').not.toBeNull();
    // The unknown branch is the one before the first `?`. It must not paint
    // the success token, which is what the old `: { text: --c-success }`
    // fall-through did for every session that was never established.
    const unknownBranch = badge![0].split('?')[0] + badge![0].split('?')[1];
    expect(unknownBranch).not.toContain('--c-success');
  });

  it('still tells an admin apart from an ordinary user', () => {
    // The mutation guard: "always render unknown" passes everything above.
    expect(CODE).toContain("session?.role === 'admin'");
    expect(CODE).toContain('--c-accent');
    expect(CODE).toContain('--c-success');
  });
});
