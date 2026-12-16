// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-125 (5) -- RBAC ON THE CONVERSATION MENU COULD NOT FAIL.
 *
 * `conversation-context-menu.tsx` built its UserPermissions as
 *
 *     role: (session?.role as UserRole) ?? 'admin'
 *
 * so an ABSENT session resolved to the highest role in the system, and the
 * `-no-auth` launcher resolved to it too. Both reachable branches returned
 * `admin`, which means every `canExport` / `canShare` / `canDelete` /
 * `canUseAsTemplate` gate below it returned true unconditionally. The filter
 * looked like access control and was a decoration.
 *
 * WHAT THIS FILE PINS, and why it is two assertions and not one. A fix that
 * only lowers the default is untestable from the outside, because the visible
 * behaviour for this machine's owner MUST NOT CHANGE: with no owner id passed
 * -- which is how all four call sites call them -- 'user' answers true exactly
 * as 'admin' did. So the first block asserts the owner keeps every verb, and
 * the second asserts the thing that actually moved: 'user' is NOT 'admin', and
 * the difference is visible the moment content belongs to somebody else.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';
import {
  canShare,
  canDelete,
  canExport,
  canUseAsTemplate,
  type UserPermissions,
} from '@/lib/classification-guard';

/** Exactly what the menu now builds when no session exists. */
const NO_SESSION: UserPermissions = { role: 'user', userId: '', clearance: undefined };
/** What it used to build. */
const OLD_DEFAULT: UserPermissions = { role: 'admin', userId: '', clearance: undefined };

describe('P3-125 an absent role is not administrator', () => {
  it('leaves the owner of this machine every verb the menu offers', () => {
    // The four call sites pass no owner id. Behaviour preservation is the
    // precondition for the fix being shippable at all.
    expect(canShare(NO_SESSION)).toBe(true);
    expect(canDelete(NO_SESSION)).toBe(true);
    expect(canExport(NO_SESSION)).toBe(true);
    expect(canUseAsTemplate(NO_SESSION)).toBe(true);
  });

  it('is no longer administrator over content somebody else owns', () => {
    // The old default said yes here, for a role nobody ever established.
    expect(canShare(OLD_DEFAULT, 'someone-else')).toBe(true);
    expect(canShare(NO_SESSION, 'someone-else')).toBe(false);
    expect(canDelete(NO_SESSION, 'someone-else')).toBe(false);
  });

  /**
   * THE ASSERTION THAT ACTUALLY CLOSES THE ROW.
   *
   * Everything above exercises classification-guard, which was never the
   * defect: the guard answered correctly all along and the COMPONENT handed it
   * 'admin'. A test that only drives the guard proves the harness, not the
   * product -- so this one reads the component and pins the default itself.
   */
  it('builds its permissions with a non-privileged default, in the component', () => {
    const src = readFileSync(
      join(process.cwd(), 'apps', 'desktop', 'src', 'features', 'sidebar', 'conversation-context-menu.tsx'),
      'utf8',
    );
    const hit = src.match(/role: \(session\?\.role as UserRole\) \?\?[^\r\n]*/);
    const line = hit ? hit[0] : undefined;
    expect(line, 'the permissions default moved or was renamed -- re-pin it').toBeDefined();
    expect(line).not.toContain("'admin'");
    expect(line).toContain("'user'");
  });

  it('still refuses a viewer, so the gate is not simply open', () => {
    const viewer: UserPermissions = { role: 'viewer', userId: 'v', clearance: undefined };
    expect(canShare(viewer)).toBe(false);
    expect(canDelete(viewer)).toBe(false);
  });
});
