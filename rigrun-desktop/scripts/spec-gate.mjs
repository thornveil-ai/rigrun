// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P4-13 and P4-10 — the suite has to tell the truth about itself.
 *
 * WHY ONE GATE FOR TWO LEDGER ITEMS
 * ---------------------------------
 * They are one discovery seen from two ends. P4-13: four Playwright-syntax
 * spec files, 1,377 lines and 56 test blocks, that no runner collected —
 * Vitest's include requires `.test.`, Playwright's testDir is
 * `apps/desktop/e2e`, and those files were in neither. P4-10: five test
 * locators with no markup behind them — and two of them lived inside those
 * uncollected files. A locator asserting markup that does not exist, in a file
 * nothing executes, is this repo's signature defect compounded: it looks like
 * coverage, it reads like coverage, and it has never once run.
 *
 * When those 56 blocks were finally executed, 56 of 56 failed, every one of
 * them in `beforeEach`, because they predated the onboarding wizard and never
 * bypassed it. Eleven tests' worth of real coverage was recovered into
 * apps/desktop/e2e (feature-sidebar-shell, feature-drop-zone,
 * feature-voice-availability); the rest was deleted, with the reasons written
 * at the top of each recovered file. This gate is what stops the next 1,377
 * lines.
 *
 * CHECK 1 — EVERY SPEC FILE IS COLLECTED BY EXACTLY ONE RUNNER.
 *
 * The runners are ASKED what they collect (`vitest list`, `playwright test
 * --list`) rather than having their config globs re-implemented here. A gate
 * that reimplements the thing it is checking agrees with itself and not with
 * reality; that is exactly how these four files stayed invisible while sitting
 * next to two `.test.tsx` files that ran fine.
 *
 * P3-19 widened this from "at least one" to "exactly one", because the other
 * half of the same defect had been sitting in plain sight the whole time: the
 * default Playwright config's `testDir` swept up all 22 specs in
 * apps/desktop/e2e, four of which belong to the QA and reachability configs.
 * Each of those four is UNRUNNABLE where it was being run — the QA pair needs a
 * static export on a different port, the reachability pair needs its own dev
 * servers, a 42-minute budget and a fake media device — so they failed
 * STRUCTURALLY on every `npm run e2e`, and those failures were indistinguishable
 * in the report from real ones. The worst of them, reachability.spec.ts,
 * reported `waveform-visualizer` MISSING purely because the default project
 * launches Chromium without a microphone: a measurement instrument, run under
 * the wrong config, making a confident false statement about the product.
 *
 * The old gate could not see any of this — "collected by at least one runner"
 * was satisfied, twice over. Both halves are now one rule: a spec file has
 * exactly one owner, or the build fails.
 *
 * CHECK 2 — A TESTID LOCATOR WITH NO MARKUP BEHIND IT IS A BUILD FAILURE.
 *
 * Declarations are read with the TypeScript parser and only from real JSX
 * attributes. A regex cannot do this job: `stores/skillsStore.ts` contains the
 * sentence `data-testid="submit-button"` inside a prompt string teaching a
 * model about selector strategy, and the scan that produced P4-10 counted it
 * as a component declaring that testid. A phantom declaration is worse than a
 * missing one — it makes a dead locator look satisfied.
 *
 * Template-literal testids are honoured as prefixes, because they are how this
 * app declares per-row ids: export-dialog.tsx renders one tab per format with
 * a template testid, and that single declaration satisfies `export-tab-json`,
 * `export-tab-md` and `export-tab-pdf`. P4-10 listed all three as having no
 * markup; they do, and a checker that could not see template literals is what
 * said otherwise. `attachment-button` was the one genuinely dead locator, and
 * it is gone.
 *
 * WHAT THIS GATE DOES NOT CHECK — FINISH.md P0-207
 * -------------------------------------------------
 * Stated here rather than left to be discovered, because a gate that documents
 * its blind spot cannot be mistaken for one that has none.
 *
 * The subject used to be a six-entry extension ALLOWLIST applied with a bare
 * `else if`, next to a hand-written list of build directories:
 *
 *     const SOURCE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
 *
 * `.mts` and `.cts` were absent, so a spec written in either was a file this
 * gate had never heard of — and CHECK 1, whose entire job is failing an
 * uncollected spec, passes such a file BY NOT SEEING IT. Verified by planting
 * `apps/desktop/e2e/zz-p0207.spec.cts`: unseen before, a build failure after.
 * The reverse hole was there too — `SKIP_DIRS` named five `.next` variants and
 * this tree carries eleven, so roughly 2,900 emitted `.js` files were walked
 * and counted as source.
 *
 * The selection is a DENYLIST now (scripts/lib/file-census.mjs). A file is
 * SCRIPT unless a named bucket claims it, so a new dialect joins by existing.
 * What each bucket excludes, all of it counted and PRINTED on every run in the
 * `spec-gate: subject:` line:
 *
 *   - `data` (JSON/YAML) and `prose` (Markdown). A `getByTestId('x')` inside a
 *     JSON fixture or a documented example is not seen — in EITHER direction,
 *     so it is neither a dead locator nor a declaration.
 *   - `markup`. A `data-testid` written into a static HTML shell or an inline
 *     `.svg` satisfies no locator here. The app is React and does not do this
 *     today; nothing stops it.
 *   - `other-language`. A testid asserted from a `.ps1` or `.py` harness.
 *   - `binary`, `lockfile`, `declaration`, `stylesheet`, `no-extension`,
 *     `dotfile`.
 *   - PRUNED, never enumerated and therefore never in the arithmetic:
 *     `node_modules`, `.git`, every `.next*` variant, the tool caches and the
 *     build/artefact trees. Their names print too.
 *
 * Beyond selection, three limits that are older than P0-207 and no less real:
 * a testid built from an opaque expression is reported and not judged; an
 * interpolated locator (`folder-node-${id}`) is counted and skipped; and a
 * locator that resolves to markup somewhere says nothing about whether that
 * markup is reachable on the screen the spec is driving.
 *
 * Usage:
 *   node scripts/spec-gate.mjs             # fail on an uncollected spec or a dead locator
 *   node scripts/spec-gate.mjs --report    # print the full census
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { census, describeSkips, accountingError, oversizeError } from './lib/file-census.mjs';
import { testidReferencesIn } from './lib/source-syntax.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

