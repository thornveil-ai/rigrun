// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// e2e-run.mjs -- the Playwright runner, with a third exit code.
//
// FINISH.md P0-410 / P3-691. 52A drove the packaged build with three drivers
// that queried `data-testid="content-panel"`, received `null`, and CARRIED ON.
// Wave 53 answered half of it: the hook now exists, and
// `apps/desktop/e2e/helpers/required.ts` throws a typed `MissingHookError`
// rather than returning a confident nothing. That helper had ZERO callers and
// no runner knew what its error meant, so a missing hook still exited 1 --
// better than silent, and still wrong: exit 1 is a statement about the PRODUCT,
// and a driver that lost its subject is a statement about the INSTRUMENT.
//
// WAVES.md, three exit codes: 0 pass, 1 fail, **2 could not check**. And:
// *"if a gate's input does not resolve to something real, exit 2."*
//
// WHY A WRAPPER AND NOT A REPORTER
// --------------------------------
// Playwright derives the process exit code from pass/fail alone. `onEnd` may
// return a status, but every status it accepts maps to 0 or 1 -- there is no
// value that means "could not check". A reporter also cannot cover the case
// that produced this row at all: 52A's drivers were ad-hoc scripts that
// imported the helper and never loaded a Playwright config. So the FAULT is
// recorded by the helper, at the point it happens, into a ledger file, and
// this runner reads the ledger. An ad-hoc driver that sets the same env var
// gets the same treatment.
//
// WHY "COULD NOT CHECK" OUTRANKS "FAILED"
// ---------------------------------------
// A run with a missing hook is not a verdict about the product, so it must not
// be reported as one -- in EITHER direction. Exit 1 on an instrument fault is a
// false accusation; exit 0 is the vacuous pass this ledger has found twelve
// times. The genuine failures are not erased: the count is printed, and
// Playwright's own report is untouched.
// ---------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// One declaration of the path, shared with the helper through the environment
// so the two cannot drift apart silently.
const LEDGER =
  process.env.RIGRUN_COULD_NOT_CHECK_FILE ??
  resolve(ROOT, 'test-results', 'could-not-check.jsonl');

const EXIT_PASS = 0;
const EXIT_FAIL = 1;
const EXIT_COULD_NOT_CHECK = 2;

// A stale ledger from an earlier run would report a fault that did not happen
// in this one -- the mirror image of the defect, and just as dishonest.
mkdirSync(dirname(LEDGER), { recursive: true });
rmSync(LEDGER, { force: true });

const cli = resolve(ROOT, 'node_modules', '@playwright', 'test', 'cli.js');
if (!existsSync(cli)) {
  // The runner's own input did not resolve to something real.
  console.error(
    `COULD NOT CHECK: Playwright's CLI is not installed at ${cli}. ` +
      'No tests were run, so this is not a pass and not a product failure. ' +
      'Run `npm install` in rigrun-desktop.',
  );
  process.exit(EXIT_COULD_NOT_CHECK);
}

const args = process.argv.slice(2);
const child = spawn(process.execPath, [cli, 'test', ...args], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, RIGRUN_COULD_NOT_CHECK_FILE: LEDGER },
});

child.on('error', (err) => {
  console.error(`COULD NOT CHECK: could not start Playwright -- ${err.message}`);
  process.exit(EXIT_COULD_NOT_CHECK);
});

child.on('exit', (code, signal) => {
  const playwrightCode = signal ? EXIT_FAIL : (code ?? EXIT_FAIL);

  let entries = [];
  if (existsSync(LEDGER)) {
    entries = readFileSync(LEDGER, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          // An unparseable ledger line is itself a could-not-check: something
          // wrote here and we cannot read what. Keep it, do not drop it.
          return { kind: 'UnreadableLedgerLine', selector: '(unparseable)', context: line };
        }
      });
  }

  if (entries.length === 0) {
    process.exit(playwrightCode);
  }

  const bySelector = new Map();
  for (const e of entries) {
    const key = String(e.selector ?? '(unknown selector)');
    bySelector.set(key, (bySelector.get(key) ?? 0) + 1);
  }

  console.error('');
  console.error('='.repeat(72));
  console.error(`COULD NOT CHECK -- ${entries.length} required hook(s) did not resolve.`);
  console.error('='.repeat(72));
  for (const [selector, count] of bySelector) {
    console.error(`  ${count} x  ${selector}`);
  }
  const first = entries[0];
  if (first?.context) console.error(`\n  ${String(first.context).trim()}`);
  console.error('');
  console.error(
    'This run is NOT a verdict about the product. A driver asked the page a\n' +
      'question the page has no way to answer, so what it reported about the\n' +
      'feature under test is unknown -- not a pass, and not a failure.',
  );
  if (playwrightCode !== EXIT_PASS) {
    console.error(
      `\nPlaywright also exited ${playwrightCode}: there ARE failing tests in this\n` +
        'run and they are not erased by this exit code. Read the report.',
    );
  }
  console.error(`\nLedger: ${LEDGER}`);
  console.error('FINISH.md P0-410. Fix the hook or fix the selector, then re-run.');
  process.exit(EXIT_COULD_NOT_CHECK);
});
