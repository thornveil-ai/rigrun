// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-291 -- "extract at the second copy, not the third".
//
// `toggle-menu.tsx` and `conversation-context-menu.tsx` each carried the same
// roving tabindex, the same restore-to-invoker and the same rescue-on-rerender.
// The row's point was never the duplication: it is that a fix applied to one
// instance and BELIEVED of both is exactly how [[P3-435]] happened. The row's
// own prediction had already arrived by the time it was closed -- the two
// selectors had diverged (`[data-menu-item="<scope>"]` against
// `[role="menuitem"]`) and nothing in the tree could see it.
//
// TWO INSTRUMENTS, BOTH ASKED FOR BY THE ROW.
//
//   1. The mechanism has ONE implementation, and a third copy fails here.
//   2. The hand-maintained `const *_COUNT` beside a `querySelectorAll` census,
//      which is what would have caught [[P0-283]] in wave 30: the toggle menu
//      held `const ITEM_COUNT = 7` against a menu that rendered eight rows,
//      and before that a 9 corrected to a 7. Any number a human maintains
//      beside a list read from the DOM is wrong the moment a row becomes
//      conditional, and nothing checked it.
//
// WHAT THIS CANNOT SEE, said rather than left to be found: it reads SOURCE, so
// it proves names and shapes, never behaviour. A component could call the hook
// and ignore everything it returns. The behavioural half is
// `p0-283-the-toggle-menu-is-operable-by-keyboard.test.tsx` and
// `p0-270-window-keys-have-an-owner.test.tsx`, which drive real keys against
// real focus; this file is about there being one of the thing they drive.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// apps/desktop/src/hooks/__tests__ -> rigrun-desktop
const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
);
const APP_SRC = path.join(ROOT, 'apps', 'desktop', 'src');
const HOOK = 'apps/desktop/src/hooks/useRovingMenuFocus.ts';

const slash = (p: string) => p.split(path.sep).join('/');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Source with `//` and `/* *\/` comments removed, so prose never matches. */
function codeOf(file: string): string {
  return fs
    .readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
}

const SOURCES = walk(APP_SRC).filter((f) => slash(path.relative(ROOT, f)) !== HOOK);

