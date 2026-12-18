// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FIXTURE for p0-218-unhandled-rejections-fail-the-run.test.ts — FINISH.md
 * P0-224, the rejection that lands after the file's last assertion.
 *
 * Parameterised by `LATE_PROBE_MS` so the HORIZON is the variable rather than
 * the shape. That is the whole point: P0-224 was written down as
 * `setTimeout(() => void Promise.reject(...), 50)` producing silence, and at 50
 * the callback NEVER RUNS AT ALL — the worker is gone. Sweeping the delay is
 * what separates "the runner heard nothing" from "nothing happened", and those
 * are very different defects.
 *
 * It writes a line to `LATE_PROBE_OUT` from inside the callback, so the control
 * can tell those two apart instead of inferring from silence.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';

const OUT = process.env.LATE_PROBE_OUT;
const MS = Number(process.env.LATE_PROBE_MS ?? '0');

describe('one rejection at a configurable horizon', () => {
  it('schedules a rejection and then passes', () => {
    // FINISH.md P3-1542. `setTimeout(…, 0)` is a REQUEST, not a guarantee, and
    // on a contended event loop a "0 ms" macrotask lands several milliseconds
    // late — inside the 1–4 ms window this fixture's own control documents as
    // silent. The control could see that the callback FIRED but not that it
    // fired late, so a busy machine and a widened runner window produced the
    // same red. Recording the real delay is what tells those apart, and it is
    // the difference between "your code is wrong" and "could not check".
    const scheduledAt = performance.now();
    setTimeout(() => {
      const lateByMs = performance.now() - scheduledAt;
      // No fallback: if the control forgot to say where to write, this throws
      // inside the callback and the control sees an empty file plus a crash,
      // rather than a clean "did not fire" it would read as a measurement.
      fs.appendFileSync(OUT as string, `FIRED ms=${MS} late_by_ms=${lateByMs.toFixed(3)}\n`);
      void Promise.reject(new TypeError(`horizon-${MS}: setRollingAliasHealth is not a function`));
    }, MS);
    expect(1).toBe(1);
  });
});