// ---------------------------------------------------------------------------
// SUBJECT SELECTION - FINISH.md P0-207.
//
// This was a `SKIP_DIRS` set plus
//
//     const SOURCE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
//     else if (SOURCE_EXT.has(path.extname(e.name))) out.push(rel(p));
//
// with the `else if` swallowing everything it did not name, before any counter.
// Two holes, and the second is the one that matters:
//
//   1. `.mts` and `.cts` were absent, so a spec or a component written in
//      either was not a file this gate had ever heard of. A spec that no runner
//      collects is precisely what CHECK 1 exists to fail on, and a spec this
//      gate cannot SEE passes CHECK 1 by not existing.
//   2. `SKIP_DIRS` named five `.next` variants by hand and this tree carries
//      `.next-s7ux`, `.next-s7`, `.next-s1ux`, `.next-e2e-demo` and
//      `.next-backend-isolation` -- about 2,900 emitted `.js` files that WERE
//      being walked, read and counted as source.
//
// Both directions are the same defect: the selection rule and the printed
// total disagreed, and nothing on screen said so. It is a DENYLIST now
// (scripts/lib/file-census.mjs): a file is SCRIPT unless a named bucket claims
// it, the `.next*` prefix is pruned by rule rather than by enumeration, every
// bucket count prints, and the arithmetic has to close or the gate exits 2.
// ---------------------------------------------------------------------------

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

const fileCensus = census(ROOT, rel);
const allFiles = fileCensus.script;

if (allFiles.length === 0) {
  console.error('spec-gate: COULD NOT CHECK - the walk found no script file under ' + ROOT + '.');
  console.error('A gate that enumerated nothing has not found the suite clean. Exit 2.');
  process.exit(2);
}
{
  const err = accountingError('spec-gate', fileCensus.total, allFiles.length, fileCensus.skipped);
  if (err) {
    console.error(err);
    process.exit(2);
  }
}
// P3-362 — bound what is read. An absurd file is named and the gate exits 2,
// rather than aborting on `RangeError: Invalid string length`.
{
  const err = oversizeError('spec-gate', fileCensus.oversized);
  if (err) {
    console.error(err);
    process.exit(2);
  }
}

