#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
//
// PACKAGING GATE — rigrun-desktop/electron-builder.yml must not reference
// anything that is not there, and must not ship anything that is not payload.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P5-17)
// ---------------------------------------------------------------------------
// electron-builder.yml used to carry three extraResources entries:
//
//     - from: "resources/backend/"   filter: ["**/*", "!*~", "!*.pre-*", "!.gitkeep"]
//     - from: "resources/ollama/"    filter: ["**/*"]
//     - from: "resources/pyros/"     filter: ["**/*"]
//
// `git ls-files` returned exactly two tracked files across the latter two: a
// README.txt each, no payload. `git log --all --diff-filter=A` over the names
// OllamaSetup.exe and pyros.exe returns nothing — neither binary has ever been
// committed, on any branch, ever. So every installer this repo has produced
// shipped two directories into the user's install tree whose entire contents
// were developer instructions ("Place pyros.exe here before running
// `npm run dist:win`", plus a source URL under a GitHub org that
// electron-builder.yml itself documents as non-existent).
//
// That was NOT a functional break — both runtime readers are guarded:
//   electron/main/pyros-process.ts:41   isPyrosBundled() -> fs.existsSync
//   electron/main/ipc/setup.ts:296      if (fs.existsSync(bundledPath)) ... else download
// so the app logged an explicit absent-branch and carried on. It was junk in a
// shipped product, and a permanent invitation to assume the payload was there.
//
// `resources/backend/` is the genuinely different case and the reason this
// script has an allowlist: the Go server IS a build product, so its source
// directory is legitimately payload-free in a fresh checkout. It has its own,
// stricter, dedicated gate — .github/scripts/check-backend-binary.mjs — which
// runs in the release lane after the Go build and before packaging.
//
// The rule this encodes: a directory may only be copied into the installer if
// it has a payload, or if it is a named build product with a gate of its own.
// "Ship it empty just in case" is how you get an installer with no server in it.
//
// ---------------------------------------------------------------------------
// RULE 3 exists because of a separate live finding, made while closing P5-17:
// electron-builder.yml sets
//     mac.icon:   public/icons/icon.icns
//     linux.icon: public/icons
// and rigrun-desktop/public/ contains exactly one file, favicon.svg. There is
// no public/icons directory and no .icns anywhere in the repo. The Windows lane
// points at resources/icon.ico, which exists — which is precisely why Windows
// is the only lane that has ever produced an installer. A missing icon is a
// packaging-time failure on a runner, i.e. discovered at release o'clock. This
// makes it a local, ten-millisecond failure instead.
//
// Usage: node .github/scripts/check-packaging.mjs
//   Exits non-zero on the first category of failure, printing every violation.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const desktopRoot = join(repoRoot, 'rigrun-desktop');
const configPath = join(desktopRoot, 'electron-builder.yml');

// Directories that are allowed to be payload-free because they are build
// products. Each MUST name the gate that covers it — an allowlist entry without
// a gate is just the bug with paperwork.
const BUILD_PRODUCT_DIRS = new Map([
  ['resources/backend', '.github/scripts/check-backend-binary.mjs (release lane, per-platform)'],
]);

// Files that are documentation for a developer, not payload for a user. If a
// directory contains only these, it has no payload.
const DOC_FILE = /^(README(\..*)?|\.gitkeep|\.gitignore|.*\.md|.*\.txt)$/i;

// Every electron-builder key whose value is a path into the desktop tree.
const ASSET_KEYS = new Set([
  // FINISH.md P0-158. `beforePack` and `afterPack` were NOT in this set, so
  // RULE 3 never verified that the scripts they name exist. They are the two
  // keys that matter most: they are the guards the release lane cannot skip.
  'beforePack',
  'afterPack',
  'afterSign',
  // FINISH.md P0-187. The signing-state gate. Here so RULE 3 confirms the script
  // it names exists, and RULE 5 confirms the config still names it.
  'afterAllArtifactBuild',
  'icon',
  'installerIcon',
  'uninstallerIcon',
  'installerHeader',
  'installerSidebar',
  'include',
  'entitlements',
  'entitlementsInherit',
  'license',
]);

// Doc files that must never reach a user's install directory. Every
// extraResources filter has to exclude these explicitly.
const REQUIRED_EXCLUSIONS = ['!.gitkeep', '!README.txt'];

const failures = [];
function fail(rule, msg) {
  failures.push({ rule, msg });
}

// THREE EXIT CODES, and the third is the one that matters.
//   0  checked, clean
//   1  checked, the config is wrong
//   2  COULD NOT CHECK
// A gate that cannot read its input has not told you the input is good; it has
// told you nothing. Reporting "nothing" as 0 is how a rule quietly stops being a
// rule while its green tick keeps appearing in the log. scripts/before-pack.js
// already throws on 2 as well as 1 for the licence gate, for the same reason.
const blocked = [];
function cannotCheck(rule, msg) {
  blocked.push({ rule, msg });
}

