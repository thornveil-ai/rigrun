#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DANGLING-REFERENCE GATE — a message that names a document must name one that
// exists.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P0-153)
// ---------------------------------------------------------------------------
// go-server/cmd/serve/main.go told an operator whose audit chain had failed to
// start: "See docs/security.md". go-server/docs/ holds twelve files and none of
// them is security.md, and none ever was. The operator is already in the worst
// case the server has — it has refused to boot — and the one instruction it
// gives them costs a search before they conclude they are on their own.
//
// Two independent instances turned up in a single wave, from two different
// agents, which is what makes this a class rather than a typo. The cost of the
// defect is small and the cost of the gate is smaller: this is a string that
// either resolves or does not, and a machine can tell.
//
// ---------------------------------------------------------------------------
// WHAT IT CHECKS
// ---------------------------------------------------------------------------
//   RULE 1  Every relative link in a tracked Markdown file resolves to a file
//           or directory that exists.
//   RULE 2  Every `*.md` path named anywhere in tracked source -- Go, TS, JS,
//           YAML, Markdown -- resolves. This is the rule that catches
//           main.go:204, because "docs/security.md" inside a Go string literal
//           is a reference whether or not the compiler thinks so.
//   RULE 3  Every `npm run <script>` named in a tracked file resolves to a
//           script that exists in one of the package.json files it could mean.
//           A README that tells a newcomer to run a script that was renamed is
//           the same defect wearing different clothes.
//
// ---------------------------------------------------------------------------
// WHAT IT DOES NOT CHECK (FINISH.md P3-308)
// ---------------------------------------------------------------------------
//   - URLs. Reaching the network from a gate makes the build depend on somebody
//     else's uptime, and a 404 from a rate limiter is indistinguishable from a
//     dead link. Link rot is a different problem with a different answer (a
//     scheduled job, not a merge gate).
//   - Non-.md documents. RULE 2 matches `*.md` only, so a source file citing
//     `docs/architecture.pdf`, a `.yml` runbook or a directory that no longer
//     exists dangles silently.
//   - Whether the document says what the citing message claims it says. A
//     reference that resolves to the wrong file passes.
//   - Anything in the four counted skip buckets: binary containers, lockfiles
//     and ignore files, minified/vendored bundles, and generated files. Those
//     counts are PRINTED on every run, which is the part that used to be
//     missing -- an allowlist of thirteen extensions dropped `.ps1`, `.py`,
//     `.dart`, `Makefile`, `Dockerfile.production`, `NOTICE` and `CODEOWNERS`
//     before the counter, and the summary line still reported a sweep. Every
//     tracked file is now accounted for exactly once or the gate exits 2.
//
// Widening the sweep was not free of findings: it immediately reported four,
// all of them the gate's own false positives (a .gitignore PATTERN, and a
// vendored bundle citing its upstream repo's docs). Both are now excluded by a
// rule that says why, rather than by an extension list that said nothing.
//
// ---------------------------------------------------------------------------
// RESOLUTION, AND WHY IT IS DELIBERATELY GENEROUS
// ---------------------------------------------------------------------------
// This is a monorepo with three roots that all say "docs/": the repository
// root, go-server/ and rigrun-desktop/. A reference is resolved against the
// referring file's own directory, then its module root, then the repository
// root, and it passes if ANY of those exist. False positives are what kill a
// gate -- the first time someone has to add an exemption for a link that was
// fine, they stop trusting the rest of its output.
//
// Three exit codes:
//   0  checked, every reference resolves
//   1  checked, a reference does not
//   2  COULD NOT CHECK -- git refused, or the scan enumerated nothing
//
// Usage: node .github/scripts/check-dangling-refs.mjs [--report]
//   --report  also print what was scanned and every reference that resolved.

import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORT = process.argv.includes('--report');

// FINISH.md P3-308, same family as the contrast gate.
//
// This used to be an ALLOWLIST of thirteen extensions, skipped with a bare
// `continue` BEFORE the `scanned` counter. So `.ps1`, `.py`, `.dart`,
// `Makefile`, `Dockerfile.production`, `NOTICE` and `CODEOWNERS` were never
// read, and nothing in the output said so: the summary line reported "N tracked
// file(s)" for the files it had chosen to open and counted binary and
// deleted-in-worktree skips while counting this, the largest skip, not at all.
// A reader finished that line believing the tree had been swept.
//
// It is a DENYLIST now. Everything tracked is read unless it is a known binary
// container, and the NUL-byte sniff below still catches anything this list does
// not name -- so a new text file type joins the sweep by existing rather than
// by somebody remembering to add it. Both skip counts are printed.
const BINARY_EXT = /\.(png|jpe?g|gif|bmp|ico|svgz|webp|pdf|zip|gz|tgz|7z|xz|bz2|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|exe|dll|so|dylib|node|wasm|class|jar|bin|pptx?|docx?|xlsx?|db|sqlite3?|pyc|keystore|jks|p12|pfx|der|icns)$/i;

