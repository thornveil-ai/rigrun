// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-308 — the single definition of which colour token is text and
 * which is a surface, plus the WCAG arithmetic, shared by the two things that
 * check contrast.
 *
 * WHY THIS FILE EXISTS. There were two contrast checks and they were not the
 * same check.
 *
 *   src/app/__tests__/design-token-contrast.test.ts  — reads the SHIPPED
 *     palette (src/app/globals.css), enumerates a curated text set against a
 *     curated surface set and asserts the whole cross-product. Runs in CI
 *     inside `npm run test`.
 *
 *   scripts/validate-contrast.js — read design-system/tokens.json and checked
 *     NINE hand-typed pairs per theme out of 26 tokens. `error`, `warning`,
 *     `success`, `accent` and `selection` were never checked at all. Line 82
 *     silently `continue`d past any hex8 token while line 95 still printed
 *     "${pairs.length} pairs checked" — a number for work it had skipped.
 *
 * Two further facts made the second one worse than merely weaker:
 *
 *   - Its only caller was rigrun-desktop/.github/workflows/design-system.yml,
 *     which .gitignore:339 excludes. Only the ROOT .github/ is live in this
 *     monorepo, so that workflow has never run. The script had zero live
 *     callers while reading as a CI gate.
 *
 *   - Its input is an ORPHAN. Nothing imports design-system/output/*, and
 *     rigrun_mobile/lib/core/config/generated_tokens.dart — the other thing
 *     generated from tokens.json — does not exist. The shipped palette is the
 *     hand-maintained `--c-*` block in src/app/globals.css, whose colours are
 *     a different palette entirely (steel-teal #4DACB0, not terracotta
 *     #D97756). A full cross-product over tokens.json reports 61 pairs below
 *     AA, none of which any user has ever seen.
 *
 * So the fix is not "fix one of the two copies". It is to have ONE definition
 * of the pairs, read the palette that actually ships, and let the script and
 * the test be two faces of it.
 *
 * ===========================================================================
 * WHAT THIS DOES NOT CHECK
 * ===========================================================================
 *
 *  1. NOT design-system/tokens.json, and no longer pretending to. That file
 *     and everything generated from it is unreferenced; see above. If it is
 *     ever wired back up, it needs its own gate and a fresh census.
 *
 *  2. NOT every colour on screen. TEXT_TOKENS and SURFACE_TOKENS are a
 *     CENSUS — the tokens seen applied to `color:` and to `background:` in a
 *     DOM crawl of the running app — not a derivation. A token not on either
 *     list is not checked. `--c-toggle-track` is the current example: it is a
 *     fill nothing puts text on, and a name-based derivation would have
 *     invented a failure for it.
 *
 *  3. NOT literal colours. A component that writes `color: '#fff'` instead of
 *     a token is invisible here; literal-colour-pairs.test.ts is the check
 *     that makes that claim.
 *
 *  4. NOT rendered contrast. Opacity, gradients, backdrop blur, text over
 *     images and the disabled-state alpha all change the real ratio. Only
 *     six-digit hex token values are read, so any hex8 token is not "skipped
 *     silently" — it is not in these lists at all.
 *
 *  5. NOT the third theme. `:root` is light and `[data-theme="dark"]` is
 *     dark; a high-contrast or forced-colors mode would need its own block.
 */

/** Tokens applied to `color:` somewhere in the app. */
export const TEXT_TOKENS = [
  '--c-text-primary',
  '--c-text-secondary',
  '--c-text-tertiary',
  '--c-error',
  '--c-danger',
  '--c-danger-hover',
  '--c-warning',
  '--c-success',
  '--c-classification-cui-text',
  '--c-accent',
];

/**
 * Tokens applied to `background`/`backgroundColor` under text somewhere in the
 * app. `--c-border` is in the list because it is one: `stop-response-banner.tsx`
 * and `inline-message-editor.tsx` both fill with it and put text on top.
 */
export const SURFACE_TOKENS = [
  '--c-bg-primary',
  '--c-bg-surface',
  '--c-bg-secondary',
  '--c-bg-tertiary',
  '--c-bg-elevated',
  '--c-bg-hover',
  '--c-border',
  '--c-danger-bg',
  '--c-success-bg',
  '--c-classification-unclass-bg',
  '--c-classification-cui-bg',
  '--c-classification-classified-bg',
];