// ---------------------------------------------------------------------- parse
// Deliberately dependency-free: this gate runs in the release `verify` job,
// which does `setup-node` and nothing else — no npm ci, no js-yaml. A targeted
// scanner over a file we control beats a dependency we would have to install
// before we are allowed to say "do not build this".
if (!existsSync(configPath)) {
  // Exit 2: could not check. See the `blocked` comment above.
  console.error(`[check:packaging] COULD NOT CHECK: ${configPath} does not exist.`);
  process.exit(2);
}
const raw = readFileSync(configPath, 'utf8');
const lines = raw.split(/\r?\n/);

function unquote(v) {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

// --- extraResources entries
const entries = [];
let inExtra = false;
let current = null;
for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  if (/^extraResources:\s*$/.test(line)) {
    inExtra = true;
    continue;
  }
  if (inExtra) {
    // A non-indented, non-blank, non-comment line ends the block.
    if (line.trim() !== '' && !line.startsWith(' ') && !line.trim().startsWith('#')) {
      inExtra = false;
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const fromM = line.match(/^\s*-\s*from:\s*(.+?)\s*$/);
    if (fromM) {
      if (current) entries.push(current);
      current = { from: unquote(fromM[1]), to: null, filter: null, line: i + 1 };
      continue;
    }
    const toM = line.match(/^\s*to:\s*(.+?)\s*$/);
    if (toM && current) current.to = unquote(toM[1]);
    const filterM = line.match(/^\s*filter:\s*\[(.*)\]\s*$/);
    if (filterM && current) {
      current.filter = filterM[1]
        .split(',')
        .map((s) => unquote(s))
        .filter((s) => s !== '');
    }
  }
}
if (current) entries.push(current);

if (entries.length === 0) {
  console.error(
    '[check:packaging] FATAL: parsed zero extraResources entries from electron-builder.yml.\n' +
      '  Either the block was removed (then delete this gate deliberately, do not let it\n' +
      '  silently pass) or the file format changed and this scanner is now blind.'
  );
  // Exit 2, not 1: a scanner that parsed nothing has not found the config clean.
  process.exit(2);
}

// --- asset paths
const assets = [];
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/^\s*([A-Za-z][A-Za-z0-9]*):\s*([^\s#].*?)\s*$/);
  if (!m) continue;
  const [, key, valRaw] = m;
  if (!ASSET_KEYS.has(key)) continue;
  const val = unquote(valRaw);
  // Skip inline structures and anything that is plainly not a path.
  if (val.startsWith('[') || val.startsWith('{') || val === '' || /^(true|false|\d+)$/.test(val)) {
    continue;
  }
  assets.push({ key, path: val, line: i + 1 });
}

// ------------------------------------------------- RULE 1: payload or nothing
for (const e of entries) {
  const rel = posix.normalize(e.from.replace(/\\/g, '/')).replace(/\/+$/, '');
  const abs = join(desktopRoot, rel);

  if (!existsSync(abs)) {
    fail(
      1,
      `electron-builder.yml:${e.line} copies "${e.from}" but rigrun-desktop/${rel} does not exist.\n` +
        `      Packaging would either fail on the runner or silently produce an empty "${e.to}".`
    );
    continue;
  }

  const files = readdirSync(abs).filter((f) => {
    try {
      return statSync(join(abs, f)).isFile();
    } catch {
      return false;
    }
  });
  const payload = files.filter((f) => !DOC_FILE.test(f));

  if (payload.length === 0) {
    const gate = BUILD_PRODUCT_DIRS.get(rel);
    if (gate) {
      console.log(
        `  RULE 1  ok   ${rel} — payload-free build product, covered by\n` + `                 ${gate}`
      );
    } else {
      fail(
        1,
        `electron-builder.yml:${e.line} copies "${e.from}" into the installer as "${e.to}",\n` +
          `      but rigrun-desktop/${rel} contains no payload — only ${
            files.length ? files.map((f) => `"${f}"` ).join(', ') : '(nothing)'
          }.\n` +
          `      This is FINISH.md P5-17 exactly: a directory shipped to every user whose\n` +
          `      entire contents are developer instructions. Either populate it and add it\n` +
          `      to BUILD_PRODUCT_DIRS in this script WITH the gate that guarantees the\n` +
          `      payload, or stop copying it. Do not ship it empty "just in case".`
      );
    }
  } else {
    console.log(`  RULE 1  ok   ${rel} — ${payload.length} payload file(s)`);
  }
}

// ----------------------------------------- RULE 2: no developer docs shipped
//
// The rule is "no README.txt and no .gitkeep reaches a user's install
// directory". TWO filter shapes satisfy it, and only one of them was recognised
// before FINISH.md P3-241:
//
//   EXCLUDE LIST   filter: ["**/*", "!.gitkeep", "!README.txt", ...]
//                  A wildcard include admits everything, so the doc names have
//                  to be subtracted back out by name. resources/backend/ uses
//                  this shape because it genuinely needs "whatever is in here"
//                  semantics for a build product whose contents are not known
//                  when this file is written.
//
//   ALLOWLIST      filter: ["test-prompts.json"]
//                  No wildcard include at all. The only file that CAN ship is
//                  the one named. README.txt and .gitkeep are not excluded —
//                  they are unreachable, which is strictly STRONGER than being
//                  excluded, because it keeps holding for every file anyone
//                  adds to that directory later without touching this filter.
//
// Demanding the "!.gitkeep", "!README.txt" incantation from an allowlist filter
// would be cargo cult: it tests for the SHAPE of the old fix instead of the
// PROPERTY the fix exists to guarantee. So the question asked here is the real
// one — can this filter match a developer doc? — and the explicit exclusions
// are required only when the answer is yes.
//
// filterCanMatch is deliberately CONSERVATIVE. Where electron-builder's matcher
// semantics are ambiguous (notably whether `*` matches a leading dot, which
// differs between minimatch defaults and electron-builder's `dot: true` usage),
// it takes the PERMISSIVE reading, so an uncertain filter counts as able to
// match and has to prove itself with explicit exclusions. Being wrong in that
// direction costs two strings of YAML. Being wrong in the other direction ships
// the file.

// Minimatch-ish glob -> RegExp, over a POSIX relative path inside the `from:`
// directory.
function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          // `**/` spans zero or more directory levels.
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  return new RegExp(`^${out}$`);
}

// The forbidden names, at the directory root and nested, because an
// extraResources `from:` is copied recursively.
const DOC_PROBES = [];
for (const name of REQUIRED_EXCLUSIONS.map((x) => x.replace(/^!/, ''))) {
  DOC_PROBES.push(name, `sub/${name}`, `sub/deeper/${name}`);
}

// Returns the first probe path some non-negated pattern admits, or null if the
// filter cannot reach a developer doc at all.
function filterCanMatch(filter) {
  const includes = filter.filter((p) => !p.startsWith('!'));
  for (const pat of includes) {
    const re = globToRegExp(pat);
    for (const probe of DOC_PROBES) {
      if (re.test(probe)) return probe;
    }
  }
  return null;
}

for (const e of entries) {
  const rel = posix.normalize(e.from.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (e.filter === null) {
    fail(
      2,
      `electron-builder.yml:${e.line} copies "${e.from}" with no filter, so every file in it\n` +
        `      ships — including README.txt and .gitkeep, which are notes to a developer.\n` +
        `      Add filter: ["**/*", ${REQUIRED_EXCLUSIONS.map((x) => `"${x}"`).join(', ')}],\n` +
        `      or name the exact file(s) this entry exists to ship: filter: ["thing.json"].`
    );
    continue;
  }

  const reachable = filterCanMatch(e.filter);
  if (!reachable) {
    console.log(
      `  RULE 2  ok   ${rel} — allowlist filter [${e.filter
        .map((x) => `"${x}"`)
        .join(', ')}] cannot match a developer doc at any depth`
    );
    continue;
  }

  const missing = REQUIRED_EXCLUSIONS.filter((x) => !e.filter.includes(x));
  if (missing.length) {
    fail(
      2,
      `electron-builder.yml:${e.line} — filter for "${e.from}" does not exclude ${missing.join(', ')}.\n` +
        `      Those are developer docs; they would be installed into the user's app directory.\n` +
        `      Current filter: [${e.filter.map((x) => `"${x}"`).join(', ')}]\n` +
        `      A wildcard include in it matches "${reachable}", so the names have to be\n` +
        `      subtracted explicitly. (A filter that names only real payload files needs no\n` +
        `      exclusions — see filterCanMatch above.)`
    );
  } else {
    console.log(`  RULE 2  ok   ${rel} — filter excludes ${REQUIRED_EXCLUSIONS.join(' ')}`);
  }
}

// --------------------------------------- RULE 3: referenced assets must exist
for (const a of assets) {
  const abs = join(desktopRoot, a.path);
  if (existsSync(abs)) {
    console.log(`  RULE 3  ok   ${a.key}: ${a.path}`);
  } else {
    fail(
      3,
      `electron-builder.yml:${a.line} — ${a.key}: ${a.path}\n` +
        `      rigrun-desktop/${a.path} does not exist. electron-builder resolves this at\n` +
        `      package time, on a release runner, for one platform only — so a missing asset\n` +
        `      is a red release rather than a red pull request unless something checks here.`
    );
  }
}

// -------------------------- RULE 4: exe-relative backend payload is packaged
//
// FINISH.md P3-241(a), AS A CLASS RATHER THAN AS A FILE.
//
// The Go server resolves some of its runtime inputs relative to its OWN
// executable, because that is the only path it can know inside an installed
// app. electron-builder puts that executable at resources/backend/, so anything
// it looks for beside itself has to be copied to resources/backend/<same path>.
// Exactly one directory was ever copied there, so the first file of this class
// to be added — tests/model-quality/test-prompts.json — was silently missing
// from every installer this repo has produced. The failure was a one-line
// warning in a log nobody reads on a user's machine:
//
//   Warning: evaluator unavailable: read prompts: open
//   ...\resources\backend\tests\model-quality\test-prompts.json:
//   The system cannot find the path specified.
//
// and the Elite evaluator was permanently nil. Adding the missing extraResources
// entry fixes that ONE file. This rule is what makes the SECOND one impossible:
// it reads the Go source, finds every path the server resolves against
// filepath.Dir(<executable>), and requires each to be either packaged or
// explicitly adjudicated below.
//
// Scope, stated honestly: this scans for the literal `filepath.Join(
// filepath.Dir(exe...), "a", "b")` shape. A path assembled some other way —
// string concatenation, a variable holding the directory, os.DirFS — is NOT
// caught. That is why a site whose arguments are not all string literals is
// reported as COULD-NOT-CHECK (exit 2) rather than passed: a scanner that has
// gone half-blind must say so, not return green.
const GO_ROOT = join(repoRoot, 'go-server');

// The shared manifest. rigrun-desktop/scripts/after-pack.js reads the SAME file
// and checks the packed artefact against it, so "the config says it ships" and
// "the installer contains it" cannot drift apart.
const PAYLOAD_MANIFEST = join(desktopRoot, 'scripts', 'backend-payload.json');
let manifestPacked = new Set();
try {
  const parsed = JSON.parse(readFileSync(PAYLOAD_MANIFEST, 'utf8'));
  if (!Array.isArray(parsed.files)) throw new Error('`files` is not an array');
  manifestPacked = new Set(parsed.files.map((f) => f.packedPath));
} catch (err) {
  cannotCheck(
    4,
    `could not read the backend payload manifest.\n` +
      `      ${PAYLOAD_MANIFEST}\n` +
      `      ${err.message}\n` +
      '      RULE 4 cross-checks the Go source against that manifest, and after-pack.js\n' +
      '      checks the packed installer against it. With the manifest unreadable neither\n' +
      '      check means anything.'
  );
}

// Exe-relative paths that are deliberately NOT packaged. Every entry needs a
// reason, because an allowlist without one is the bug with paperwork.
const KNOWN_UNSHIPPED = new Map([
  [
    'data/test-prompts.json',
    'alternative candidate for the SAME corpus in the same lookup list — ' +
      'tests/model-quality/test-prompts.json is the one that ships, and the loop ' +
      'in cmd/serve/main.go stops at the first candidate that stats.',
  ],
]);

function listGoFiles(dir, acc = []) {
  let ents;
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const ent of ents) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'vendor' || ent.name === 'testdata' || ent.name === '.git') continue;
      listGoFiles(p, acc);
    } else if (ent.name.endsWith('.go') && !ent.name.endsWith('_test.go')) {
      acc.push(p);
    }
  }
  return acc;
}

