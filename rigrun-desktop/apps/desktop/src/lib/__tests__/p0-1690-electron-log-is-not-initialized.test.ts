// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1690 -- A CAPABILITY FOUR SOURCE SITES RELIED ON AND NOBODY
 * SWITCHED ON.
 *
 * Four comments in this tree asserted that electron-log captures the renderer
 * console, and two of them called the resulting `console.error` the DURABLE
 * record. Measured against the installed library: `log.initialize()` is called
 * nowhere in `electron/`, and electron-log 5.4.3 installs the renderer bridge
 * only from `initialize()`, whose `spyRendererConsole` option -- the one that
 * actually captures `console.*` -- defaults to false. A renderer
 * `console.error` reaches DevTools and nothing else.
 *
 * OWNER DECISION, 2026-09-21: STOP CLAIMING IT. Do not initialize it. The
 * comments are corrected to say what is true and `apiErrorFrom`'s raw-body log
 * is removed, because the whole justification for that line was a capability
 * that does not exist. Initialising it instead would have CREATED the
 * AUTH-M02 / NET-F06 CUI-to-disk path the audit raised, on an IL5-targeted
 * product.
 *
 * THIS TEST IS THE THING THAT KEEPS THE DECISION, and it is deliberately
 * two-sided, because the failure mode is symmetric:
 *
 *   1. If someone RE-ASSERTS the capability in a comment while it is still
 *      off, the tree goes back to describing a diagnostic it does not have.
 *   2. If someone ENABLES it without revisiting the four sites, the product
 *      starts writing renderer console output -- including anything a future
 *      author passes to `console.error` -- to `main.log`, which is the exact
 *      exposure the decision refused. That is a posture change, not a patch,
 *      so it fails here and goes back to the owner.
 *
 * WHAT IT CANNOT SEE, stated so its green is not read as more than it is:
 * it is a SOURCE read. It proves the absence of a call site and the absence of
 * a phrase; it does not run Electron, and it cannot tell whether some
 * dependency initializes electron-log on this app's behalf. Nothing in
 * `package.json` does today, and if one ever did, this test would stay green
 * while the claim became true again -- the runtime half of that question is
 * open and named here rather than left to be inferred from a pass.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// apps/desktop/src/lib/__tests__ -> rigrun-desktop
const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
);

const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron', '.next', 'out', 'coverage']);