/** The sweep, printed on every run. A total with no denominator is a claim. */
const SWEEP_LINE =
  `${allFiles.length} script file(s) read of ${fileCensus.total} enumerated - skipped `
  + describeSkips(fileCensus.skipped)
  + (fileCensus.pruned.size
    ? `; pruned unread: ${[...fileCensus.pruned.keys()].sort().join(', ')}`
    : '');

// ---------------------------------------------------------------------------
// Check 1 — ask each runner what it collects.
// ---------------------------------------------------------------------------

/**
 * Playwright configs are enumerated from disk, not listed by hand. A new
 * `playwright.<something>.config.ts` that nobody remembered to add here would
 * otherwise make its whole testDir look uncollected — and the thing people
 * reach for when a gate is wrong is a way to turn the gate off.
 */
const PLAYWRIGHT_CONFIGS = allFiles.filter((f) => /^playwright(\.[\w-]+)?\.config\.ts$/.test(f));

function run(args, label) {
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    console.error(
      'spec-gate: ' + label + ' could not be asked what it collects (exit ' + r.status + ').',
    );
    console.error((r.stderr || r.stdout || '').split('\n').slice(-25).join('\n'));
    process.exit(2);
  }
  return r.stdout;
}

/** file -> the runners that collect it */
const collectedBy = new Map();
function note(file, label) {
  if (!collectedBy.has(file)) collectedBy.set(file, []);
  collectedBy.get(file).push(label);
}

// Vitest.
{
  const out = run(
    [path.join('node_modules', 'vitest', 'vitest.mjs'), 'list', '--filesOnly'],
    'vitest',
  );
  for (const line of out.split('\n')) {
    /**
     * Vitest prefixes every line with the project name once the config declares
     * projects ("[system] electron/main/__tests__/x.test.ts"). TEST_FILE anchors
     * only the END of the string, so the prefixed line still matched and was
     * stored AS A KEY WITH THE PREFIX. Every vitest file then read as
     * uncollected while the summary line said 178 of 178 -- each file has
     * exactly one runner, so the mangled count equalled the missing count and
     * the header looked perfect precisely because the parse was broken.
     * Strip a leading [project] label; the phantom check below is what keeps
     * the next variant of this from being silent.
     */
    const f = line
      .trim()
      .replace(/^\[[^\]]+\]\s+/, '')
      .split(path.sep)
      .join('/');
    if (f && TEST_FILE.test(f)) note(f, 'vitest');
  }
}

// Playwright, once per config.
for (const cfg of PLAYWRIGHT_CONFIGS) {
  const out = run(
    [
      path.join('node_modules', '@playwright', 'test', 'cli.js'),
      'test',
      '--config=' + cfg,
      '--list',
      '--reporter=json',
    ],
    cfg,
  );
  const start = out.indexOf('{');
  let parsed;
  try {
    parsed = JSON.parse(out.slice(start));
  } catch {
    console.error('spec-gate: ' + cfg + ' --list did not return JSON.');
    process.exit(2);
  }
  const rootDir = parsed.config && parsed.config.rootDir;
  if (!rootDir) {
    console.error('spec-gate: ' + cfg + ' --list returned no rootDir; refusing to guess.');
    process.exit(2);
  }
  for (const suite of parsed.suites || []) {
    if (!suite.file) continue;
    note(rel(path.resolve(rootDir, suite.file)), cfg);
  }
}

/**
 * The parse is CHECKED, not trusted.
 *
 * Every path a runner claims to collect must exist on disk. A runner naming a
 * file that is not there does not mean the file is missing; it means THIS GATE
 * MISREAD THE RUNNER, and a misread gate must not go on to report findings. So
 * it exits 2 (instrument failure) -- the code already used when a runner cannot
 * be asked at all -- never 1, which reads as 'your tests are uncollected'.
 *
 * Falsified by removing the prefix-strip above: 154 keys stop resolving and the
 * gate exits 2 naming them, instead of exiting 1 with a confident wrong answer.
 */