// Does an extraResources entry actually deliver `destPath` (relative to the
// packaged resources/ directory) from a file that exists on disk today?
function isPackagedAt(destPath) {
  for (const e of entries) {
    const to = posix.normalize(e.to ? e.to.replace(/\\/g, '/') : '').replace(/\/+$/, '');
    if (!to || !destPath.startsWith(`${to}/`)) continue;
    const sub = destPath.slice(to.length + 1);

    const fromRel = posix.normalize(e.from.replace(/\\/g, '/')).replace(/\/+$/, '');
    if (!existsSync(join(desktopRoot, fromRel, sub))) continue;

    if (e.filter === null) return { entry: e, sub, fromRel };
    const includes = e.filter.filter((p) => !p.startsWith('!'));
    const excludes = e.filter.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
    const included = includes.some((p) => globToRegExp(p).test(sub));
    const excluded = excludes.some((p) => globToRegExp(p).test(sub));
    if (included && !excluded) return { entry: e, sub, fromRel };
  }
  return null;
}

const goFiles = listGoFiles(GO_ROOT);
if (goFiles.length === 0) {
  cannotCheck(
    4,
    `no .go files found under ${GO_ROOT}.\n` +
      '      RULE 4 scans the Go server for paths it resolves beside its own executable.\n' +
      '      With nothing to scan it has proven nothing, so this is exit 2 (could not\n' +
      '      check), not a pass. If go-server/ genuinely moved, update GO_ROOT.'
  );
}