// Text, but not prose anybody reads for references: a base64 blob or a
// lockfile is megabytes of noise with no documents named in it.
//
// The ignore files are here for a different and sharper reason. An entry in
// .gitignore is a PATTERN FOR A FILE THAT MUST NOT EXIST. Reading one as a
// reference inverts the rule: widening the sweep reported
// `.gitignore:347 names rigrun-desktop/claude-ai-features.md, and no such file
// exists` -- which is the ignore working, not failing.
const NOT_PROSE =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock)$|\.b64$|(^|\/)\.(git|docker|npm|eslint|prettier|stylelint)ignore$/i;

// A minified or vendored bundle is one enormous line. Its references belong to
// whatever produced it, exactly like the GENERATED list below -- widening the
// sweep found design/agentic-build-interaction.html, a vendored editor bundle
// whose own error strings cite `design-editor/GAPS.md`, a document in the
// UPSTREAM tool's repository. Detected by shape rather than by path so the next
// vendored bundle does not need a new entry.
const MINIFIED_LINE = 5000;

// Extensions whose files are source we read for references but whose own
// *contents* are generated — a generated file's references are its generator's
// problem, and fixing them there is the only fix that survives.
const GENERATED = [
  'rigrun-desktop/packages/shared/src/generated/',
  'rigrun-desktop/eslint-baseline.json',
  'rigrun-desktop/i18n-baseline.json',
];

// ---------------------------------------------------------------------------
// Known-absent references, each with the reason it is allowed to dangle.
//
// An entry here is a promise that the reader is not being sent anywhere. Keep
// it short: this list is the gate's own escape hatch, and a long one means the
// rule has stopped being enforced.
// ---------------------------------------------------------------------------
const KNOWN_ABSENT = new Map([
  [
    'CHANGELOG.md',
    'release-notes generator output path, written at release time, not committed',
  ],
]);

// This gate's own header quotes the dangling reference it exists to catch, and
// a gate that fails on its own documentation is a gate nobody keeps.
const EXEMPT_FILES = new Set(['.github/scripts/check-dangling-refs.mjs']);

// Directories that are deliberately not in the repository. A reference into one
// of these is a FAILURE, not an exemption -- it is the exact defect, a public
// file pointing at a document a reader cannot obtain -- and it is listed here
// only so the message can say why rather than "does not exist".
const NOT_PUBLISHED = new Map([
  [
    '_private_docs/',
    'gitignored (.gitignore:293). A public source file citing it sends every reader\n' +
      '      to a document they cannot obtain. Summarise the relevant part in the comment,\n' +
      '      or move the document into docs/.',
  ],
  // 66A, FINISH.md P3-2369. Both of these are on disk on the maintainer's
  // machine and in no clone, which is the state that made the old message
  // ("and no such file exists") read as a lie to the one person able to check
  // it. Naming the reason is the whole value of this map.
  [
    'audit/',
    'gitignored (rigrun-desktop/.gitignore:98) AND entry 3 of\n' +
      '      check-private-material.mjs\'s KEEP-PRIVATE manifest, held there by FINISH.md\n' +
      '      P0-279. It cannot be published to make this reference resolve. The three\n' +
      '      FIRST-PARTY risk acceptances the product actually depends on were moved out\n' +
      '      to rigrun-desktop/docs/adr/0003-csp-risk-acceptances.md; cite that. An audit\n' +
      '      FINDING is cited by its identifier (HIGH-03, F-NET-01), never by a path.',
  ],
  [
    'go-server/docs/ARCHITECTURE.md',
    'gitignored (.gitignore:94) ON PURPOSE: it calls itself 0.3.0-wired, describes a\n' +
      '      Bubble Tea terminal UI as the product, and asserts "NIST 800-53 IL5" and\n' +
      '      "FIPS 140-2 validated cryptography" -- the unearned-accreditation class\n' +
      '      claims-gate.mjs exists to stop (FINISH.md P0-2370). It must not ship, so a\n' +
      '      message citing it has nowhere to send anyone.',
  ],
]);

