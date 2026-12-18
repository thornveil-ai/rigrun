// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P4-5 — fail the build when a module has no way in.
 *
 * WHY THIS EXISTS
 * ---------------
 * The dominant defect in this repository is not broken code. It is COMPLETE,
 * TYPED, TESTED code that nothing calls. Across three days of ledger work the
 * same shape came back seven times: MFA verification never called from login;
 * a streaming registry whose cleanup looped over a map nobody wrote to; sixty-
 * four desktop components imported by nothing; five markdown exporters of which
 * one was dead; a ClamAV client nothing constructed; `SetEmbeddingFunc` called
 * only by the TUI; `CloseShared` with only test callers. Every one of them
 * passed typecheck. Most of them passed tests. Several were reviewed.
 *
 * Fixing those one at a time is what the rest of the ledger does. This makes
 * the class UNCREATABLE: after this runs in CI, a module that no product entry
 * point can reach is a build failure on the pull request that creates it.
 *
 * WHY "REACHABLE FROM AN ENTRY POINT" AND NOT "HAS AN IMPORTER"
 * ------------------------------------------------------------
 * The ledger item says "zero importers". That is the easy half and it is not
 * enough. Three modules that import each other and are imported by nothing else
 * each have an importer, and the cluster is still dead — `features/elite/*` was
 * exactly this shape. So the measurement is transitive reachability from the
 * roots the product actually boots from. "Zero importers" is then a strict
 * subset, and it is still reported separately because it is the loudest case.
 *
 * WHY "DEV-ONLY" IS ALSO A FAILURE
 * --------------------------------
 * The single most expensive variant of this defect is a module reachable only
 * from its own tests. `internal/auth` had TOTP verification with a passing test
 * suite and no caller in the login path — the tests proved the function worked
 * and said nothing about whether anything used it. So a module reached only
 * from `__tests__`, `*.test.*`, `*.spec.*`, `stories/` or `e2e/` is reported as
 * `dev-only` and fails just like an orphan unless it is documented below. A
 * test is not a consumer.
 *
 * THE TWO-SOURCE-TREE TRAP
 * ------------------------
 * `@/*` resolves to BOTH `./src/*` and `./apps/desktop/src/*` (tsconfig.json).
 * Any analysis that assumes one root produces confident nonsense — it will
 * report half of one tree as orphaned because it resolved every `@/` import
 * into the other. This resolver tries every candidate a path mapping offers, in
 * tsconfig order, and SHOUTS when more than one candidate exists on disk,
 * because that is a real ambiguity in the repo and not something to paper over.
 *
 * WHY STATIC, WHEN A RUNTIME CRAWL ALREADY EXISTS
 * ----------------------------------------------
 * `apps/desktop/e2e/reachability.spec.ts` measures which modules the BROWSER
 * loaded. That is the stronger instrument and it stays the source of truth for
 * "can a person get here" — a lazy chunk behind a tab nobody can open is static-
 * reachable and runtime-dead, and only the crawl can tell. But the crawl needs
 * two dev servers and up to twenty-two minutes, it only covers
 * `apps/desktop/src`, and it cannot see server components at all (`layout.tsx`
 * never enters the client registry, so the crawl lists the app's own root
 * layout as unreached). This runs in two seconds, on every push, over every
 * tree. They are complements: static-unreachable implies runtime-unreachable,
 * so anything this finds is a real finding, and this finds it on the commit
 * that introduces it instead of on the next crawl.
 *
 * ANTI-ROT
 * --------
 * Copied deliberately from EXPECTED_UNREACHABLE in reachability.spec.ts, which
 * is the only exception list in this repo that has not decayed: every entry
 * carries a reason, and THE RUN FAILS IF AN ENTRY STOPS BEING TRUE. An
 * exception that is silently still listed after the code was wired up is a lie
 * in the codebase, and a list of lies is a list people learn to ignore.
 *
 * Usage:
 *   node scripts/orphan-check.mjs              # fail on undocumented orphans
 *   node scripts/orphan-check.mjs --report     # print the full classification
 *   node scripts/orphan-check.mjs --json <f>   # also write machine-readable output
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';