// filepath.Join(filepath.Dir(<something exe-ish>), <args...>)
const JOIN_RE =
  /filepath\.Join\(\s*filepath\.Dir\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*,([^()]*)\)/g;
const STRING_ARG_RE = /"((?:[^"\\]|\\.)*)"/g;

const exeRelative = new Map(); // relPath -> "file:line"
let sitesSeen = 0;

for (const file of goFiles) {
  let src;
  try {
    src = readFileSync(file, 'utf8');
  } catch (err) {
    cannotCheck(4, `could not read ${file}: ${err.message}`);
    continue;
  }
  JOIN_RE.lastIndex = 0;
  let m;
  while ((m = JOIN_RE.exec(src)) !== null) {
    const ident = m[1];
    if (!/exe|exec/i.test(ident)) continue;
    sitesSeen++;

    const argsRaw = m[2];
    const where = `${file.slice(repoRoot.length + 1).replace(/\\/g, '/')}:${
      src.slice(0, m.index).split('\n').length
    }`;

    // Every argument must be a string literal, or we cannot resolve the path.
    const stripped = argsRaw.replace(STRING_ARG_RE, '').replace(/[\s,]/g, '');
    if (stripped !== '') {
      cannotCheck(
        4,
        `${where} resolves a path against filepath.Dir(${ident}) whose arguments are not\n` +
          `      all string literals: filepath.Join(filepath.Dir(${ident}), ${argsRaw.trim()})\n` +
          '      This scanner cannot tell what file that is, so it cannot tell whether the\n' +
          '      installer ships it. Either make the path literal, or add it to\n' +
          '      KNOWN_UNSHIPPED in this script with the reason it needs no packaging.'
      );
      continue;
    }

    const parts = [];
    STRING_ARG_RE.lastIndex = 0;
    let s;
    while ((s = STRING_ARG_RE.exec(argsRaw)) !== null) parts.push(s[1]);
    if (parts.length === 0) continue;

    const rel = posix.normalize(parts.join('/'));
    if (!exeRelative.has(rel)) exeRelative.set(rel, where);
  }
}