const phantom = [...collectedBy.keys()].filter(
  (f) => !fs.existsSync(path.join(ROOT, f)),
);
if (phantom.length) {
  console.error(
    'spec-gate: ' +
      phantom.length +
      ' of ' +
      collectedBy.size +
      ' collected path(s) do not exist on disk. The runner answered and the' +
      ' parse did not match -- this is a gate defect, not a finding.',
  );
  for (const f of phantom.slice(0, 5)) console.error('  ' + JSON.stringify(f));
  if (phantom.length > 5) console.error('  ... and ' + (phantom.length - 5) + ' more');
  process.exit(2);
}

const testFiles = allFiles.filter((f) => TEST_FILE.test(f));
const uncollected = testFiles.filter((f) => !collectedBy.has(f));

/**
 * Collected by more than one runner.
 *
 * `collectedBy` is keyed by file and holds every runner that claimed it, so
 * this is the same census read the other way round — no second source of truth
 * about who collects what, which is the property the whole gate is built on.
 */
const doubleCollected = testFiles
  .filter((f) => (collectedBy.get(f) || []).length > 1)
  .map((f) => ({ file: f, runners: collectedBy.get(f) }));

// ---------------------------------------------------------------------------
// Check 2 — every testid a test looks for must exist in markup.
// ---------------------------------------------------------------------------

/**
 * Real attribute positions only. Reading the AST is the whole point: it is what
 * tells a component that renders a `data-testid` apart from a prompt string, a
 * code comment or a documentation example that merely contains those
 * characters. `stores/skillsStore.ts` is the live example of the latter.
 *
 * TWO POSITIONS COUNT, NOT ONE.
 * A JSX attribute is the obvious one. The other is a property in an attributes
 * OBJECT, which is how a component that does not own its own DOM element has to
 * do it: `tiptap-editor.tsx` passes `{ 'data-testid': 'message-textarea' }`
 * through Tiptap's `editorProps.attributes`, and that testid is on screen in
 * every running build. A JSX-only checker calls it dead — and it is asserted by
 * five files in the harness, so the gate's first run would have opened with a
 * confident false positive against its own most-used selector. A gate that is
 * wrong about the thing it checks teaches people to switch it off.
 *
 * Returns exact ids, prefixes for template literals, and any value that is an
 * opaque expression. Opaque ones are reported rather than silently treated as
 * matching everything (which would blind the gate) or nothing (which would fail
 * honest code).
 */
function declarationsIn(file) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const exact = [];
  const prefixes = [];
  const opaque = [];
  /**
   * A testid FORWARDED through a prop.
   *
   * toggle-menu.tsx renders `data-testid={testId}` and is handed
   * `testId="toggle-build"` two hundred lines up. The element really carries
   * that id at run time, but the old scan saw only an opaque expression and
   * reported every locator for it as markup that does not exist.
   *
   * The rule is deliberately narrow rather than 'any prop that looks like a
   * testid': a literal counts only when its ATTRIBUTE NAME is an identifier
   * this same file forwards into data-testid. A prop named testId on a
   * component that ignores it still reports nothing.
   */
  const forwardNames = new Set();
  const forwarded = [];

  const classify = (e, whole) => {
    if (!e) return;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) exact.push(e.text);
    else if (ts.isTemplateExpression(e)) prefixes.push(e.head.text);
    else opaque.push(whole.replace(/\s+/g, ' ').slice(0, 70));
  };

  (function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'data-testid') {
      const v = node.initializer;
      if (v && ts.isStringLiteral(v)) exact.push(v.text);
      else if (v && ts.isJsxExpression(v) && v.expression && ts.isIdentifier(v.expression))
        forwardNames.add(v.expression.text);
      else if (v && ts.isJsxExpression(v)) classify(v.expression, node.getText(sf));
    } else if (ts.isJsxAttribute(node) && node.initializer) {
      const v = node.initializer;
      const lit = ts.isStringLiteral(v)
        ? v
        : ts.isJsxExpression(v) && v.expression && ts.isStringLiteral(v.expression)
          ? v.expression
          : null;
      if (lit) forwarded.push({ name: node.name.getText(sf), value: lit.text });
    } else if (ts.isPropertyAssignment(node)) {
      const name = node.name;
      const key =
        ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)
          ? name.text
          : ts.isIdentifier(name)
            ? name.text
            : null;
      if (key === 'data-testid') classify(node.initializer, node.getText(sf));
    }
    ts.forEachChild(node, visit);
  })(sf);

  for (const f of forwarded) if (forwardNames.has(f.name)) exact.push(f.value);
  return { exact, prefixes, opaque };
}