const failures = [];
const resolved = [];
function fail(rule, file, line, ref, msg) {
  failures.push({ rule, file, line, ref, msg });
}

// -------------------------------------------------------------------- inputs
let files;
try {
  // `-c -o --exclude-standard` = tracked PLUS untracked-and-not-ignored, i.e.
  // exactly the set a clone of the merged result would contain. Not `ls-files`
  // alone: a document added in the same change is not in the index yet, and a
  // gate that calls it missing teaches people to add the doc in a separate
  // commit rather than to stop dangling the reference. Not the filesystem
  // either: that counts gitignored files the reader will never receive, which is
  // how _private_docs/ and the `docs/*` exclusion stayed invisible.
  files = execFileSync('git', ['ls-files', '-c', '-o', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split(/\r?\n/)
    .filter(Boolean);
} catch (err) {
  console.error(
    `[check:dangling-refs] COULD NOT CHECK: \`git ls-files\` failed.\n  ${err.message}`
  );
  process.exit(2);
}
if (files.length === 0) {
  console.error(
    '[check:dangling-refs] COULD NOT CHECK: `git ls-files` returned zero files.\n' +
      '  A scan that looked nowhere has not found the tree clean.'
  );
  process.exit(2);
}

// RESOLUTION IS AGAINST THE GIT INDEX, NOT THE FILESYSTEM, AND THAT IS THE
// WHOLE POINT.
//
// `existsSync` answers "is it on the machine running this gate", which on a
// maintainer's workstation is a different question from "can a reader of the
// repository open it". _private_docs/ is the case that makes the difference
// concrete: it is gitignored (.gitignore:264), it is present on the machine
// this was written on, and four public Go files cite documents inside it. An
// existsSync-based gate passes locally and fails in CI -- or worse, passes in
// both because the CI checkout happens to carry a build product -- while the
// reader it was meant to protect still has nowhere to go.
//
// So: a reference resolves if it names a TRACKED file, or a directory that
// contains one. Nothing else counts.
const tracked = new Set(files.map((f) => f.replace(/\\/g, '/')));
const trackedDirs = new Set();
for (const f of tracked) {
  const parts = f.split('/');
  for (let i = 1; i < parts.length; i++) trackedDirs.add(parts.slice(0, i).join('/'));
}

// npm scripts, per package.json, so RULE 3 can say which file it looked in.
const scriptSets = [];
for (const pj of files.filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes('node_modules'))) {
  try {
    const json = JSON.parse(readFileSync(join(repoRoot, pj), 'utf8'));
    scriptSets.push({ file: pj, scripts: new Set(Object.keys(json.scripts || {})) });
  } catch {
    // A package.json that does not parse is somebody else's gate.
  }
}
if (scriptSets.length === 0) {
  console.error(
    '[check:dangling-refs] COULD NOT CHECK: no parseable package.json found, so RULE 3\n' +
      '  has nothing to resolve `npm run` against.'
  );
  process.exit(2);
}

// ---------------------------------------------------------------- resolution
function moduleRootOf(rel) {
  if (rel.startsWith('go-server/')) return 'go-server';
  if (rel.startsWith('rigrun-desktop/')) return 'rigrun-desktop';
  return '';
}

// 66A, FINISH.md P3-2369. THE CANDIDATE LIST IS COMPUTED ONCE AND USED THREE
// TIMES -- to decide, to explain, and to name the not-published reason.
//
// The row that sent this lane said the gate "resolves a desktop-relative path
// against the repository root", and that is REFUTED: `moduleRootOf` already
// returns `rigrun-desktop`, and putting `rigrun-desktop/audit/V2_ELECTRON.md`
// into a scratch index makes all thirteen findings disappear, which is proof
// the module root is tried. The real defect was narrower and entirely in the
// MESSAGE: RULE 2 said "and no such file exists" about a 40,187-byte file
// sitting on the maintainer's disk, and named none of the three places it had
// looked. A reader who can see the file and is told it does not exist stops
// believing the rest of the output -- which is the cost the row described,
// arrived at by a different route than the row proposed.
//
// So the verdict is still index-only (see the block above; existsSync must
// never decide) and the EXPLANATION now says which paths were tried and which
// of them are present on this machine but absent from the repository.
function candidatesFor(fromRel, clean) {
  const bases = [
    posix.dirname(fromRel),
    moduleRootOf(fromRel),
    '', // repository root
  ];
  const out = [];
  for (const base of bases) {
    const candidate = posix.normalize(base ? `${base}/${clean}` : clean);
    if (candidate.startsWith('..')) continue;
    if (!out.includes(candidate)) out.push(candidate);
  }
  return out;
}

/** The reference minus anchor/query/trailing slash, or '' for a bare anchor. */
function cleanRef(ref) {
  return ref.split('#')[0].split('?')[0].trim().replace(/\/+$/, '');
}

/** Does `ref`, cited from `fromRel`, point at something that exists? */
function refResolves(fromRel, ref) {
  // Trailing slash stripped: `[the server](go-server/)` names a directory, and
  // "go-server/" is not a key in either the file set or the directory set.
  const clean = cleanRef(ref);
  if (!clean) return true; // a bare "#anchor" is an in-page link
  if (KNOWN_ABSENT.has(clean)) return true;

  for (const candidate of candidatesFor(fromRel, clean)) {
    if (tracked.has(candidate)) return true;
    if (trackedDirs.has(candidate)) return true;
  }
  return false;
}

/**
 * Why this reference dangles, resolved the way a READER of `fromRel` would
 * resolve it rather than against the raw string. `audit/V2_ELECTRON.md` cited
 * from `rigrun-desktop/` is `rigrun-desktop/audit/...`, and an entry keyed on
 * the raw text would either miss it or claim `docs/audit/` as well.
 */
function notPublishedReason(fromRel, ref) {
  const clean = cleanRef(ref);
  if (!clean) return null;
  for (const candidate of candidatesFor(fromRel, clean)) {
    for (const [prefix, why] of NOT_PUBLISHED) {
      if (candidate === prefix.replace(/\/$/, '') || candidate.startsWith(prefix)) return why;
    }
  }
  return null;
}

/**
 * The sentence that names WHERE the gate looked, and says plainly when a
 * candidate is on this disk and not in the repository. `existsSync` appears
 * here and nowhere else: it decides nothing, it only stops the gate telling a
 * maintainer that a file they can open does not exist.
 */
function whereItLooked(fromRel, ref) {
  const clean = cleanRef(ref);
  const lines = candidatesFor(fromRel, clean).map((c) => {
    if (existsSync(join(repoRoot, c))) {
      return `        ${c}  -- ON THIS DISK, but NOT in the repository, so a reader has no copy`;
    }
    return `        ${c}`;
  });
  return `Looked, as a reader of ${fromRel} would, at:\n${lines.join('\n')}`;
}

// -------------------------------------------------------------------- rules
const MD_LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

// A path ending in .md, WITH AT LEAST ONE DIRECTORY COMPONENT.
//
// The `/` is load-bearing and the scope is narrower because of it. A bare
// filename in prose is ambiguous in three directions at once: it may mean a
// file in whatever directory the reader is already in (`DEVREF.md` from inside
// go-server/), it may be a fragment a gate joins to a root at runtime
// (check-evidence.mjs builds `go-server/docs/` + basename), or it may be prose
// asserting that a file must NOT exist -- check-licence.mjs RULE 6 is entirely
// about one such filename staying absent, and naming it here would itself have
// tripped that rule, which is how this paragraph got shortened. Flagging all
// three produced 96 findings of which the great majority were correct code, and
// a gate with that signal-to-noise gets an exemption list instead of a fix.
//
// A path WITH a directory component is unambiguous: it is an instruction to
// look somewhere specific, and it either resolves or it wastes the reader's
// time. That is exactly the shape of the defect -- `docs/security.md` from
// go-server/cmd/serve/main.go:204 -- so the narrower rule still catches what
// P0-153 is about, and catches it without crying wolf.
// The `$` in the lookbehind keeps shell interpolation out: go-server/pentest/
// run-pentest.sh writes "$REPORT_DIR/SUMMARY.md", where the path is composed at
// runtime and no static checker can resolve it.
const MD_PATH = /(?<![\w./$-])((?:[\w.-]+\/)+[\w.-]+\.md)(?![\w.])/g;

// Format placeholders, not references: `docs/X.md` in a gate's help text, or
// anything carrying a template metacharacter.
const PLACEHOLDER = /[<>{}*$]|(^|\/)[A-Z]\.md$/;

// ---------------------------------------------------------------------------
// THE EXEMPTION, AND WHY IT LIVES IN THE FILE RATHER THAN IN THIS SCRIPT.
//
// Some references to absent files are correct prose. check-tls-floor.mjs lists
// the four mobile documents that LEFT with the P5-9 split precisely so their
// departure is recorded; check-nist-counts.mjs names two gitignored compliance
// documents and then explains that it walks the filesystem because of them;
// several files cite an internal design note for provenance. All of those name
// an absent file in order to SAY it is absent, which is the opposite of the
// defect.
//
// A central allowlist in this script would go stale the moment one of those
// files was edited, and would be invisible to the person editing it. So the
// exemption lives beside the prose, in the same file, and carries its reason --
// the same shape check-tls-floor.mjs already uses for its own exceptions
// (`tls-floor-exempt:`):
//
//     // ref-absent: _private_docs/DESIGN.md — internal note, not published
//
// Anywhere in the file. It exempts THAT PATH in THAT FILE and nothing else, so
// it cannot quietly widen. The reason is not decoration: a marker with a path
// and nothing after it exempts nothing, because an unexplained exception is
// indistinguishable from a forgotten one.
// `m` is load-bearing: without it `$` anchors to the end of the whole file and
// only the LAST marker in a file can ever match. That is the shape of a
// mutation test that passes vacuously, and it cost a debug cycle here.
const EXEMPT_MARKER = /ref-absent:\s*(\S+)[ \t]*(?:--|—|-|:)?[ \t]*(\S.*)$/gim;

/** @returns {Set<string>} the reference targets this file has excused, with reasons. */
function exemptedIn(text) {
  const out = new Set();
  EXEMPT_MARKER.lastIndex = 0;
  let m;
  while ((m = EXEMPT_MARKER.exec(text)) !== null) {
    const [, target, reason] = m;
    if (!reason || reason.trim().length < 4) continue; // no reason, no exemption
    out.add(target.replace(/[),.]+$/, ''));
    // `ref-absent: npm run foo — reason` exempts the script, not a path.
    const npm = /^npm$/i.test(target) ? reason.trim().split(/\s+/) : null;
    if (npm && npm[0] === 'run' && npm[1]) out.add(`npm run ${npm[1].replace(/[),.`]+$/, '')}`);
  }
  return out;
}
const NPM_RUN = /\bnpm run ([a-zA-Z][\w:-]*)/g;

let scanned = 0;
let skippedBinary = 0;
let skippedNotProse = 0;
let skippedMinified = 0;
let skippedExempt = 0;
let deleted = 0;

for (const rel of files) {
  // Every skip is COUNTED. The defect this replaced was a skip that reached
  // neither the counter nor the summary line, so the gate reported a sweep it
  // had not done.
  if (BINARY_EXT.test(rel)) {
    skippedBinary++;
    continue;
  }
  if (NOT_PROSE.test(rel)) {
    skippedNotProse++;
    continue;
  }
  if (EXEMPT_FILES.has(rel)) {
    skippedExempt++;
    continue;
  }
  if (GENERATED.some((g) => rel.startsWith(g))) {
    skippedExempt++;
    continue;
  }

  let buf;
  try {
    buf = readFileSync(join(repoRoot, rel));
  } catch (err) {
    if (err.code === 'ENOENT') {
      deleted++; // in the index, deleted in the working tree
      continue;
    }
    console.error(`[check:dangling-refs] COULD NOT CHECK: unreadable ${rel}: ${err.message}`);
    process.exit(2);
  }
  if (buf.subarray(0, 8192).includes(0)) {
    skippedBinary++;
    continue;
  }

  const text = buf.toString('utf8');
  if (text.split('\n').some((l) => l.length > MINIFIED_LINE)) {
    skippedMinified++;
    continue;
  }
  scanned++;

  const excused = exemptedIn(text);
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // RULE 1 — Markdown relative links.
    if (rel.endsWith('.md')) {
      MD_LINK.lastIndex = 0;
      let m;
      while ((m = MD_LINK.exec(line)) !== null) {
        const target = m[1];
        // ANY URI scheme, not just http/mailto. shared-test-fixtures/markdown/
        // xss-attempts.md is a deliberate corpus of javascript: and data: hrefs
        // for the sanitiser; they are payloads under test, not links to files.
        if (/^([a-z][a-z0-9+.-]*:|#|<)/i.test(target)) continue;
        if (excused.has(target) || refResolves(rel, target)) {
          resolved.push(`1 ${rel}:${i + 1} ${target}`);
          continue;
        }
        const why = notPublishedReason(rel, target);
        fail(
          1,
          rel,
          i + 1,
          target,
          why
            ? `links to ${target}, which is ${why}\n      ${whereItLooked(rel, target)}`
            : `links to ${target}, which is in no clone of this repository.\n` +
                `      ${whereItLooked(rel, target)}`
        );
      }
    }

    // RULE 2 — any *.md path named anywhere.
    MD_PATH.lastIndex = 0;
    let p;
    while ((p = MD_PATH.exec(line)) !== null) {
      const target = p[1];
      if (PLACEHOLDER.test(target)) continue;
      if (excused.has(target) || refResolves(rel, target)) {
        resolved.push(`2 ${rel}:${i + 1} ${target}`);
        continue;
      }
      const why = notPublishedReason(rel, target);
      fail(
        2,
        rel,
        i + 1,
        target,
        why
          ? `names ${target}, which is ${why}\n      ${whereItLooked(rel, target)}`
          : `names ${target}, which is in no clone of this repository. A message that sends a\n` +
              '      reader to a document they cannot open costs them a search before they\n' +
              '      conclude they are on their own.\n' +
              `      ${whereItLooked(rel, target)}`
      );
    }

    // RULE 3 — npm scripts named in prose, help text or error messages.
    NPM_RUN.lastIndex = 0;
    let s;
    while ((s = NPM_RUN.exec(line)) !== null) {
      const script = s[1];
      const owner = scriptSets.find((set) => set.scripts.has(script));
      if (owner || excused.has(`npm run ${script}`)) {
        resolved.push(`3 ${rel}:${i + 1} npm run ${script}`);
        continue;
      }
      fail(
        3,
        rel,
        i + 1,
        `npm run ${script}`,
        `tells the reader to run \`npm run ${script}\`, and no package.json defines it.\n` +
          `      Looked in: ${scriptSets.map((x) => x.file).join(', ')}`
      );
    }
  }
}