if (goFiles.length > 0 && sitesSeen === 0) {
  cannotCheck(
    4,
    `scanned ${goFiles.length} .go files and found ZERO filepath.Join(filepath.Dir(exe...))\n` +
      '      sites. cmd/serve/main.go had one when this rule was written, so either it was\n' +
      '      refactored into a shape this scanner does not recognise, or the scanner is now\n' +
      '      blind. Both are exit 2. Fix the pattern rather than deleting the rule.'
  );
}

for (const [rel, where] of [...exeRelative.entries()].sort()) {
  const reason = KNOWN_UNSHIPPED.get(rel);
  if (reason) {
    console.log(`  RULE 4  ok   ${rel} — not packaged, adjudicated: ${reason.split(' —')[0]}`);
    continue;
  }
  const dest = `backend/${rel}`;
  const hit = isPackagedAt(dest);
  if (hit) {
    if (!manifestPacked.has(dest)) {
      fail(
        4,
        `${where} reads "${rel}" beside the executable and electron-builder.yml DOES copy\n` +
          `      it to resources/${dest} — but it is missing from\n` +
          `      rigrun-desktop/scripts/backend-payload.json.\n` +
          '      That manifest is what after-pack.js uses to verify the file physically\n' +
          '      landed in the installer. A payload listed only in the YAML is checked at\n' +
          '      config level and never confirmed in the artefact, which is the exact gap\n' +
          // Named by its HEADING, not by a line number. `release.yml:503` is what
          // this said, and a workflow edit two rows away moved that line onto an
          // unrelated comment — a gate's advice pointing at the wrong thing is the
          // same class of defect as a gate checking the wrong thing.
          '      release.yml\'s "NO BACKEND IN THE PACKAGE" note describes for the backend\n' +
          '      binary. Add:\n' +
          `          { "packedPath": "${dest}",\n` +
          `            "sourcePath": "${hit.fromRel}/${hit.sub}",\n` +
          '            "why": "<what breaks without it>" }'
      );
    } else {
      console.log(
        `  RULE 4  ok   ${rel} — shipped to resources/${dest}\n` +
          `                 from rigrun-desktop/${hit.fromRel}/${hit.sub} (${where}),\n` +
          '                 and verified in the packed artefact by scripts/after-pack.js'
      );
    }
  } else {
    fail(
      4,
      `${where} makes the backend read\n` +
        `          filepath.Join(filepath.Dir(exe), "${rel.split('/').join('", "')}")\n` +
        `      In an installed build filepath.Dir(exe) is resources/backend, so that file has\n` +
        `      to arrive at resources/${dest} — and no extraResources entry in\n` +
        `      electron-builder.yml puts it there.\n\n` +
        `      This is FINISH.md P3-241 repeating. The symptom is NOT a crash: the server\n` +
        `      logs one warning and disables the feature, so the installer builds, installs\n` +
        `      and runs, and the capability is simply never available to anyone.\n\n` +
        `      Fix by adding:\n` +
        `          - from: "<dir containing it>/"\n` +
        `            to: "backend/${posix.dirname(dest.slice('backend/'.length)) === '.' ? '' : posix.dirname(rel)}"\n` +
        `            filter: ["${posix.basename(rel)}"]\n` +
        `      or, if it genuinely should not ship, add "${rel}" to KNOWN_UNSHIPPED in this\n` +
        `      script with the reason.`
    );
  }
}