// The resolver, the walker and the subject list live in scripts/lib/module-graph.mjs.
// They used to live here, verbatim. scripts/wiring-gate.mjs needs the same graph
// one level down -- declarations rather than modules -- and a second copy of a
// resolver that took four separate lessons to get right is exactly the defect
// both gates exist to find. The move is proven by output equality: --report is
// byte-identical before and after it.
import {
  ROOT,
  rel,
  abs,
  SOURCE_EXT,
  SUBJECT_DIRS,
  TEST_FILE,
  existsFile,
  importsOf,
  resolveImport,
  walk,
  OVERSIZED,
} from './lib/module-graph.mjs';
import { oversizeError } from './lib/file-census.mjs';
import { isTypeOnlySource } from './lib/source-syntax.mjs';

// ---------------------------------------------------------------------------
// Product entry points -- where the shipped application actually starts.
//
// Next's App Router has no import edge into a route file: the framework finds
// app/**/page.tsx by convention, so a graph built from imports alone has no
// root at all and would report the entire application as orphaned. These are
// the conventional filenames, enumerated rather than guessed, plus the two
// Electron processes and the build config.
// ---------------------------------------------------------------------------

const NEXT_ROUTE_FILE = /^(page|layout|template|default|loading|error|global-error|not-found|route|instrumentation|middleware).(tsx?|jsx?)$/;

const EXTRA_PRODUCT_ROOTS = [
  'electron/main/index.ts',
  'electron/preload/index.ts',
  'next.config.mjs',
  'tailwind.config.ts',
  'postcss.config.mjs',
];

/**
 * Dev roots. Reaching a module ONLY from here is the `dev-only` finding.
 *
 * Storybook and Playwright configs are listed because they are the roots of
 * `stories/` and `apps/desktop/e2e/` respectively; without them those trees
 * would themselves be reported as orphans, which is true and useless.
 */
const DEV_ROOT_DIRS = ['stories', 'apps/desktop/e2e', 'tests'];
const DEV_ROOT_FILES = [
  'vitest.config.ts',
  'vitest.setup.ts',
  'playwright.config.ts',
  'playwright.qa.config.ts',
  'playwright.reachability.config.ts',
  'lighthouserc.js',
];

// ---------------------------------------------------------------------------
// Documented exceptions.
//
// Every entry needs a reason and an owner-ish sentence saying what would make
// it deletable. `kind` must match what the checker computes, so an orphan that
// silently becomes dev-only (or vice versa) still surfaces as a change.
//
// A stale entry FAILS THE RUN. That is the whole discipline.
// ---------------------------------------------------------------------------

/** @type {Array<{file: string, kind: 'orphan'|'dev-only', why: string}>} */
const EXPECTED_UNREACHED = [
  {
    file: 'apps/desktop/src/components/auth/MFAEnrollment.tsx',
    kind: 'orphan',
    why:
      'FINISH.md P0-1161. THE PREVIOUS REASON WAS FALSE and had been since service.go:133,136: ' +
      'it said "authapi routes only mfa/confirm and mfa/verify, so a client cannot obtain a ' +
      'secret", and the enrol route is registered on BOTH prefixes. A gate exemption resting ' +
      'on a premise that expired is this repository\'s most-filed shape, arriving in the ' +
      'anti-rot list built to prevent it. The route exists; what does not is the FEATURE. ' +
      'main.go passes nil for mfaService, so enrol answers 503; enrolment writes MFAEnabled on ' +
      'a PersistableUser while handleLogin branches on auth.User.MFAEnabled in a different ' +
      'store that nothing ever sets; and security.MFAStoreData holds ONE TOTPSecret for the ' +
      'whole server, so a second enrolment replaces the first (proven by ' +
      'TestTheMFASecretIsGlobalSoASecondEnrolmentReplacesTheFirst in internal/auth). MFA is a ' +
      'feature to design, not a defect to wire, and half of it is worse than none. Deletable ' +
      'the day MFAStoreData is keyed by user AND the desktop can send mfa_code — not before. ' +
      'Mirrors the identical entry in reachability.spec.ts EXPECTED_UNREACHABLE — same ' +
      'component, same reason, two instruments.',
  },
  {
    file: 'apps/desktop/src/components/ui/badge.tsx',
    kind: 'dev-only',
    why: 'Design-system primitive whose only consumer is stories/Badge.stories.tsx.',
  },
  {
    file: 'apps/desktop/src/components/ui/button.tsx',
    kind: 'dev-only',
    why:
      'Design-system primitive whose only consumers are stories/Button.stories.tsx and ' +
      'stories/Card.stories.tsx. Same standing as badge/card below, and listed in ' +
      'reachability.spec.ts for the same reason.',
  },
  {
    file: 'apps/desktop/src/components/ui/card.tsx',
    kind: 'dev-only',
    why: 'Design-system primitive whose only consumer is stories/Card.stories.tsx.',
  },
  {
    file: 'apps/desktop/src/components/ui/input.tsx',
    kind: 'dev-only',
    why: 'Design-system primitive whose only consumer is stories/Input.stories.tsx.',
  },
  {
    file: 'apps/desktop/src/components/ui/classification-banner.tsx',
    kind: 'dev-only',
    why:
      'Design-system primitive whose only consumer is stories/ClassificationBanner.stories.tsx. ' +
      'Note the app renders its OWN banner in features/chat — if these two ever disagree about ' +
      'colour or wording that is a compliance bug, so this is a candidate for deletion, not for ' +
      'a permanent exception.',
  },
  {
    file: 'apps/desktop/src/lib/cn.ts',
    kind: 'dev-only',
    why:
      'This is the ONLY `cn` in the repo, and its only importers are the five story-only ' +
      'primitives above — so the product ships without it and the design-system tree ships ' +
      'with it. Deletable together with those five primitives, or promoted the day the app ' +
      'renders them. Do not add a second `cn` anywhere: two class-name mergers under one `@/` ' +
      'alias is precisely how this repo grew two of everything else. ' +
      'It lived at src/lib/cn.ts until FINISH.md P3-23 — five files under apps/desktop/src/ ' +
      'imported it as `@/lib/cn` and silently got the OTHER source root. Moving it here made ' +
      'those five imports resolve inside their own tree with no edit to any of them; ' +
      'apps/desktop/src/lib/__tests__/source-roots.test.ts now fails if that recurs.',
  },
];