/** The suite: anything a runner collects, plus the harness those specs import. */
const SUITE_DIRS = ['apps/desktop/e2e/', 'tools/'];
const suiteFiles = allFiles.filter(
  (f) => collectedBy.has(f) || SUITE_DIRS.some((d) => f.startsWith(d)),
);

/** Files that may legitimately DECLARE a testid: the shipped app, not a test. */
const declFiles = allFiles.filter(
  (f) =>
    !TEST_FILE.test(f) &&
    (f.startsWith('src/') ||
      f.startsWith('apps/desktop/src/') ||
      f.startsWith('packages/') ||
      f.startsWith('electron/')),
);

const exactIds = new Set();
const prefixIds = [];
const opaqueDecls = [];
for (const f of declFiles) {
  const d = declarationsIn(f);
  for (const x of d.exact) exactIds.add(x);
  for (const p of d.prefixes) prefixIds.push({ prefix: p, file: f });
  for (const o of d.opaque) opaqueDecls.push({ where: f, what: o });
}

/**
 * A testid a test DECLARES ON ITS OWN INLINE HARNESS.
 *
 * declFiles deliberately excludes tests, and for a Playwright e2e spec that is
 * right: it drives the shipped app, so a testid that exists only in a test file
 * proves nothing and would be exactly the phantom declaration this gate exists
 * to catch. A vitest component test is the other case -- it renders its own JSX
 * fixture, and `<span data-testid="cancels">` three lines above the assertion
 * is a real element that really appears.
 *
 * So self-declaration counts, under two limits that keep the phantom out:
 * vitest-collected files only, and SCOPED TO THE DECLARING FILE -- one test's
 * harness id never satisfies another test's locator.
 *
 * Found because fixing the collection parse un-blinded this rule over 152
 * previously invisible suite files, and all 8 of its first findings were this.
 */
const selfDeclared = new Map();
for (const f of suiteFiles) {
  if (!(collectedBy.get(f) || []).includes('vitest')) continue;
  const d = declarationsIn(f);
  if (d.exact.length || d.prefixes.length) {
    selfDeclared.set(f, { exact: new Set(d.exact), prefixes: d.prefixes });
  }
}
function selfSatisfies(file, key) {
  const own = selfDeclared.get(file);
  if (!own) return false;
  const wantPrefix = key.startsWith('^');
  const id = wantPrefix ? key.slice(1) : key;
  if (!wantPrefix && own.exact.has(id)) return true;
  if (wantPrefix) for (const e of own.exact) if (e.startsWith(id)) return true;
  for (const pre of own.prefixes) {
    if (wantPrefix ? pre.startsWith(id) || id.startsWith(pre) : id.startsWith(pre)) return true;
  }
  return false;
}