// --------------------- RULE 5: the guards the release lane cannot route around
//
// FINISH.md P0-158, AS A CLASS.
//
// .github/workflows/release.yml packages with a bare
//     npx electron-builder --"$TARGET" --publish never
// and never runs `npm run dist:win`. Every guard wired as an npm script is
// therefore enforced everywhere EXCEPT the lane that builds what users download.
//
// The response to that (37.5A, P0-121) was to move the guards into
// electron-builder's own hooks, which no invocation can bypass. That works, and
// it created a new hole of exactly the same shape: the ONLY thing asserting that
// electron-builder.yml still NAMES those hooks lived inside
// scripts/generate-third-party-notices.mjs -- a script that runs from the
// beforePack hook, or from `npm run licences:gate`, which no workflow runs. So
// deleting two lines from electron-builder.yml deleted the guards AND the thing
// that would have noticed.
//
// `afterSign` had the same gap from the other side: check-mac-signing.mjs RULE 4
// verifies scripts/notarize.js exists and can refuse, but nothing verified the
// config still points at it.
//
// This rule closes all three from a gate that runs in BOTH .github/workflows/
// ci.yml (pull requests) and release.yml (the `verify` job) -- i.e. from OUTSIDE
// the packaging run it is protecting, which is the property the hooks themselves
// cannot have.
//
// It checks three things per hook, and the last has the teeth: the hook must be
// DECLARED, must name the script this repo expects, and that script must be able
// to THROW. electron-builder ignores a hook's return value; throwing is the only
// way a hook stops a pack. A hook that logs and returns is indistinguishable from
// no hook at all -- the same argument check-mac-signing.mjs RULE 4 already makes
// about notarize.js's refuse branch.
const REQUIRED_HOOKS = new Map([
  [
    'beforePack',
    {
      script: 'scripts/before-pack.js',
      guards: 'the third-party licence gate (MIT/BSD/Apache attribution in the installer)',
    },
  ],
  [
    'afterPack',
    {
      script: 'scripts/after-pack.js',
      guards:
        'every ARTEFACT check: third-party notices, LICENSE/NOTICE, the bundled Go\n' +
        '      server, the renderer, the asar budget and the main-process require graph',
    },
  ],
  [
    'afterSign',
    {
      script: 'scripts/notarize.js',
      guards: 'macOS notarization, which refuses rather than skipping (FINISH.md P0-110)',
    },
  ],
  [
    // FINISH.md P0-187. The build printed "signing with signtool.exe" four times
    // and produced three files Get-AuthenticodeSignature calls NotSigned.
    //
    // This entry is why that repair cannot quietly evaporate. The hook cannot
    // assert that it is wired -- a gate that is never called says nothing,
    // including nothing about its own absence -- and this rule runs in ci.yml
    // and in release.yml's `verify` job, from OUTSIDE the packaging run.
    //
    // The hook KEY matters as much as the script. afterPack runs BEFORE signing
    // (platformPackager.js:246 vs :256) and afterSign runs ONLY IF signing
    // happened (platformPackager.js:333), so moving this script to either key
    // would switch the gate off while leaving every line of it in place.
    'afterAllArtifactBuild',
    {
      script: 'scripts/after-all-artifact-build.js',
      guards:
        'the Windows signing-state gate: the build states whether it produced signed\n' +
        '      or unsigned artefacts, and refuses when the files disagree with that claim\n' +
        '      in either direction (FINISH.md P0-187)',
    },
  ],
]);