// ---------------------------------------------------------------------------
// Build the graph.
// ---------------------------------------------------------------------------

const subject = new Set();
/**
 * FINISH.md P4-12 — the other half of "a dead directory cannot pass in silence".
 *
 * Per-file classification cannot see a directory that has no files left in it,
 * and a SUBJECT_DIR naming a tree that is gone is a check measuring nothing
 * while reporting success. That is the same failure as an exception nobody
 * re-reads. So an entry here that contributes zero files is fatal: either the
 * tree was deleted and this line is stale, or it was renamed and a whole tree
 * is now unmeasured.
 */
const emptySubjectDirs = [];
for (const d of SUBJECT_DIRS) {
  const files = walk(d);
  if (files.length === 0) emptySubjectDirs.push(d);
  for (const f of files) subject.add(f);
}
if (emptySubjectDirs.length) {
  console.error(
    'orphan-check: SUBJECT_DIRS names ' +
      emptySubjectDirs.length +
      ' director(y|ies) with no source files: ' +
      emptySubjectDirs.join(', ') +
      '. Either the tree is gone (delete the entry) or it moved (fix the entry). ' +
      'A subject dir that contributes nothing is a gate measuring nothing.',
  );
  process.exit(2);
}

// FINISH.md P3-362 — refuse an absurd input instead of crashing on it.
// Everything below this line READS the files walk() handed back. When
// electron/main/ollama-manager.ts was momentarily 1.37 GB, this gate died with
// `RangeError: Invalid string length` and no filename, which reads as the gate
// being broken rather than one file being impossible.
{
  const msg = oversizeError('orphan-check', OVERSIZED);
  if (msg) {
    console.error(msg);
    process.exit(2);
  }
}

const productRoots = [];
for (const f of subject) {
  if (!f.startsWith('src/app/')) continue;
  if (NEXT_ROUTE_FILE.test(path.basename(f))) productRoots.push(f);
}
for (const f of EXTRA_PRODUCT_ROOTS) if (existsFile(abs(f))) productRoots.push(f);

const devRoots = [];
for (const d of DEV_ROOT_DIRS) for (const f of walk(d)) devRoots.push(f);
for (const f of DEV_ROOT_FILES) if (existsFile(abs(f))) devRoots.push(f);
// Tests and stories that live INSIDE the subject trees are dev roots too.
for (const f of subject) if (TEST_FILE.test(f)) devRoots.push(f);

