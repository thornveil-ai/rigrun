// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// A native modal is the wrong instrument in this product, and one of them cost
// an entire audit row.
//
// Four destructive actions called `window.confirm`: delete a project, archive a
// project, delete a project document, delete a model. Three problems, all of
// which the parity sweep hit:
//
//  1. It is not the product. OS chrome, no theme, cannot say anything RigRun
//     knows about what is being deleted, cannot offer an Undo.
//  2. It blocks the renderer. PARITY row 5.6 was marked BLOCKED for the whole
//     audit because `window.confirm` at project-dashboard.tsx:122 freezes
//     browser automation -- so the one destructive path in Projects had never
//     been driven by any harness. The scariest button in the feature was the
//     one nothing could test.
//  3. The product already had a better answer: the conversation row menu arms
//     on the first press and acts on the second.
//
// This gate is a SOURCE scan rather than a render test on purpose. The defect
// is "somebody reached for window.confirm", which is true whether or not any
// particular test happens to render that component -- and the four call sites
// sat in four different features, so no single render would have caught them.

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return d.name === '__tests__' ? [] : sourceFiles(p);
    return /\.(ts|tsx)$/.test(d.name) ? [p] : [];
  });
}

describe('no native modal blocks the renderer', () => {
  const files = sourceFiles(ROOT);

  // Positive control: a scan that reads nothing passes every assertion below.
  it('reads the renderer at all', () => {
    expect(files.length, `no source files found under ${ROOT}`).toBeGreaterThan(50);
  });

  // CODE ONLY. The first version of this scan failed on two COMMENTS in
  // sidebar.tsx that read "replaces window.prompt" and "instead of
  // window.prompt()" -- prose describing the fix, reported as the defect.
  // Same trap as asserting against your own explanation; ports.test.ts
  // strips comment lines for the same reason.
  const codeOf = (file: string): string =>
    fs
      .readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*)/.test(l))
      .join('\n');

  it.each([
    ['window.confirm', /window\.confirm\s*\(/],
    ['window.alert', /window\.alert\s*\(/],
    ['window.prompt', /window\.prompt\s*\(/],
  ])('nothing calls %s', (name, re) => {
    const offenders = files
      .filter((f) => re.test(codeOf(f)))
      .map((f) => path.relative(ROOT, f));
    expect(
      offenders,
      `${name} blocks the renderer until the OS dialog is dismissed, renders outside ` +
        'the product, and cannot offer an Undo. Use useArmedAction / useArmedTarget ' +
        '(lib/use-armed-action.ts), which is the two-press pattern the conversation ' +
        'row menu already uses.\n  ' + offenders.join('\n  '),
    ).toEqual([]);
  });
});