function walk(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx?|mjs|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

function rel(p: string): string {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

/** Every source file in the three trees that can talk about electron-log. */
function sourceFiles(): string[] {
  return [
    ...walk(path.join(ROOT, 'electron')),
    ...walk(path.join(ROOT, 'apps', 'desktop', 'src')),
    ...walk(path.join(ROOT, 'src')),
  ];
}

const SELF = 'p0-1690-electron-log-is-not-initialized.test.ts';

describe('P0-1690: electron-log is not initialized, and nothing claims it is', () => {
  it('COULD CHECK: the trees it scans are real and non-empty', () => {
    const files = sourceFiles();
    // Exit-2 shape. A scan that found nothing is a broken instrument, never a
    // clean result -- the whole class of defect this repository keeps filing.
    expect(
      files.length,
      'the electron/ + apps/desktop/src + src walk returned no files, so every ' +
        'assertion below measured nothing',
    ).toBeGreaterThan(100);
  });

  it('electron-log 5.x still gates the renderer bridge behind initialize()', () => {
    // The whole decision rests on a property of the INSTALLED library, so it is
    // read from the installed library rather than remembered.
    const initializePath = path.join(
      ROOT,
      'node_modules',
      'electron-log',
      'src',
      'main',
      'initialize.js',
    );
    if (!fs.existsSync(initializePath)) {
      throw new Error(
        'COULD NOT CHECK: node_modules/electron-log/src/main/initialize.js is absent. ' +
          'Either the dependency is not installed or its layout changed; this ' +
          'assertion measured nothing.',
      );
    }
    const text = fs.readFileSync(initializePath, 'utf8');
    expect(
      text,
      'electron-log no longer defaults spyRendererConsole to false. The P0-1690 ' +
        'decision was made against that default -- re-read the row before ' +
        'editing this expectation.',
    ).toContain('spyRendererConsole = false');
  });

  it('no source file calls log.initialize()', () => {
    // Line-by-line, skipping comment lines. The first version of this scanned
    // whole files and went red on its own fix: the four corrections this row
    // wrote all say the words `log.initialize()` in order to record that it is
    // NOT called. WAVES.md, wave 59 -- a gate that fires on the fix is the
    // defect; fix the discriminator, do not reword the fix.
    //
    // WHAT THE DISCRIMINATOR CANNOT SEE: a call written after a `//` on the
    // same line as code (`foo(); // log.initialize()` is skipped, and so would
    // `x = 1; log.initialize();` be if it followed a `//`). That shape does not
    // occur in this tree and would not survive lint; it is named here because a
    // skip nobody states is how a gate comes to report a clean it never
    // measured.
    const CALL = /\b(?:log|electronLog)\.initialize\s*\(/;
    const offenders: string[] = [];
    for (const f of sourceFiles()) {
      if (path.basename(f) === SELF) continue;
      const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        const t = line.trim();
        if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
        if (CALL.test(line)) offenders.push(`${rel(f)}:${i + 1}`);
      });
    }

    expect(
      offenders,
      'electron-log is being initialized. That turns the renderer console into a ' +
        'file on disk, which is the AUTH-M02 / NET-F06 CUI-to-disk exposure the ' +
        'P0-1690 decision refused to create. It is a data-handling posture change ' +
        'and belongs to the owner, not to a patch. If it is now wanted, revisit ' +
        'the four sites this row corrected and this test with it.',
    ).toEqual([]);
  });

  it('no comment claims electron-log captures the renderer console', () => {
    // The four corrected sites all quote the old claim in order to say it was
    // wrong, so the pattern has to match the ASSERTION and not the retraction.
    // Matching "electron-log captures" alone would fire on every correction and
    // make the gate red on its own fix -- WAVES.md, wave 59: a gate that fires
    // on the fix is the defect, fix the discriminator.
    const CLAIM = /electron-log\s+(?:writes|captures)[^.\n]*/gi;
    const RETRACTED =
      /\b(?:used to|never true|does not|do not|is not|was wrong|P0-1690)\b/i;

    const offenders: string[] = [];
    for (const f of sourceFiles()) {
      if (path.basename(f) === SELF) continue;
      const text = fs.readFileSync(f, 'utf8');
      const lines = text.split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!CLAIM.test(line)) return;
        CLAIM.lastIndex = 0;
        // A retraction may sit on the line itself or in the sentence around it;
        // three lines each way is the width of the corrections this row wrote.
        const window = lines.slice(Math.max(0, i - 3), i + 4).join('\n');
        if (RETRACTED.test(window)) return;
        offenders.push(`${rel(f)}:${i + 1}: ${line.trim()}`);
      });
    }

    expect(
      offenders,
      'a source comment asserts electron-log captures or writes the renderer ' +
        'console, and log.initialize() is still called nowhere. That is P0-1690 ' +
        'returning: code written to rely on a diagnostic that does not exist. ' +
        'Either say what is true, or take the owner decision to enable it.',
    ).toEqual([]);
  });

  it('apiErrorFrom does not log the raw failure body', () => {
    const api = fs.readFileSync(path.join(ROOT, 'apps/desktop/src/lib/api.ts'), 'utf8');
    const fn = /function apiErrorFrom\([\s\S]*?\n}/.exec(api);
    if (!fn) {
      throw new Error(
        'COULD NOT CHECK: apiErrorFrom was not found in apps/desktop/src/lib/api.ts, ' +
          'so this assertion measured nothing.',
      );
    }
    expect(
      fn[0].includes('failure.raw'),
      'apiErrorFrom logs failure.raw again. That is the FULL RAW SERVER BODY on ' +
        'every non-401 -- a chat response, a file name, or CUI -- and P0-1690 ' +
        'removed it because its stated justification (electron-log writes it to ' +
        'disk) was never true, so it paid the exposure and bought nothing.',
    ).toBe(false);
  });
});