if (productRoots.length === 0) {
  console.error(
    'orphan-check: found no product entry points under src/app — the route convention changed, ' +
      'and a run with no roots would report the whole app as orphaned. Refusing to report.',
  );
  process.exit(2);
}

const ambiguities = [];
/** file -> Set of files it imports (subject-internal only) */
const edges = new Map();
/** file -> Set of files that import it */
const importers = new Map();

const allNodes = new Set([...subject, ...productRoots, ...devRoots]);
/** Every BARE specifier seen anywhere — the raw material for the dependency check below. */
const bareSpecs = new Set();
for (const f of allNodes) {
  const outs = new Set();
  let specs;
  try {
    specs = importsOf(f);
  } catch (e) {
    console.error(`orphan-check: could not read ${f}: ${e.message}`);
    process.exit(2);
  }
  for (const s of specs) {
    if (!s.startsWith(".") && !s.startsWith("/")) bareSpecs.add(s);
    const target = resolveImport(s, abs(f), ambiguities);
    if (!target || target === f) continue;
    outs.add(target);
    if (!importers.has(target)) importers.set(target, new Set());
    importers.get(target).add(f);
  }
  edges.set(f, outs);
}

function closure(roots) {
  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of edges.get(cur) ?? []) if (!seen.has(next)) stack.push(next);
  }
  return seen;
}

const productReach = closure(productRoots);
const devReach = closure(devRoots);

// ---------------------------------------------------------------------------
// Classify.
// ---------------------------------------------------------------------------

/**
 * A module with no runtime exports is erased by the compiler; it can be dead
 * weight but it cannot be a dead COMPONENT, and flagging it produces a
 * permanent false positive. Lifted from reachability.spec.ts, which learned it
 * on `features/chat/types.ts` — 170 lines, eight interfaces, zero values.
 *
 * The enumerate-every-form detail matters and is the reason this is not a
 * one-line regex: a first cut looking only for `export const|function|class`
 * read `export { Button, buttonVariants }` as "no runtime export" and quietly
 * dropped four real components out of the subject. A check that shrinks what it
 * measures is the most dangerous kind of green.
 *
 * IT IS NOT A REGEX ANY MORE -- FINISH.md P0-284.
 *
 * The enumeration in the comment above was correct and the SUBJECT it ran over
 * was not. A line-anchored `^\s*export\s+...` over raw file text reads a
 * sentence ABOUT code as code, and two positions were verified fooling it:
 *
 *   - a block comment whose continuation line has no leading star, so `^\s*`
 *     reaches the word `export` inside it;
 *   - a template literal holding a code sample.
 *
 * Both files are type-only; both read as runtime modules. The cost is the
 * `type-only: no runtime export to reach` skip, so a documented non-subject
 * becomes an undocumented orphan and the gate exits non-zero over a comment.
 * Same class as `p0-241`'s `<img>` gate matching a wrapped comment and as
 * P3-450's `toContain('srcDoc')` passing for `src={srcDoc}`.
 *
 * The rule now names the syntax it matches: an EXPORT STATEMENT in the parse.
 * Every form the regex enumerated is still counted, through the parser instead
 * of through characters, and `export namespace` bodies are walked so an
 * indented `export` inside one counts exactly as `^\s*` made it count.
 *
 * VERIFIED BEHAVIOUR-PRESERVING before it landed: 0 disagreements with the old
 * regex across all 594 modules in the subject.
 *
 * The predicate itself lives in scripts/lib/source-syntax.mjs with the rule it
 * came from and the adversarial fixture that proves it.
 */
function isTypeOnly(file) {
  let text;
  try {
    text = fs.readFileSync(abs(file), 'utf8');
  } catch {
    return false;
  }
  return isTypeOnlySource(file, text);
}

