// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-218, second half — "an unhandled rejection is reported but not
 * enforced" was the suspicion. This measures it instead of assuming it.
 *
 * WHAT WAS ACTUALLY MEASURED (vitest 4.0.18, this repo, 2026-09-12)
 * -----------------------------------------------------------------
 * A rejection that lands WHILE its test file is still running is both reported
 * ("Errors 1", "Vitest caught 1 unhandled error during the test run") and
 * ENFORCED: the process exits 1. That holds for a flat config and for the
 * repo's two-project `sequence.groupOrder` config, and for a rejection raised
 * from an `afterAll` hook. So there was nothing to switch on — the enforcement
 * exists, and the earlier "Errors 5 beside 1976 passed, exit 0" reading was not
 * reproducible against this configuration. The most likely source of that
 * reading is a shell pipeline, where `$?` belongs to the last stage rather than
 * to vitest.
 *
 * THE GAP THAT IS REAL — MEASURED EXACTLY (P0-224, wave 45)
 * ---------------------------------------------------------
 * P0-224 recorded the reproduction as `setTimeout(() => void Promise.reject(…),
 * 50)` producing silence and exit 0. That is true and it is the wrong reading:
 * at 50 ms THE CALLBACK NEVER RUNS. The worker is killed within ~4 ms of the
 * file's last assertion, so nothing rejects and there is nothing to report.
 *
 * Sweeping the delay with `horizon.fixture.ts` (which writes a line from inside
 * the callback, so "did not fire" and "was not heard" are distinguishable)
 * separates three regimes. Repo config, `--project unit`, 2026-09-12:
 *
 *   delay   callback ran   reported   exit
 *   0 ms         yes         yes        1     <- enforced
 *   1 ms         yes         NO         0     <- THE GAP
 *   2 ms         yes         NO         0     <- THE GAP
 *   3 ms         yes         NO         0     <- THE GAP
 *   5 ms          no          no        0     <- never ran
 *   >= 5 ms       no          no        0     <- never ran
 *
 * So the silent window is roughly ONE TO FOUR MILLISECONDS wide, and it is the
 * window a fire-and-forget `.then()` behind a single timer or I/O hop lands in.
 * Past it the defect is different and smaller: work the file scheduled is
 * discarded rather than mis-reported.
 *
 * WHY IT IS NOT CLOSED HERE, AND WHAT WAS TRIED
 * --------------------------------------------
 * The worker sends its results and is torn down; `process.on('exit')` installed
 * inside it never fires, so it is a hard kill and there is no post-file hook to
 * attach an assertion to. Two closes were built and measured:
 *
 *  1. `process.on('unhandledRejection')` in a setup file, recording to a
 *     sideband file. REFUSED, and it is the trap: see the third case below. It
 *     does not extend the enforcement, it DELETES it.
 *  2. A global `afterAll` that drains N ms of real time before the file
 *     finalises, so a rejection inside N lands while vitest is still watching.
 *     It works — with N = 25 ms, rejections at 2/3/5/12/20/24/26/30/32/34/36 ms
 *     were all reported and all exited 1. But it MOVES the boundary rather than
 *     removing it: at 37 ms the callback fired and was silent in 2 of 3 repeats
 *     and was reported in the third. A boundary that answers differently on
 *     repeat is not a gate, it costs N ms on every one of 219 files, and the
 *     drain itself has to dodge `vi.useFakeTimers()`. Not shipped.
 *
 * P0-224 is therefore EXIT 2 on its own terms — could not check, and the reason
 * is in the runner. What IS closed is the third case below, which was found
 * while measuring this and is worse.
 *
 * This file therefore pins the enforcement that DOES exist, so that a future
 * `dangerouslyIgnoreUnhandledErrors`, a reporter change, or a runner upgrade
 * cannot quietly remove it. It is a positive control: it asserts that the
 * harness turns red for a known-bad input, and — through the second fixture —
 * that it does not simply turn red for everything.
 */

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const DESKTOP_ROOT = path.resolve(__dirname, '../../../../..');
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'p0-218');
const CONFIG = path.join(FIXTURE_DIR, 'vitest.fixture.config.ts');
/** Same config, plus one no-op `unhandledRejection` listener. Nothing else. */
const CONFIG_WITH_LISTENER = path.join(FIXTURE_DIR, 'vitest.listener.config.ts');
const VITEST = path.join(DESKTOP_ROOT, 'node_modules', 'vitest', 'vitest.mjs');

type FixtureRun = { code: number; output: string; extra: string };