/**
 * REFERENCES ARE READ FROM THE AST, FOR THE REASON DECLARATIONS ALWAYS WERE.
 *
 * FINISH.md P0-284. The declaration half of CHECK 2 has used the TypeScript
 * parser since P4-10, because `stores/skillsStore.ts` carries the sentence
 * `data-testid="submit-button"` inside a prompt string and a regex counted it
 * as markup. The REFERENCE half was a bare `matchAll` over raw file text right
 * up until wave 49 -- the same mistake, pointing the other way, in the same
 * gate. Measured against a fixture that puts `getByTestId('x')` in seven
 * syntactic positions, the old pair matched FIVE phantoms: one in a block
 * comment, one in a line comment, one inside a documentation string, one in
 * JSX text, and one that was a substring of the longer identifier
 * `wrappergetByTestId`. Each of those becomes a "locator with no markup behind
 * it" -- the gate exiting 1 and naming a defect in prose as a defect in the
 * product, which is `p0-241`'s `<img>` finding exactly.
 *
 * So each form now names the syntax it matches:
 *
 *   getByTestId('id')   a CALL whose callee is the identifier `getByTestId`
 *                       (never a substring of a longer name) with a string or
 *                       template first argument.
 *   [data-testid="id"]  a CSS selector, and a selector lives in a STRING. The
 *                       regex itself is unchanged; what changed is that it is
 *                       applied to string and template literal TOKENS instead
 *                       of to the file.
 *
 * Both live in scripts/lib/source-syntax.mjs now, with the rule they came from
 * and the adversarial fixture that proves them, so the next gate has somewhere
 * to get this right from.
 *
 * A template literal is reconstructed with its `${...}` spans intact, so
 * `[data-testid="folder-node-${id}"]` still reaches `isInterpolated` below and
 * is counted-and-skipped rather than vanishing. That reconstruction also
 * UN-BLINDS the gate over template locators the old `['"]`-only REF_API could
 * not see at all: five of them, all interpolated.
 *
 * What this still cannot see, stated rather than discovered: an id built by
 * concatenation (`'getByTest' + "Id('x')"`, and more realistically
 * `'[data-testid="' + id + '"]'`). The old regex could not see those either.
 */
/** "id" (exact) or "^id" (prefix match) -> the files asserting it */
const refs = new Map();
function addRef(key, file) {
  if (!refs.has(key)) refs.set(key, new Set());
  refs.get(key).add(file);
}
for (const f of suiteFiles) {
  const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
  for (const key of testidReferencesIn(f, text)) addRef(key, f);
}

/**
 * A reference is interpolated when the spec builds the id at run time —
 * `[data-testid="folder-node-${SEED_FOLDER_ID}"]`. Those cannot be resolved
 * statically and are counted, not failed: failing them would push people
 * toward string concatenation purely to get out of the gate's way.
 */
const isInterpolated = (id) => id.includes('${') || id.includes('{');

function satisfiedBy(key) {
  const wantPrefix = key.startsWith('^');
  const id = wantPrefix ? key.slice(1) : key;
  if (!wantPrefix && exactIds.has(id)) return 'exact';
  if (wantPrefix) {
    for (const e of exactIds) if (e.startsWith(id)) return 'exact (prefix match)';
  }
  for (const { prefix, file } of prefixIds) {
    const hit = wantPrefix ? prefix.startsWith(id) || id.startsWith(prefix) : id.startsWith(prefix);
    if (hit) return 'template testid in ' + file;
  }
  return null;
}

const dead = [];
let interpolated = 0;
for (const [key, files] of [...refs].sort()) {
  const id = key.startsWith('^') ? key.slice(1) : key;
  if (isInterpolated(id)) {
    interpolated += 1;
    continue;
  }
  const unsatisfied = [...files].filter((f) => !selfSatisfies(f, key));
  if (!unsatisfied.length) continue;
  if (!satisfiedBy(key)) dead.push({ key, files: unsatisfied.sort() });
}

// ---------------------------------------------------------------------------
// Report.
// ---------------------------------------------------------------------------

const wantReport = process.argv.includes('--report');
const lines = [];
const say = (s = '') => lines.push(s);

say('# Spec gate: every test file runs, every locator has markup');
say('');
say('Subject: ' + SWEEP_LINE);
say('');
say(
  testFiles.length +
    ' test files, ' +
    collectedBy.size +
    ' collected (' +
    (1 + PLAYWRIGHT_CONFIGS.length) +
    ' runners asked: vitest, ' +
    PLAYWRIGHT_CONFIGS.join(', ') +
    ').',
);
say(
  refs.size +
    ' testid references across ' +
    suiteFiles.length +
    ' suite files, against ' +
    exactIds.size +
    ' exact and ' +
    prefixIds.length +
    ' template declarations in the app.',
);
say('');

if (uncollected.length) {
  say('## Test files no runner collects');
  say('');
  for (const f of uncollected) say('- [ ] ' + f);
  say('');
}