if (scanned === 0) {
  console.error(
    '[check:dangling-refs] COULD NOT CHECK: no scannable file matched. Either the tree\n' +
      '  is not a checkout or BINARY_EXT/NOT_PROSE have grown to swallow everything.\n' +
      '  Exit 2.'
  );
  process.exit(2);
}

// The count must equal the work. Every tracked file is accounted for exactly
// once: scanned, or one of the four named skips. If it does not add up, a path
// is being dropped somewhere that no line of output describes -- which is the
// defect class this gate was repaired for, and it must not report a result.
const accounted = scanned + skippedBinary + skippedNotProse + skippedMinified + skippedExempt + deleted;
if (accounted !== files.length) {
  console.error(
    `[check:dangling-refs] COULD NOT CHECK: ${files.length} tracked file(s) but only\n` +
      `  ${accounted} accounted for (${scanned} scanned, ${skippedBinary} binary,\n` +
      `  ${skippedNotProse} not-prose, ${skippedMinified} minified, ${skippedExempt} exempt,\n` +
      `  ${deleted} deleted).\n` +
      '  A file is being skipped by no rule that says so. Exit 2.'
  );
  process.exit(2);
}

const RULES =
  '  Rules:\n' +
  '    1. every relative link in a tracked Markdown file resolves\n' +
  '    2. every *.md path named in tracked source resolves (FINISH.md P0-153)\n' +
  '    3. every `npm run <script>` named anywhere is defined by a package.json\n';

if (failures.length) {
  console.error(`\n[check:dangling-refs] FAILED — ${failures.length} dangling reference(s)\n`);
  for (const f of failures) {
    console.error(`  RULE ${f.rule}: ${f.file}:${f.line}\n      ${f.msg}\n`);
  }
  console.error(RULES);
  process.exit(1);
}

console.log(
  `[check:dangling-refs] OK — ${resolved.length} reference(s) across ${scanned} tracked file(s) ` +
    `all resolve (of ${files.length} tracked: ${skippedBinary} binary, ${skippedNotProse} not-prose, ` +
    `${skippedMinified} minified/vendored, ` +
    `${skippedExempt} exempt/generated, ${deleted} deleted-in-worktree).`
);
if (REPORT) {
  console.log(RULES);
  for (const r of resolved) console.log('    ' + r);
}