describe('P0-291: roving menu focus has one implementation', () => {
  it('both menus reach it through the hook', () => {
    for (const rel of [
      'features/chat/components/toggle-menu.tsx',
      'features/sidebar/conversation-context-menu.tsx',
    ]) {
      const src = codeOf(path.join(APP_SRC, rel));
      expect(src, `${rel} no longer uses the shared hook`).toContain('useRovingMenuFocus');
    }
  });

  it('nothing else re-implements the roving tabindex', () => {
    // THE SHAPE, not the name. A third copy will not be called
    // `applyRovingTabIndex` -- the one that already existed was called that in
    // one file and something else in the other. What it cannot avoid is
    // assigning `tabIndex` inside a loop over elements it just queried.
    const offenders: string[] = [];
    for (const file of SOURCES) {
      const src = codeOf(file);
      if (!/querySelectorAll/.test(src)) continue;
      if (!/\.tabIndex\s*=/.test(src)) continue;
      offenders.push(slash(path.relative(ROOT, file)));
    }
    expect(
      offenders,
      `These files query a list of elements and set tabIndex on them -- the ` +
        `roving-tabindex mechanism, written a second time:\n` +
        offenders.map((o) => `  ${o}`).join('\n') +
        `\n\nUse apps/desktop/src/hooks/useRovingMenuFocus.ts. If this is ` +
        `genuinely a different mechanism, say so HERE with the reason rather ` +
        `than deleting the check.`,
    ).toEqual([]);
  });

  // THE DISCRIMINATOR WAS WRONG ON ITS FIRST RUN, AND THAT IS RECORDED HERE
  // RATHER THAN ABSORBED.
  //
  // The first cut precondition was `querySelectorAll | children.length |
  // .map(` -- anything that renders a list -- and its ONE finding was a false
  // positive: `template-editor.tsx`'s `TAG_MAX_COUNT = 16`, which is a POLICY
  // CAP applied with `.slice(0, TAG_MAX_COUNT)`. A limit the product enforces
  // is not a claim about how many things are on screen, and it cannot drift
  // out of agreement with the DOM because it is what TRUNCATES the DOM.
  //
  // WAVES.md: a newly un-blinded gate's first output is a claim about the
  // gate. The remedy is to sharpen the discriminator, not to exempt the
  // sentence -- an exemption list is where a misclassification goes to be
  // forgotten. So the precondition is now `querySelectorAll` ALONE, which is
  // exactly P0-283's situation: a hand-typed number standing in for a list
  // the component reads back out of the DOM.
  //
  // WHAT THAT COSTS, stated: a component that renders from an array and
  // asserts a count about it is no longer seen. That shape is visible to the
  // compiler in a way the DOM one is not -- the array is right there -- and
  // the exchange is a rule nobody has to argue with for a rule that catches
  // one more case and a false positive with it.
  it('no component keeps a hand-maintained count beside a DOM query', () => {
    const COUNT_CONST = /\bconst\s+([A-Z][A-Z0-9_]*_COUNT)\s*=\s*\d+/g;
    const offenders: string[] = [];
    for (const file of SOURCES) {
      const src = codeOf(file);
      if (!/querySelectorAll/.test(src)) continue;
      for (const m of src.matchAll(COUNT_CONST)) {
        offenders.push(`${slash(path.relative(ROOT, file))}: ${m[1]}`);
      }
    }
    expect(
      offenders,
      `A hand-maintained item count sits in a component that reads its list ` +
        `back from the DOM:\n` +
        offenders.map((o) => `  ${o}`).join('\n') +
        `\n\nRead the length from the query. P0-283 was a literal 7 against ` +
        `eight rendered rows -- and a 9 before that -- and nothing could see it.`,
    ).toEqual([]);
  });

  it('CATCHES the P0-283 shape -- the detector is not vacuous', () => {
    // FALSIFICATION. Every assertion above is `toEqual([])`, which a broken
    // detector satisfies perfectly. This reproduces the rule against the
    // exact text P0-283 shipped and against the false positive that made the
    // first version wrong, so a later edit that guts the regex fails HERE
    // instead of going quietly green over the whole tree.
    const COUNT_CONST = /\bconst\s+([A-Z][A-Z0-9_]*_COUNT)\s*=\s*\d+/g;
    const hits = (text: string) =>
      /querySelectorAll/.test(text) && [...text.matchAll(COUNT_CONST)].length > 0;

    // P0-283, as it was written.
    expect(
      hits("const ITEM_COUNT = 7;\nconst rows = root.querySelectorAll('[role=menuitem]');"),
    ).toBe(true);
    // The policy cap, which must NOT be a finding.
    expect(hits('const TAG_MAX_COUNT = 16;\nconst tags = list.slice(0, TAG_MAX_COUNT);')).toBe(
      false,
    );
    // A DOM read with no hand-typed count is the healthy state.
    expect(hits("const rows = root.querySelectorAll('[role=menuitem]');")).toBe(false);
  });
});

describe('P0-291: the hook keeps the properties the two copies had', () => {
  // These are the three behaviours the copies shared, asserted as SHAPES in
  // the one file that now owns them. If a later edit deletes one, the two
  // menus lose it together and silently -- which is the failure mode that made
  // consolidating worth doing and also the one it creates.
  const src = codeOf(path.join(ROOT, HOOK));

  it('restores focus to the invoker only when focus is unowned', () => {
    expect(src).toContain('invokerRef');
    expect(src).toContain('focusIsUnowned(document.activeElement)');
  });

  it('excludes disabled rows', () => {
    // A policy-blocked row is inert; focusing it is a dead end (P0-283).
    expect(src).toMatch(/HTMLButtonElement\).disabled/);
  });

  it('wraps in both directions rather than clamping', () => {
    expect(src).toContain('((index % items.length) + items.length) % items.length');
  });
});