/**
 * FINISH.md P4-12 — why type-only is an excuse only when someone IMPORTS it.
 *
 * The rule above ('a module with no runtime exports cannot be a dead
 * component') is true and it opened a hole big enough to drive a whole
 * top-level directory through. `skipReason` ran BEFORE the reachability
 * verdict, so a type-only file entered neither the findings nor the exception
 * list: it was not a finding to fix and not an exception to justify. It was
 * invisible. `shared/` was exactly that — four type modules, zero importers
 * anywhere in the repo, a `@shared/*` alias in two configs that resolved to
 * nothing, and two of the four types re-declaring what
 * packages/shared/src/generated/api-types.ts generates from the OpenAPI spec.
 * The definition of done was fully satisfied with a dead directory in the tree.
 *
 * The distinction the original rule was reaching for is not 'does it emit
 * runtime code', it is 'does anything consume it'. A type module that some
 * file imports is consumed — the compiler erases the edge, that is all, and
 * flagging it is the permanent false positive the rule was written to avoid
 * (features/chat/types.ts: 170 lines, eight interfaces, real consumers).
 * A type module NOTHING imports is consumed by nothing. It is dead weight of
 * exactly the kind this script exists to find, and its erasure at runtime is
 * the reason it can rot for a year without anyone noticing.
 *
 * So: type-only WITH importers -> skipped, as before. Type-only with ZERO
 * importers -> a finding, reported in its own section so a human can tell it
 * apart from a dead component, and failing like any other undocumented orphan.
 */
function skipReason(f, importerCount) {
  if (f.endsWith('.d.ts')) return 'ambient types';
  if (TEST_FILE.test(f)) return 'test or story — it is a root, not a subject';
  if (f.includes('/locales/')) return 'i18n resource';
  if (f.includes('/generated/')) return 'generated';
  if (isTypeOnly(f)) {
    if (importerCount > 0) return 'type-only: no runtime export to reach';
    return null; // dead type module — fall through and be counted
  }
  return null;
}

const findings = [];
for (const f of [...subject].sort()) {
  const ins = [...(importers.get(f) ?? [])].sort();
  if (skipReason(f, ins.length)) continue;
  if (productReach.has(f)) continue;
  // A type module with zero importers is dead weight, not a dead component.
  // Same verdict, different word, because the fix is different: you delete a
  // dead type, you usually WIRE a dead component.
  const kind = isTypeOnly(f) ? 'dead-type' : devReach.has(f) ? 'dev-only' : 'orphan';
  findings.push({ file: f, kind, importers: ins });
}

/**
 * Contradiction check against the runtime crawl.
 *
 * qa-reports/reachability.json records every module the BROWSER loaded while
 * being driven. If this script calls one of those unreachable, this script is
 * wrong — a browser cannot load a module the product cannot reach. That is not
 * a hypothetical: the first working version of this file did not know that
 * `export … from './client.js'` names `client.ts`, so it failed to resolve
 * every package barrel and reported nine live `packages/network` modules as
 * ZERO-importer orphans. The runtime evidence is what caught it. Encoding the
 * comparison means the next resolver regression is a loud failure instead of a
 * plausible-looking list.
 *
 * Advisory when the report is absent — CI runs this check on every push and the
 * crawl only on demand — but fatal when it is present and disagrees.
 */
function crossCheck(unreachedFiles) {
  const p = path.join(ROOT, 'qa-reports', 'reachability.json');
  if (!existsFile(p)) return { ran: false, contradictions: [] };
  let loaded;
  try {
    loaded = new Set(JSON.parse(fs.readFileSync(p, 'utf8')).loaded ?? []);
  } catch {
    return { ran: false, contradictions: [] };
  }
  if (loaded.size === 0) return { ran: false, contradictions: [] };
  return { ran: true, contradictions: unreachedFiles.filter((f) => loaded.has(f)) };
}

const expected = new Map(EXPECTED_UNREACHED.map((e) => [e.file, e]));
const undocumented = findings.filter((x) => !expected.has(x.file));
const documentedButChanged = findings.filter(
  (x) => expected.has(x.file) && expected.get(x.file).kind !== x.kind,
);
const foundFiles = new Set(findings.map((x) => x.file));
const staleExceptions = [...expected.keys()].filter((f) => !foundFiles.has(f));
const cross = crossCheck([...foundFiles]);

// ---------------------------------------------------------------------------
// Dependency orphans (FINISH.md P4-19).
// ---------------------------------------------------------------------------