for (const [key, spec] of REQUIRED_HOOKS) {
  const declared = assets.find((a) => a.key === key);
  if (!declared) {
    fail(
      5,
      `electron-builder.yml does not declare "${key}:".\n` +
        `      Expected: ${key}: ${spec.script}\n` +
        `      That hook is what enforces ${spec.guards}.\n\n` +
        '      This is the FINISH.md P0-158 class. release.yml runs a bare\n' +
        '      `npx electron-builder` and never executes dist:win, so an npm script cannot\n' +
        '      stand in for it. Without the hook line the guard does not run on the lane\n' +
        '      that builds what users download, and the build still reports success.'
    );
    continue;
  }
  if (declared.path !== spec.script) {
    fail(
      5,
      `electron-builder.yml:${declared.line} -- ${key}: ${declared.path}\n` +
        `      Expected ${spec.script}. If the hook genuinely moved, update this rule in the\n` +
        '      same commit, so the config and the gate cannot drift apart silently.'
    );
    continue;
  }

  const abs = join(desktopRoot, spec.script);
  // RULE 3 already reports a missing file for this key; do not double-report it.
  if (!existsSync(abs)) continue;

  let src;
  try {
    src = readFileSync(abs, 'utf8');
  } catch (err) {
    cannotCheck(5, `could not read rigrun-desktop/${spec.script}: ${err.message}`);
    continue;
  }
  if (!/throw new Error/.test(src)) {
    fail(
      5,
      `rigrun-desktop/${spec.script} contains no throw, so the ${key} hook cannot refuse\n` +
        '      a build. electron-builder ignores a hook\'s return value; throwing is the only\n' +
        '      way a hook stops a pack. A hook that warns and returns is a hook that is not\n' +
        '      there, with a green tick in the log where the refusal should be.'
    );
    continue;
  }
  console.log(`  RULE 5  ok   ${key}: ${spec.script} -- declared, and can refuse`);
}

// ------- RULE 6: the local dist:<os> backend build covers every arch shipped
//
// FINISH.md [[P3-174]], found by 33D and latent for eleven waves because the
// mac leg is out of the release matrix ([[P0-119]]).
//
// `npm run dist:mac` ran `build:backend:mac`, which built `GOOS=darwin
// GOARCH=arm64` and NOTHING ELSE, while electron-builder.yml emits a dmg for
// BOTH x64 and arm64 out of one `resources/backend/`. So a hand-run
// `npm run dist:mac` produced an Intel dmg containing an Apple-silicon-only
// server: an artefact that installs, launches, and then cannot start its own
// backend. `.github/workflows/release.yml` gets this right with `lipo`; the
// npm script did not, and nothing compared the two.
//
// The general shape, and why this is a RULE rather than a one-line repair: the
// arch list lives in electron-builder.yml and the compiler invocation lives in
// package.json, and there was no reader of both. One file was edited, the other
// was not, and every gate stayed green.
//
// WHAT THIS DOES NOT CHECK, said here so a pass is not read as more than it is:
// it reads the SCRIPT TEXT, not a produced binary. It cannot tell you that
// `lipo` ran, or that a fat binary really carries both slices -- only that the
// invocation names every arch the config ships and joins them. The release
// lane's own `lipo -info` is the arm that sees the artefact, and
// check-backend-binary.mjs is the one that sees it per platform.
const GOARCH_FOR = new Map([['x64', 'amd64'], ['arm64', 'arm64'], ['ia32', '386']]);

// Per-platform: the electron-builder key, and the npm script that must feed it.
const PLATFORM_SCRIPTS = new Map([
  ['win', 'build:backend:win'],
  ['mac', 'build:backend:mac'],
  ['linux', 'build:backend:linux'],
]);

const pkgPath = join(desktopRoot, 'package.json');
let pkgScripts = null;
if (!existsSync(pkgPath)) {
  cannotCheck(6, 'rigrun-desktop/package.json does not exist, so no dist script could be read.');
} else {
  try {
    pkgScripts = JSON.parse(readFileSync(pkgPath, 'utf8')).scripts ?? {};
  } catch (err) {
    cannotCheck(6, `rigrun-desktop/package.json did not parse: ${err.message}`);
  }
}

// Arch lists, scanned the same targeted way the rest of this file scans: find
// the platform key at column 0, then collect `arch: [...]` until the next
// column-0 key.
function archesFor(platform) {
  const start = lines.findIndex((l) => l === `${platform}:`);
  if (start < 0) return null;
  const out = new Set();
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== '' && !l.startsWith(' ') && !l.trim().startsWith('#')) break;
    const m = l.match(/^\s*arch:\s*\[(.*)\]\s*$/);
    if (m) for (const a of m[1].split(',')) { const v = unquote(a); if (v) out.add(v); }
  }
  return out;
}

