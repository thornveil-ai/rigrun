// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FIXTURE for p0-218-unhandled-rejections-fail-the-run.test.ts — the negative
 * control. Identical to leaks-during-a-test.fixture.ts except that its promise
 * resolves, so a harness that reports exit 1 for everything cannot pass the
 * positive control by accident.
 */
import { describe, it, expect } from 'vitest';

describe('a file that passes every assertion and throws nothing', () => {
  it('reports PASS', () => {
    void Promise.resolve().then(() => 'setRollingAliasHealth returned');
    expect(1).toBe(1);
  });
});