/**
 * The same defect, one level up: a DEPENDENCY nothing imports.
 *
 * P4-19 found `js-tiktoken` and `idb` sitting in `dependencies` with no
 * importer anywhere, left behind when the `token-counter` and `storage` workspaces
 * were deleted. Sweeping for the rest turned up eight more, including
 * `lucide-react` — which one of the files that would have used it declines to,
 * in as many words: "Icons (inline SVGs to avoid lucide dependency)".
 *
 * It belongs in THIS script rather than a new gate because it is the same
 * question the rest of the file asks — what is in the tree that nothing
 * reaches — and because a dead dependency is worse than a dead module: it is
 * downloaded on every install, it is in the lockfile, it is in the audit
 * surface, and unlike a dead module it is invisible to a reader of the source.
 *
 * SCOPE: `dependencies` only, not `devDependencies`. A dev dependency is
 * routinely invoked by name from a script or a config rather than imported
 * (eslint, prettier, playwright, electron-builder), so "nothing imports it"
 * carries no signal there. A runtime dependency that nothing imports is dead by
 * definition — with one exception, below.
 */

/**
 * Dependencies that are legitimately never imported by us.
 *
 * A peer dependency is declared by a package we DO use and must be installed by
 * the consumer; npm will not add it on our behalf. Nothing in this repo writes
 * `from "@tiptap/pm"`, and removing it breaks the editor at runtime.
 *
 * Checked, like every other exception list here: the run fails if an entry is
 * no longer a dependency at all, or if it has acquired a real importer.
 */
const EXPECTED_UNIMPORTED_DEPS = [
  {
    dep: '@tiptap/pm',
    why: 'declared peer dependency of @tiptap/react (^3.19.0); the consumer must install it, and the editor does not run without it',
  },
  {
    dep: '@floating-ui/dom',
    why: 'transitive runtime dependency of @tiptap/extension-bubble-menu and @tiptap/extension-floating-menu, pinned as a non-optional direct dependency in package.json (verified by scripts/__tests__/build-lockfile-and-floating-ui.test.ts) so npm ci and licences:gate always resolve its closure',
  },
];

/**
 * Files outside the module graph that may still legitimately import a runtime
 * dependency — build scripts and QA tooling. Scanned so that a dependency used
 * only by tooling is not reported as dead.
 */
const EXTRA_DEP_SCAN_DIRS = ['scripts', 'tools'];