/** The two themes globals.css defines, in the order both checks report them. */
export const THEMES = ['light', 'dark'];

/**
 * Pairs still below AA, each with the reason it was not fixed.
 *
 * A gap here is not a licence — it is a debt with a number on it. Both callers
 * also fail if a listed pair starts PASSING, so a fix cannot land while the
 * excuse for it stays in the file.
 *
 * Empty, and it should stay that way. The one entry it held was `--c-accent`
 * in light theme, which failed every surface it touched (2.14:1 to 2.47:1) and
 * was the sole cause of all 27 findings the repaired crawl reported. It was
 * fixed by darkening the light-theme fill to #2E676A rather than by being
 * excused. See the note in globals.css.
 */
/** @type {Record<string, string>} */
export const KNOWN_GAPS = {};

/** WCAG AA for normal text. Large text is 3:1 and is not claimed here. */
export const AA_NORMAL = 4.5;

/**
 * Relative luminance per WCAG 2.1, from a six-digit hex.
 * @param {string} hex
 * @returns {number}
 */
export function luminance(hex) {
  const ch = (v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * ch(parseInt(hex.slice(1, 3), 16))
    + 0.7152 * ch(parseInt(hex.slice(3, 5), 16))
    + 0.0722 * ch(parseInt(hex.slice(5, 7), 16))
  );
}

/**
 * Contrast ratio between two six-digit hex colours.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * Reads the `--c-*` tokens out of globals.css for both themes.
 *
 * Throws rather than returning a partial palette. A caller that got `{}` here
 * would go on to compare `undefined` against `undefined` and report zero
 * failures, which is the shape of vacuous gate this whole change is about.
 *
 * @param {string} css
 * @returns {{ light: Record<string, string>, dark: Record<string, string> }}
 */
export function parseThemes(css) {
  const rootAt = css.indexOf(':root {');
  const darkAt = css.indexOf('[data-theme="dark"] {');
  if (rootAt < 0) throw new Error('globals.css: no `:root {` block');
  if (darkAt <= rootAt) throw new Error('globals.css: no `[data-theme="dark"] {` block after :root');

  const grab = (block) => {
    const out = {};
    for (const m of block.matchAll(/(--c-[a-z0-9-]+)\s*:\s*(#[0-9A-Fa-f]{6})\s*;/g)) out[m[1]] = m[2];
    return out;
  };
  const light = grab(css.slice(rootAt, darkAt));
  const darkEnd = css.indexOf('\n  }', darkAt);
  // Dark only overrides; anything it does not restate is inherited from :root.
  const dark = { ...light, ...grab(css.slice(darkAt, darkEnd)) };
  return { light, dark };
}

/**
 * The full cross-product, as data. One entry per pair actually evaluated, so
 * a caller that prints `pairs.length` is printing the work it did — which the
 * script it replaces was not.
 *
 * @param {{ light: Record<string, string>, dark: Record<string, string> }} themes
 * @returns {Array<{theme: string, fg: string, bg: string, fgHex: string, bgHex: string, key: string, min: number}>}
 */
export function derivePairs(themes) {
  const pairs = [];
  for (const theme of THEMES) {
    const set = themes[theme];
    for (const fg of TEXT_TOKENS) {
      for (const bg of SURFACE_TOKENS) {
        pairs.push({
          theme,
          fg,
          bg,
          fgHex: set[fg],
          bgHex: set[bg],
          key: `${theme}|${fg}|${bg}`,
          min: AA_NORMAL,
        });
      }
    }
  }
  return pairs;
}

/**
 * Every token both lists name that the palette does not define.
 *
 * Reported by the caller as "could not check", never as a pass. A token that
 * has been renamed in globals.css silently drops out of the cross-product
 * otherwise, and the count keeps going up while the coverage goes down.
 *
 * @param {{ light: Record<string, string>, dark: Record<string, string> }} themes
 * @returns {string[]}
 */
export function missingTokens(themes) {
  const missing = [];
  for (const theme of THEMES) {
    for (const t of [...TEXT_TOKENS, ...SURFACE_TOKENS]) {
      if (!/^#[0-9A-Fa-f]{6}$/.test(themes[theme][t] ?? '')) missing.push(`${theme}: ${t}`);
    }
  }
  return missing;
}