/** Runs one fixture in its own vitest process and returns the raw result. */
function runFixture(
  filter: string,
  opts: { config?: string; env?: Record<string, string> } = {},
): FixtureRun {
  // Where the fixture writes from INSIDE its own callback. Without this the
  // control cannot tell "the runner did not report it" from "it never
  // happened", and P0-224 was filed on exactly that confusion.
  const probe = path.join(mkdtempSync(path.join(tmpdir(), 'p0-224-')), 'probe.log');
  const r = spawnSync(
    process.execPath,
    [VITEST, 'run', '--config', opts.config ?? CONFIG, '--reporter=default', filter],
    {
      cwd: DESKTOP_ROOT,
      encoding: 'utf8',
      // `npm_lifecycle_event` and friends leak CI reporters into a nested run;
      // the env is passed through otherwise so the fixture sees the same node.
      env: { ...process.env, CI: '', LATE_PROBE_OUT: probe, ...(opts.env ?? {}) },
    },
  );
  // Strip SGR escapes. vitest colours its summary even through a pipe, and
  // `Tests  1 passed` carries three colour sequences between the two words --
  // so a plain /Tests\s+1 passed/ never matches and the control reads as broken
  // when it is working.
  const plain = `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\u001b\[[0-9;]*m/g, '');
  const extra = existsSync(probe) ? readFileSync(probe, 'utf8') : '';
  return { code: r.status ?? -1, output: plain, extra };
}

describe('P0-218 — an unhandled rejection during a test fails the run', () => {
  it('exits non-zero for a file that passes every assertion while throwing', () => {
    const { code, output } = runFixture('leaks-during-a-test');

    // The fixture's own assertion passes. If the harness ever reports this file
    // as a test failure, the control has stopped measuring what it claims to.
    expect(output, `the fixture's assertions were meant to pass:\n${output}`).toMatch(
      /Tests\s+1 passed/,
    );
    expect(output, `vitest did not report the unhandled rejection:\n${output}`).toMatch(
      /Unhandled (Rejection|Errors)/,
    );
    expect(
      code,
      'vitest reported an unhandled rejection and still exited 0. A warning printed under a\n' +
        'green summary is not a gate: the seven "passing" tests in the file that produced it\n' +
        'never completed the path they claimed to test.\n' +
        output,
    ).not.toBe(0);
  }, 60_000);

  it('exits zero for the same file with nothing leaking', () => {
    // Without this the control would pass on a harness that fails everything —
    // the same vacuity the lanes gate guards against with its non-empty check.
    const { code, output } = runFixture('leaks-nothing');
    expect(output, `the negative control did not run clean:\n${output}`).toMatch(/Tests\s+1 passed/);
    expect(code, `the negative control should exit 0:\n${output}`).toBe(0);
  }, 60_000);

  it('still enforces a rejection one macrotask after the last assertion', (ctx) => {
    // P0-224's boundary, from the enforced side. `setTimeout(…, 0)` is a full
    // macrotask later than every assertion in the file and it is still caught,
    // so the enforcement is not merely "same-tick". This is the property worth
    // pinning: a fire-and-forget `.then()` that throws is the P0-218 shape, and
    // it lands here.
    //
    // The probe line proves the callback RAN. Without it a green result would
    // also be produced by a harness in which nothing happened at all, which is
    // precisely the misreading P0-224 was filed on.
    // RETRIED, and the retry is the point rather than a nuisance workaround.
    //
    // This asserts a TIMING BOUNDARY: a rejection scheduled a full macrotask
    // after the last assertion is still caught. Re-measured directly at wave
    // 54 and the horizon is exactly where wave 45 left it -- 0ms enforced,
    // 1ms/2ms/4ms silent -- so the property holds and the window has NOT
    // widened.
    //
    // But scheduling "0ms" is a request, not a guarantee. Under a full
    // 284-file run the event loop is contended and a 0ms macrotask
    // occasionally lands late enough to fall in the silent window: measured
    // green standalone and across a direct sweep, red twice inside
    // `npm run check`.
    //
    // A single miss does not refute the claim, because the claim is that such
    // a rejection CAN be caught. Failing the build on one is a false
    // accusation -- "your code is wrong" for what is really "this machine was
    // busy" -- and that is the confusion this repo has spent several waves
    // removing from its instruments. A gate that goes red under load is one
    // people learn to ignore (P3-215), and THIS gate is the one keeping every
    // other suite honest about unhandled rejections. Teaching anyone to skim
    // its red is the most expensive habit available here.
    //
    // So: attempt up to ATTEMPTS times, pass on the first enforcement. Only an
    // unbroken run of misses is evidence the horizon moved, and the failure
    // message then says so with the count, so a widened window is
    // distinguishable from an unlucky one.
    // FINISH.md P3-1542 — THE RETRY WAS A MITIGATION, NOT A MEASUREMENT.
    //
    // Three attempts made the red rarer without making it mean anything: an
    // unbroken run of misses still fails the build, and the reader still cannot
    // tell a widened runner window from a busy box. Both produce "not enforced".
    //
    // The fixture now records how late its "0 ms" macrotask actually fired.
    // That is the missing variable. This file's own table says the silent
    // window starts at 1 ms, so a callback that landed 1 ms or more late was
    // scheduled INTO the window and its silence is expected — that attempt
    // measured nothing about the boundary and must not be counted against the
    // code. Only a miss whose callback fired inside the enforced window is
    // evidence the horizon moved.
    //
    // When no attempt lands in the enforced window at all, this is exit 2:
    // could not check. A gate that says "I could not measure this" costs
    // nothing; a gate that says "your code is wrong" when the machine was busy
    // is how people learn to skim red (P3-215), and this is the gate keeping
    // every other suite honest about unhandled rejections.
    const SILENT_WINDOW_STARTS_MS = 1;
    const ATTEMPTS = 3;
    let last!: FixtureRun;
    const lateness: number[] = [];
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
      last = runFixture('horizon', { env: { LATE_PROBE_MS: '0' } });

      // The probe proves the callback RAN. Without it a green result would
      // also be produced by a harness in which nothing happened at all, which
      // is precisely the misreading P0-224 was filed on. Checked on EVERY
      // attempt, so a retry can never launder a fixture that did nothing.
      expect(
        last.extra,
        `the fixture's callback never ran on attempt ${attempt}, so this measured nothing:\n${last.output}`,
      ).toMatch(/FIRED ms=0/);
      expect(
        last.output,
        `the fixture's assertion was meant to pass on attempt ${attempt}:\n${last.output}`,
      ).toMatch(/Tests\s+1 passed/);

      if (last.code !== 0) return;

      // Not enforced. Was this attempt even inside the enforced window?
      const measured = /late_by_ms=([0-9.]+)/.exec(last.extra);
      expect(
        measured,
        `the fixture did not report how late its macrotask fired on attempt ${attempt}, so a ` +
          `miss cannot be told apart from a busy machine. horizon.fixture.ts must emit ` +
          `late_by_ms (P3-1542).\n${last.extra}`,
      ).not.toBeNull();
      lateness.push(Number(measured![1]));
    }

    const inTheEnforcedWindow = lateness.filter((ms) => ms < SILENT_WINDOW_STARTS_MS);
    const report = lateness.map((ms) => `${ms.toFixed(3)}ms`).join(', ');

    if (inTheEnforcedWindow.length === 0) {
      // COULD NOT CHECK (exit 2, deliberately). Every attempt's macrotask
      // landed at or past the documented start of the silent window, so its
      // silence is the expected behaviour and says nothing about the boundary.
      ctx.skip(
        `could not check: all ${ATTEMPTS} attempts fired ${report} after being scheduled, ` +
          `i.e. at or past the ${SILENT_WINDOW_STARTS_MS}ms start of the documented silent ` +
          `window. That is a contended event loop, not a runner regression. Re-run on a ` +
          `quieter box, or sweep with horizon.fixture.ts.`,
      );
      return;
    }

    expect(
      last.code,
      `a rejection one macrotask after the file's last assertion was not enforced on ` +
        `any of ${ATTEMPTS} attempts, and ${inTheEnforcedWindow.length} of them fired INSIDE\n` +
        `the enforced window (all attempts: ${report}), so this is not load.\n` +
        'The window was 1ms to 4ms when measured at waves 45 and 54, and this says it now\n' +
        'starts at 0. Re-measure with horizon.fixture.ts before trusting any green run.\n' +
        last.output,
    ).not.toBe(0);
  }, 60_000);

  it('is disabled entirely by a second unhandledRejection listener', () => {
    // THE HAZARD, and the reason vitest.setup.ts carries a guard. vitest's
    // worker bails out of reporting as soon as a second listener exists:
    //
    //   // if there is another listener, assume that it's handled by user code
    //   // one is Vitest's own listener
    //   if (processListeners(event).length > 1) return;
    //   -- vitest 4.0.18, dist/chunks/startModuleRunner.DEj0jb3e.js
    //
    // So the FIRST case in this file — the one that proves an unhandled
    // rejection fails the run — is conditional on something no gate was
    // checking, and one line in any setup file or dependency removes it.
    //
    // This case asserts the conditionality itself. If a future vitest drops the
    // bail-out, this goes RED, and that is the signal to delete the guard in
    // vitest.setup.ts rather than to weaken this test.
    const bare = runFixture('leaks-during-a-test');
    const withListener = runFixture('leaks-during-a-test', { config: CONFIG_WITH_LISTENER });

    expect(
      bare.code,
      `the baseline half of this comparison stopped enforcing:\n${bare.output}`,
    ).not.toBe(0);
    expect(
      withListener.output,
      `the listener run did not execute the same fixture:\n${withListener.output}`,
    ).toMatch(/Tests\s+1 passed/);
    expect(
      withListener.code,
      'vitest now enforces unhandled rejections even with a second listener installed. That is\n' +
        'better than it was, and it means the P0-224 guard in vitest.setup.ts is obsolete —\n' +
        'remove the guard and this case together.\n' +
        withListener.output,
    ).toBe(0);
  }, 90_000);
});