function packageNameOf(spec) {
  if (spec.startsWith('node:') || spec.startsWith('.') || spec.startsWith('/')) return null;
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

for (const dir of EXTRA_DEP_SCAN_DIRS) {
  for (const file of walk(dir)) {
    if (!SOURCE_EXT.includes(path.extname(file))) continue;
    let specs;
    try {
      specs = importsOf(file);
    } catch {
      continue;
    }
    for (const spec of specs) if (!spec.startsWith('.') && !spec.startsWith('/')) bareSpecs.add(spec);
  }
}

// P3-362, second time: EXTRA_DEP_SCAN_DIRS walks trees the guard above had not
// reached yet, so re-ask. An oversized file in scripts/ or tools/ is skipped by
// walk() rather than crashing the run, and a skipped file this gate does not
// name is an unreported hole in the dependency sweep below.
{
  const msg = oversizeError('orphan-check', OVERSIZED);
  if (msg) {
    console.error(msg);
    process.exit(2);
  }
}

const importedPackages = new Set();
for (const spec of bareSpecs) {
  const name = packageNameOf(spec);
  if (name) importedPackages.add(name);
}

const declaredDeps = Object.keys(
  JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies ?? {},
);
const depExcuse = new Map(EXPECTED_UNIMPORTED_DEPS.map((e) => [e.dep, e.why]));

const unimportedDeps = declaredDeps.filter((d) => !importedPackages.has(d));
const undocumentedDeps = unimportedDeps.filter((d) => !depExcuse.has(d));
const staleDepExceptions = [...depExcuse.keys()].filter(
  (d) => !declaredDeps.includes(d) || importedPackages.has(d),
);

// ---------------------------------------------------------------------------
// Report.
// ---------------------------------------------------------------------------

const lines = [];
const say = (s = '') => lines.push(s);

say('# Orphan check: modules no product entry point can reach');
say('');
say(
  `${productRoots.length} product roots, ${devRoots.length} dev roots, ` +
    `${subject.size} files in subject, ${productReach.size} reachable from product.`,
);
say('');
say(`- **${undocumented.filter((x) => x.kind === 'orphan').length}** orphan (undocumented)`);
say(`- **${undocumented.filter((x) => x.kind === 'dev-only').length}** dev-only (undocumented)`);
say(`- **${undocumented.filter((x) => x.kind === 'dead-type').length}** dead type module (undocumented)`);
say(`- ${findings.length - undocumented.length} unreached on purpose`);
say('');

const deadTypes = undocumented.filter((x) => x.kind === 'dead-type');
const deadCode = undocumented.filter((x) => x.kind !== 'dead-type');

if (deadCode.length) {
  say('## Unreached and undocumented');
  say('');
  for (const x of deadCode) {
    const via = x.importers.length
      ? `imported only by ${x.importers.join(', ')}`
      : 'ZERO importers anywhere in the repo';
    say(`- [ ] **${x.file}** — ${x.kind}; ${via}`);
  }
  say('');
}

// Their own section, deliberately. These are erased by the compiler, so they
// never crash, never show up in a bundle diff, and never appear in the runtime
// crawl — the reader needs to know that the fix here is almost always DELETE,
// not WIRE, and that a cluster of them in one directory means that directory
// is dead.
if (deadTypes.length) {
  say('## Dead type modules (type-only, and nothing imports them)');
  say('');
  say('A type module with a consumer is fine — the compiler erases the edge, that is all.');
  say('These have no consumer at all. Delete them, or import them from the code that should');
  say('have been using them instead of re-declaring the same shapes.');
  say('');
  const byDir = new Map();
  for (const x of deadTypes) {
    const d = x.file.split('/').slice(0, -1).join('/');
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(x.file);
  }
  for (const [d, files] of [...byDir].sort()) {
    say('- ' + d + '/ — ' + files.length + ' dead type file(s): ' + files.map((f) => f.split('/').pop()).join(', '));
  }
  say('');
}

if (documentedButChanged.length) {
  say('## Documented, but the reason no longer matches');
  say('');
  for (const x of documentedButChanged) {
    say(`- **${x.file}** — listed as ${expected.get(x.file).kind}, now ${x.kind}`);
  }
  say('');
}

if (staleExceptions.length) {
  say('## Stale exceptions (now reachable, or gone)');
  say('');
  for (const f of staleExceptions) say(`- **${f}** — delete this entry from EXPECTED_UNREACHED`);
  say('');
}

if (findings.length - undocumented.length > 0) {
  say('## Unreached on purpose');
  say('');
  for (const x of findings) {
    if (!expected.has(x.file)) continue;
    say(`- **${x.file}** (${x.kind}) — ${expected.get(x.file).why}`);
  }
  say('');
}

say(
  cross.ran
    ? `Cross-checked against qa-reports/reachability.json: ${cross.contradictions.length} contradiction(s).`
    : 'Cross-check skipped: no qa-reports/reachability.json to compare against.',
);
say('');

if (cross.contradictions.length) {
  say('## CONTRADICTED BY THE RUNTIME CRAWL — this script is wrong');
  say('');
  say('The browser loaded these while the crawl drove the app, so a product path reaches');
  say('them and the resolver above missed the edge. Fix the resolver, not the app.');
  say('');
  for (const f of cross.contradictions) say(`- ${f}`);
  say('');
}

if (ambiguities.length) {
  say('## Ambiguous `@/` resolutions (both source trees have this file)');
  say('');
  say('tsconfig maps `@/*` to `./src/*` AND `./apps/desktop/src/*`. These specifiers');
  say('resolve in both; the first won. Two files with one import name is a hazard.');
  say('');
  for (const a of ambiguities) say(`- \`${a.spec}\` from ${a.from} -> ${a.candidates.join(' | ')}`);
  say('');
}

if (undocumentedDeps.length) {
  say('## Dependencies nothing imports');
  say('');
  say('Declared in `dependencies`, imported by no file in any source tree, and by no');
  say('build script. Downloaded on every install, present in the lockfile, part of the');
  say('audit surface, and invisible to anyone reading the code.');
  say('');
  for (const d of undocumentedDeps)
    say('- [ ] **' + d + '** — remove it, import it, or document it in EXPECTED_UNIMPORTED_DEPS');
  say('');
}

if (staleDepExceptions.length) {
  say('## Stale dependency exceptions');
  say('');
  for (const d of staleDepExceptions)
    say('- **' + d + '** — delete this entry from EXPECTED_UNIMPORTED_DEPS');
  say('');
}

if (unimportedDeps.length - undocumentedDeps.length > 0) {
  say('## Dependencies unimported on purpose');
  say('');
  for (const d of unimportedDeps) if (depExcuse.has(d)) say('- **' + d + '** — ' + depExcuse.get(d));
  say('');
}

const report = lines.join('\n');
const wantReport = process.argv.includes('--report');
if (wantReport) console.log(report);

const jsonAt = process.argv.indexOf('--json');
if (jsonAt !== -1 && process.argv[jsonAt + 1]) {
  const out = path.resolve(process.argv[jsonAt + 1]);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(
    out,
    JSON.stringify(
      { productRoots, findings, undocumented, staleExceptions, ambiguities, documentedButChanged },
      null,
      1,
    ),
  );
}

let failed = false;

if (cross.contradictions.length) {
  failed = true;
  if (!wantReport) console.log(report);
  console.error('');
  console.error(
    'orphan-check: the runtime crawl watched the browser load ' +
      `${cross.contradictions.length} module(s) this script called unreachable. This script is ` +
      'the one that is wrong — an import edge is not being resolved. Do not add exceptions.',
  );
}

if (undocumented.length) {
  failed = true;
  if (!wantReport) console.log(report);
  console.error('');
  console.error(
    `orphan-check: ${undocumented.length} module(s) that no product entry point can reach.`,
  );
  console.error('');
  console.error('This is the defect this codebase produces most: finished code with no way in.');
  console.error('Three ways out, in order of preference:');
  console.error('  1. WIRE IT — import it from something the app actually renders.');
  console.error('  2. DELETE IT — if nothing needs it, it is not an asset, it is a liability.');
  console.error('  3. DOCUMENT IT — add it to EXPECTED_UNREACHED in scripts/orphan-check.mjs');
  console.error('     with a reason and what would make it deletable. Exceptions are checked:');
  console.error('     the run fails again the day the reason stops being true.');
}

if (documentedButChanged.length) {
  failed = true;
  console.error('');
  console.error('orphan-check: an exception is documented for the wrong reason:');
  for (const x of documentedButChanged) {
    console.error(`  ${x.file}: listed as ${expected.get(x.file).kind}, is now ${x.kind}`);
  }
}

if (staleExceptions.length) {
  failed = true;
  console.error('');
  console.error('orphan-check: these are listed in EXPECTED_UNREACHED but are now reachable');
  console.error('(or deleted). A stale exception is a lie in the codebase — remove the entry:');
  for (const f of staleExceptions) console.error(`  ${f}`);
}

if (undocumentedDeps.length) {
  failed = true;
  if (!wantReport) console.log(report);
  console.error('');
  console.error(
    'orphan-check: ' + undocumentedDeps.length + ' runtime dependency/dependencies that nothing imports:',
  );
  for (const d of undocumentedDeps) console.error('  ' + d);
  console.error('');
  console.error('A dead dependency is worse than a dead module: it ships in every install and');
  console.error('nothing in the source says it is there. Remove it from package.json (npm will');
  console.error('update the lockfile), wire it up, or — if it is a peer dependency somebody else');
  console.error('needs — add it to EXPECTED_UNIMPORTED_DEPS with the reason.');
}

if (staleDepExceptions.length) {
  failed = true;
  console.error('');
  console.error('orphan-check: EXPECTED_UNIMPORTED_DEPS lists entries that are no longer true:');
  for (const d of staleDepExceptions) console.error('  ' + d);
}

if (!failed) {
  console.log(
    `orphan-check: clean — every one of ${subject.size} modules in the subject is reachable ` +
      `from a product entry point, or documented (${findings.length}).`,
  );
  printCoverageNote('orphan-check', [
    'A LAZY CHUNK BEHIND A TAB NOBODY CAN OPEN. Static reachability cannot see it; only the runtime\n'
      + 'crawl can, and the crawl covers apps/desktop/src alone. The two instruments are complements,\n'
      + 'not substitutes -- a green run here is not a green run there.',
    'A MODULE THAT IS REACHABLE TWICE. This gate asks whether each module can be reached, never\n'
      + 'whether a second module does the same job. A duplicate is MORE reachable, not less.',
    'DECLARATIONS. The unit here is the MODULE; a dead function inside a reached file is invisible\n'
      + '(that is wiring-gate\'s subject, and it too is a report for rules 4-6).',
  ]);
}

process.exit(failed ? 1 : 0);