if (doubleCollected.length) {
  say('## Test files more than one runner collects');
  say('');
  for (const d of doubleCollected) say('- [ ] ' + d.file + ' — ' + d.runners.join(' AND '));
  say('');
}

if (dead.length) {
  say('## Locators with no markup behind them');
  say('');
  for (const d of dead) say('- [ ] ' + d.key + ' — asserted in ' + d.files.join(', '));
  say('');
}

if (opaqueDecls.length) {
  say('## Testids built from an opaque expression (unverifiable either way)');
  say('');
  for (const o of opaqueDecls) say('- ' + o.where + ': ' + o.what);
  say('');
}

say(interpolated + ' interpolated reference(s) skipped — the id is built at run time.');
say('');

if (wantReport) console.log(lines.join('\n'));

let failed = false;

if (uncollected.length) {
  failed = true;
  if (!wantReport) console.log(lines.join('\n'));
  console.error('');
  console.error('spec-gate: ' + uncollected.length + ' test file(s) that no runner collects.');
  console.error('');
  console.error('A test nothing runs is not coverage, it is a claim. Four such files held 56');
  console.error('blocks in this repo, and 56 of 56 failed the first time they were executed.');
  console.error('Two ways out:');
  console.error('  1. PUT IT WHERE A RUNNER LOOKS — apps/desktop/e2e/*.spec.ts for Playwright,');
  console.error('     **/__tests__/*.test.ts(x) for Vitest — and then make it pass.');
  console.error('  2. DELETE IT — an unexecuted test is a liability with a test-shaped name.');
}

if (doubleCollected.length) {
  failed = true;
  if (!wantReport && !uncollected.length) console.log(lines.join('\n'));
  console.error('');
  console.error(
    'spec-gate: ' + doubleCollected.length + ' test file(s) that TWO runners collect.',
  );
  console.error('');
  console.error('A spec runs under the config that provides what it needs, and nowhere else.');
  console.error('Run one somewhere else and it fails for a reason that has nothing to do with');
  console.error('the product: no static export, no second dev server, no fake media device, a');
  console.error('30-second budget where it needed 42 minutes. Those failures are not');
  console.error('distinguishable from real ones in the report, so the whole run stops being');
  console.error('read. P3-19: four specs were in this state and one of them was reporting a');
  console.error('component MISSING that the app renders.');
  console.error('Claim it in playwright.ownership.ts — the specialised config takes it via');
  console.error('testMatch, and the default config excludes it via the same declaration.');
}

if (dead.length) {
  failed = true;
  if (!wantReport && !uncollected.length && !doubleCollected.length) console.log(lines.join('\n'));
  console.error('');
  console.error('spec-gate: ' + dead.length + ' locator(s) that no component satisfies.');
  console.error('');
  console.error('These assertions cannot fail meaningfully: the element can never appear, so the');
  console.error('test times out for a reason that has nothing to do with the behaviour it names.');
  console.error('Add the data-testid to the component, point the locator at the testid that does');
  console.error('exist, or delete the assertion.');
}

// P0-207. Printed on EVERY run, pass or fail: the denominator for every total
// below it.
console.log('spec-gate: subject: ' + SWEEP_LINE);

if (!failed) {
  console.log(
    'spec-gate: clean — all ' +
      testFiles.length +
      ' test files are collected by exactly one runner, and all ' +
      (refs.size - interpolated) +
      ' static testid locators have markup behind them.',
  );
  printCoverageNote('spec-gate', [
    'WHETHER THAT MARKUP IS REACHABLE ON THE SCREEN THE SPEC DRIVES. A resolved locator proves a\n'
      + 'JSX declaration exists, nothing more.',
    'INTERPOLATED LOCATORS. Counted and skipped; an opaque-expression testid is reported, not judged.',
    'THE data / prose / markup / other-language / binary / declaration BUCKETS, unread in both\n'
      + 'directions (the subject line above names the counts).',
    'WHETHER A COLLECTED TEST ASSERTS ANYTHING. That is spec-conditional-gate.',
  ]);
}

process.exit(failed ? 1 : 0);
