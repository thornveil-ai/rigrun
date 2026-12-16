// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FIXTURE for p0-218-unhandled-rejections-fail-the-run.test.ts. Not collected
 * by the suite: `.fixture.ts`, not `.test.ts`.
 *
 * The shape P0-218 is about, reduced to one line: a hand-listed module mock is
 * missing an export, the code under test calls it fire-and-forget, and the
 * TypeError lands in a promise nobody is awaiting. Every assertion in the file
 * still passes.
 */
import { describe, it, expect } from 'vitest';

describe('a file that passes every assertion while throwing', () => {
  it('reports PASS', () => {
    void Promise.resolve().then(() => {
      throw new TypeError('setRollingAliasHealth is not a function');
    });
    expect(1).toBe(1);
  });
});