if (pkgScripts) {
  for (const [platform, scriptName] of PLATFORM_SCRIPTS) {
    const arches = archesFor(platform);
    if (arches === null) continue; // platform not configured; nothing to compare
    if (arches.size === 0) {
      cannotCheck(
        6,
        `electron-builder.yml declares a ${platform}: block but this scanner found no\n` +
          `      arch: [...] line under it, so RULE 6 compared nothing for ${platform}.`
      );
      continue;
    }
    const script = pkgScripts[scriptName];
    if (typeof script !== 'string') {
      fail(
        6,
        `electron-builder.yml ships ${platform} for [${[...arches].join(', ')}] but\n` +
          `      rigrun-desktop/package.json has no "${scriptName}" script, so a local\n` +
          `      ${platform} dist run has nothing to build the backend with.`
      );
      continue;
    }
    // A script that pins NO arch at all builds for the host, which is the
    // posture `build:backend:win` has always had and the only one npm can
    // express on Windows: `script-shell` is null there, so npm runs scripts
    // through cmd.exe and a POSIX `GOARCH=amd64 go build` prefix is a syntax
    // error. Rewriting it into `set GOARCH=...&&` to satisfy this rule would
    // make the ONE packaging lane that works cmd-only -- a fix strictly worse
    // than the defect it would be closing. So the rule judges scripts that pin
    // SOME arch, which is exactly the shape that bit: one of two. The
    // host-implicit case is named in NOT CHECKED below rather than assumed away.
    const pinsAnyArch = /\bGOARCH=/.test(script);
    const missing = !pinsAnyArch
      ? []
      : [...arches].filter((a) => {
          const goarch = GOARCH_FOR.get(a);
          if (!goarch) return false; // unknown arch name: not this rule's business
          return !script.includes(`GOARCH=${goarch}`);
        });
    if (missing.length) {
      fail(
        6,
        `"${scriptName}" does not build for ${missing
          .map((a) => `${a} (GOARCH=${GOARCH_FOR.get(a)})`)
          .join(', ')},\n` +
          `      but electron-builder.yml emits ${platform} artefacts for [${[...arches].join(
            ', '
          )}]\n` +
          `      out of ONE resources/backend/. A local ${platform} dist run therefore\n` +
          `      produces an installer whose bundled server cannot run on the machine it is\n` +
          `      labelled for. .github/workflows/release.yml already does this correctly.`
      );
      continue;
    }
    if (pinsAnyArch && arches.size > 1 && !/\blipo\s+-create\b/.test(script)) {
      fail(
        6,
        `"${scriptName}" builds every arch electron-builder.yml ships for ${platform}\n` +
          `      ([${[...arches].join(', ')}]) but never joins them. One resources/backend/\n` +
          `      feeds every arch's package, so the last write wins and the other arch ships\n` +
          `      a binary it cannot execute. release.yml uses "lipo -create".`
      );
      continue;
    }
    console.log(
      `  RULE 6  ok   ${scriptName} -- ` +
        (pinsAnyArch
          ? `covers [${[...arches].join(', ')}]` + (arches.size > 1 ? ', joined with lipo' : '')
          : `pins no arch, so it builds for the HOST -- NOT CHECKED that the host ` +
            `is [${[...arches].join(', ')}]`)
    );
  }
}

// ------------------------------------------------------------------- verdict
const RULES =
  '  Rules:\n' +
  '    1. every extraResources source directory has a payload, or is a named\n' +
  '       build product with its own gate (FINISH.md P5-17)\n' +
  '    2. no extraResources entry ships README.txt or .gitkeep to a user\n' +
  '    3. every asset path electron-builder.yml names exists on disk\n' +
  '    4. every path the Go server resolves beside its own executable is packaged\n' +
  '       under resources/backend/, or adjudicated (FINISH.md P3-241)\n' +
  '    6. every arch electron-builder.yml ships is built by the matching\n' +
  '       build:backend:<os> npm script, and joined when there is more than\n' +
  '       one (FINISH.md P3-174)\n' +
  '    5. electron-builder.yml declares beforePack/afterPack/afterSign/\n' +
  '       afterAllArtifactBuild, and each\n' +
  '       named hook can throw - the only guards a bare `npx electron-builder`\n' +
  '       cannot skip (FINISH.md P0-158)\n';

if (failures.length) {
  console.error(`\n[check:packaging] FAILED — ${failures.length} violation(s)\n`);
  for (const f of failures) {
    console.error(`  RULE ${f.rule}: ${f.msg}\n`);
  }
  if (blocked.length) {
    console.error(`  ...and ${blocked.length} check(s) could not run — see below.\n`);
    for (const b of blocked) console.error(`  RULE ${b.rule} (could not check): ${b.msg}\n`);
  }
  console.error(RULES);
  process.exit(1);
}

if (blocked.length) {
  console.error(`\n[check:packaging] COULD NOT CHECK — ${blocked.length} rule(s) went blind\n`);
  for (const b of blocked) {
    console.error(`  RULE ${b.rule}: ${b.msg}\n`);
  }
  console.error(
    '  Nothing above is a known violation. That is not the same as "clean" — these\n' +
      '  rules could not read what they inspect, so they have proven nothing. Exit 2.\n\n' +
      RULES
  );
  process.exit(2);
}

console.log(
  `\n[check:packaging] OK — ${entries.length} extraResources entr${
    entries.length === 1 ? 'y' : 'ies'
  }, ${assets.length} asset path(s) verified.`
);
