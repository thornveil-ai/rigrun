// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// The contrast test next door cannot see a colour that is not a token.
//
// FINISH.md P3-15. `code-mode-panel.tsx` set `color: '#fff'` on
// `backgroundColor: 'var(--c-danger)'`. In dark theme that is white on #F87171
// — 2.77:1, well under AA — and NOTHING in this repo could catch it:
//
//   - design-token-contrast.test.ts enumerates token PAIRS. `#fff` is not a
//     token, so the pair it forms with `--c-danger` is not in the cross
//     product and never was.
//   - the qa-capture crawl measures rendered pixels, but only on the sixteen
//     screens it visits, and code mode's Executing/Paused states are not among
//     them — those buttons exist for about as long as a build runs.
//
// So the defect was invisible to a token test by construction and invisible to
// a screenshot test by coverage. The durable answer is neither: it is a rule
// about the SOURCE. A literal colour in the same style object as a token is a
// value the design system does not know about, sitting on one it does — and
// that combination can never be verified anywhere.
//
// THE RULE, stated exactly
// ------------------------
// Inside a single inline `style={{ … }}` object, a `color` and a
// `backgroundColor` that appear together must BOTH be tokens. Three shapes
// fail:
//
//   literal on token   `color: '#fff'` over `backgroundColor: 'var(--c-danger)'`
//                      — the P3-15 shape. Half-verifiable is not verifiable.
//   token on literal   the same thing upside down.
//   literal on literal `#5EC269` over `#1D3A2A` — theme-blind: one pair of
//                      values for both themes, so one of the two is a guess.
//
// WHAT THIS DELIBERATELY DOES NOT CATCH, so nobody reads a pass as a proof:
//
//   - text whose background comes from an ANCESTOR element. Resolving that
//     needs a rendered tree, which is what the crawl is for.
//   - `rgba()` / `color-mix()` / `hsl()` literals. Alpha over an unknown
//     backdrop has no single ratio to check, and inventing one would be worse
//     than saying nothing. (`settings-models-tab.tsx` had one and it was
//     converted to `--c-danger-bg` while P3-15 was being fixed; new ones are
//     not blocked here.)
//   - Tailwind utility classes. They resolve to the same tokens via
//     globals.css.
//
// It catches the one shape that is both mechanical to detect and impossible to
// verify any other way, which is the shape that actually shipped.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..', '..', '..');

/** Trees whose .tsx is shipped UI. */
const SUBJECT_DIRS = ['apps/desktop/src', 'src', 'packages', 'shared'];

/**
 * Pairs kept as literals, each with the reason.
 *
 * Empty, and the test fails if an entry stops matching — an excuse that is no
 * longer true is a lie in the codebase, the same discipline
 * design-token-contrast.test.ts applies to KNOWN_GAPS.
 */
const ALLOWED: Record<string, string> = {};

const LITERAL = /^#(?:[0-9a-fA-F]{3,8})$/;
const TOKEN = /var\(\s*--c-/;

function walk(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name).split(path.sep).join('/');
    if (e.isDirectory()) {
      if (/node_modules|__tests__|\.next|\/generated(\/|$)/.test(p)) continue;
      walk(p, out);
    } else if (/\.tsx$/.test(e.name) && !/\.(test|spec)\.tsx$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

/**
 * Every `style={{ … }}` object in a file, with its start line.
 *
 * Brace-balanced rather than line-based: the object that carried the P3-15
 * defect was on one line, but most in this repo are not, and a line-based
 * scanner would have reported a clean sweep over the multi-line ones.
 */
function styleObjects(text: string): Array<{ line: number; body: string }> {
  const out: Array<{ line: number; body: string }> = [];
  const re = /style=\{\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let i = m.index + m[0].length;
    let depth = 2;
    while (i < text.length && depth > 0) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') depth -= 1;
      i += 1;
    }
    out.push({
      line: text.slice(0, m.index).split('\n').length,
      body: text.slice(m.index + m[0].length, i - 2),
    });
  }
  return out;
}

function values(body: string, prop: 'color' | 'backgroundColor'): string[] {
  // `color:` must not also match `backgroundColor:` / `borderColor:`.
  const re =
    prop === 'color'
      ? /(?:^|[^A-Za-z])color:\s*(?:'([^']*)'|"([^"]*)")/g
      : /backgroundColor:\s*(?:'([^']*)'|"([^"]*)")/g;
  return [...body.matchAll(re)].map((m) => m[1] ?? m[2]);
}

describe('no literal colour sits on a token background (P3-15)', () => {
  const files = SUBJECT_DIRS.flatMap((d) => walk(path.join(ROOT, d))).map((f) =>
    f.slice(ROOT.replace(/\\/g, '/').length + 1),
  );

  it('finds the component tree it is supposed to be scanning', () => {
    // A scanner pointed at nothing reports a clean sweep, which is the exact
    // failure mode this whole file exists to prevent one level up.
    expect(files.length, 'no .tsx files found — the scan roots are wrong').toBeGreaterThan(100);
  });

  it('pairs a colour with a background only when both are tokens', () => {
    const failures: string[] = [];
    const seen = new Set<string>();

    for (const rel of files) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const block of styleObjects(text)) {
        const bgs = values(block.body, 'backgroundColor');
        const fgs = values(block.body, 'color');
        if (bgs.length === 0 || fgs.length === 0) continue;
        for (const bg of bgs) {
          for (const fg of fgs) {
            const bgLit = LITERAL.test(bg);
            const fgLit = LITERAL.test(fg);
            const bgTok = TOKEN.test(bg);
            const fgTok = TOKEN.test(fg);
            if (!((fgLit && bgTok) || (fgTok && bgLit) || (fgLit && bgLit))) continue;
            const key = `${rel}:${block.line}|${fg}|${bg}`;
            seen.add(key);
            if (ALLOWED[key]) continue;
            const shape =
              fgLit && bgLit ? 'literal on literal (theme-blind)' : 'literal beside a token';
            failures.push(`${rel}:${block.line} — color ${fg} / backgroundColor ${bg}: ${shape}`);
          }
        }
      }
    }

    expect(
      failures,
      'colours the token contrast test structurally cannot check:\n' +
        `${failures.join('\n')}\n` +
        'Use a --c-* token on both sides. --c-bg-primary is the established label ' +
        'colour on an accent, danger, warning or success fill and clears AA on all ' +
        'four in both themes.',
    ).toEqual([]);

    const stale = Object.keys(ALLOWED).filter((k) => !seen.has(k));
    expect(stale, `ALLOWED entries that no longer match anything — delete them:\n${stale.join('\n')}`).toEqual(
      [],
    );
  });
});
