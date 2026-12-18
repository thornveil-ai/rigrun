#!/usr/bin/env node
/**
 * WCAG AA contrast gate over the SHIPPED colour palette.
 *
 * FINISH.md P3-308. What this script used to be, and why none of it survived:
 *
 *   - It checked NINE hand-typed pairs per theme out of 26 tokens. `error`,
 *     `warning`, `success`, `accent` and `selection` were never checked.
 *   - It `continue`d past any hex8 token without counting the skip, then
 *     printed `${pairs.length} pairs checked` — a number for work it had not
 *     done. Four vacuous gates have been caught in this effort; a count that
 *     overstates itself is how the fifth would have been.
 *   - It read design-system/tokens.json, which nothing ships: no file imports
 *     design-system/output/*, and generated_tokens.dart does not exist. Its
 *     palette is terracotta; the app is steel-teal. A full cross-product over
 *     it reports 61 pairs below AA that no user has ever seen.
 *   - Its only caller was rigrun-desktop/.github/workflows/design-system.yml,
 *     which .gitignore:339 excludes. It had never run.
 *
 * Meanwhile src/app/__tests__/design-token-contrast.test.ts did the job
 * properly, over globals.css, and ran in CI. So CI ran the strong check and
 * the weak one printed a confident number nowhere.
 *
 * This script and that test now share ONE definition of the pairs —
 * scripts/design-token-roles.mjs — so they cannot drift apart again. The role
 * lists, the WCAG arithmetic and the full statement of WHAT IS NOT CHECKED all
 * live there; read that header before citing a green run here.
 *
 * EXIT CODES.
 *   0  every derived pair clears AA, and the count printed is the count run.
 *   1  a pair is below AA, or a KNOWN_GAPS entry has started passing.
 *   2  the gate could not check: globals.css unreadable, no theme blocks, a
 *      token the census names missing from the palette, or zero pairs derived.
 *      A gate that cannot read its input must not print a tick.
 */

const fs = require('node:fs');
const path = require('node:path');

const CSS_PATH = path.resolve(__dirname, '..', 'src', 'app', 'globals.css');

function die(code, msg) {
  console.error(`\n${msg}\n`);
  process.exit(code);
}

async function main() {
  const roles = await import('./design-token-roles.mjs');

  let css;
  try {
    css = fs.readFileSync(CSS_PATH, 'utf-8');
  } catch (err) {
    die(2, `contrast: cannot read ${CSS_PATH} (${err.code ?? err.message}).\n`
      + '  This is exit 2, not 1: nothing was checked. If globals.css moved, update\n'
      + '  CSS_PATH in scripts/validate-contrast.js.');
  }

  let themes;
  try {
    themes = roles.parseThemes(css);
  } catch (err) {
    die(2, `contrast: ${err.message}.\n`
      + '  The palette is read as a `:root {` block plus a `[data-theme="dark"] {`\n'
      + '  override block. Without both there is no light/dark pair to compare and\n'
      + '  this gate checked nothing.');
  }

  const missing = roles.missingTokens(themes);
  if (missing.length > 0) {
    die(2, `contrast: ${missing.length} token(s) the census names are not defined in globals.css:\n`
      + `  ${missing.join('\n  ')}\n\n`
      + '  Exit 2 rather than skipping them. A renamed token that silently drops out\n'
      + '  of the cross-product lowers coverage while the printed count keeps rising,\n'
      + '  which is precisely the defect P3-308 is about. Either restore the token or\n'
      + '  update TEXT_TOKENS / SURFACE_TOKENS in scripts/design-token-roles.mjs.');
  }

  const pairs = roles.derivePairs(themes);
  if (pairs.length === 0) {
    die(2, 'contrast: zero pairs derived. TEXT_TOKENS or SURFACE_TOKENS is empty, so\n'
      + '  this run proved nothing.');
  }

  console.log('WCAG AA contrast — src/app/globals.css');
  console.log('======================================\n');

  const failures = [];
  const gapsThatNowPass = [];
  let checked = 0;

  for (const p of pairs) {
    const ratio = roles.contrast(p.fgHex, p.bgHex);
    checked += 1;
    const known = roles.KNOWN_GAPS[p.key];
    if (ratio < p.min) {
      if (known) continue;
      failures.push(
        `  FAIL ${ratio.toFixed(2)}:1 (min ${p.min}:1)  ${p.theme}: `
        + `${p.fg} ${p.fgHex} on ${p.bg} ${p.bgHex}`,
      );
    } else if (known) {
      gapsThatNowPass.push(`  ${p.key} = ${ratio.toFixed(2)}:1 — remove it from KNOWN_GAPS`);
    }
  }

  if (failures.length > 0) {
    console.error(`${failures.length} pair(s) below WCAG AA:\n`);
    console.error(failures.join('\n'));
  }
  if (gapsThatNowPass.length > 0) {
    console.error('\nKNOWN_GAPS entries that now pass:\n');
    console.error(gapsThatNowPass.join('\n'));
    console.error(
      '\nA known gap that has been fixed must stop being described as a gap; the\n'
      + 'excuse cannot outlive the defect.',
    );
  }

  // The count is the work. `checked` is incremented once per pair actually
  // evaluated -- it is not `pairs.length` printed next to a loop that skipped
  // some of them, which is what this script used to do.
  console.log(
    `\n${checked} pair(s) checked `
    + `(${roles.TEXT_TOKENS.length} text x ${roles.SURFACE_TOKENS.length} surface `
    + `x ${roles.THEMES.length} themes), `
    + `${failures.length} below AA, `
    + `${Object.keys(roles.KNOWN_GAPS).length} signed-off gap(s).`,
  );
  if (checked !== pairs.length) {
    die(2, `contrast: derived ${pairs.length} pairs but evaluated ${checked}. The printed\n`
      + '  count must equal the work done; it does not, so this run is not a result.');
  }

  // FINISH.md P0-1013. This file is CommonJS, so the helper is loaded
  // dynamically; main() is already async. Printed only on a PASS, because a
  // failing run is already showing the reader a finding -- it is the PASS that
  // forms a belief, and the belief here is much broader than the check.
  if (failures.length + gapsThatNowPass.length === 0) {
    const { printCoverageNote } = await import('./lib/coverage-note.mjs');
    printCoverageNote('contrast gate', [
      'ANY COLOUR NOT IN THE TOKEN LISTS. Those lists are a DOM census, not a derivation, so a\n'
        + 'token nobody catalogued is not in the cross-product above.',
      'LITERAL COLOURS. A hardcoded #fff on a token background is invisible here -- that is what\n'
        + 'P3-15 was, at 2.2:1, and it passed this gate.',
      'RENDERED CONTRAST. Opacity, gradients, hex8 alpha, overlays and images are not modelled;\n'
        + 'this is arithmetic on two flat hex values.',
      'design-system/tokens.json, AND ANY THIRD OR HIGH-CONTRAST THEME. The subject is the\n'
        + ':root / [data-theme="dark"] palette in the shipped globals.css.',
      'NON-TEXT CONTRAST (WCAG 1.4.11) -- borders, icons, focus rings and control boundaries.',
    ]);
  }

  process.exit(failures.length + gapsThatNowPass.length > 0 ? 1 : 0);
}

main().catch((err) => {
  die(2, `contrast: ${err.stack ?? err.message}\n`
    + '  Unhandled -- the gate did not complete, so it proved nothing.');
});
