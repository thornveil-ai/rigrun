#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
//
// VERSION GATE — one product, one number, and every -X actually lands.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P5-7: "version numbers name five different things")
// ---------------------------------------------------------------------------
// They did. On 2026-08-24, before this gate existed:
//
//   rigrun-desktop/package.json                    0.2.0    <- names the installer
//   go-server/internal/server/server.go:150        0.2.0    <- server /version
//   go-server/main.go:49                           0.3.0-wired
//   go-server/internal/cli/cli.go:19               0.1.0
//   go-server/cmd/installer/main.go:19             1.0.0
//   git tag (newest)                               v1.0.4
//
// .github/scripts/check-release-version.mjs already ties package.json to the
// tag. This ties everything else to package.json, so the tag reaches all of it.
//
// ---------------------------------------------------------------------------
// PART B is the half that actually bites, and it is not about drift.
// ---------------------------------------------------------------------------
// `go build -ldflags "-X pkg.Symbol=value"` against a symbol that DOES NOT
// EXIST is not an error. The Go linker ignores it and exits 0. Verified on this
// machine, Go 1.24, 2026-08-24:
//
//   $ go build -ldflags "-X main.Version=WRONG-9.9.9" -o a.exe ./cmd/serve
//   $ echo $?
//   0
//   $ go tool nm a.exe | grep '\bmain\.Version\b'
//   (nothing — the symbol does not exist)
//
// (Note for anyone re-deriving this: grepping the BINARY for the injected
// string is NOT a valid test. Go records the full -ldflags line verbatim in
// BuildInfo, so the string is present either way. Use the symbol table.)
//
// go-server/Makefile:22 defines
//     LDFLAGS := -X main.Version=$(VERSION) ...
// and line 73 applies it to `./cmd/serve`. cmd/serve has no `main.Version` —
// it uses internal/server.Version. So `make build-server` has never stamped a
// version onto the server binary; every one it produced silently reported the
// hardcoded default. Same class in go-server/scripts/build_fips.sh:49, which
// injects `main.version` (lower-case) while go-server/main.go declares
// `Version` (upper-case), plus `main.buildTime` and `main.fipsBuild`, neither
// of which exists at all.
//
// A version stamp that silently does nothing is worse than no version stamp:
// the build log says it happened.
//
// ---------------------------------------------------------------------------
// Usage:
//   node .github/scripts/check-versions.mjs            check (exit 1 on failure)
//   node .github/scripts/check-versions.mjs --set X.Y.Z  rewrite every declaration
//
// Mobile is NOT checked here at all. rigrun_mobile/ used to sit in this
// repository and its pubspec version was printed as `info` -- reported, never
// enforced, because it is a separate release train on `mobile-v*` tags. At the
// split (FINISH.md P5-9) the tree moved to its own repository, so there is no
// mobile version in this checkout to report, and the block that printed it was
// removed rather than left to print nothing.

import { existsSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GO_MODULE = 'github.com/thornveil-ai/rigrun';
const GO_ROOT = 'go-server';

const setArgIdx = process.argv.indexOf('--set');
const setVersion = setArgIdx >= 0 ? process.argv[setArgIdx + 1] : null;
if (setArgIdx >= 0 && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(setVersion || '')) {
  console.error('[check:versions] --set needs a semver, e.g. --set 1.0.5');
  process.exit(1);
}

const failures = [];
const fail = (part, msg) => failures.push({ part, msg });

// ===========================================================================
// PART A — every product version declaration equals the single source of truth
// ===========================================================================
//
// `sentinel` declarations are exempt from equality: they are assigned at
// runtime from another declaration, so a number there would be a decoy.
const SOURCE_OF_TRUTH = 'rigrun-desktop/package.json';

const DECLARATIONS = [
  {
    file: 'rigrun-desktop/package.json',
    label: 'desktop package.json — stamps installer names + latest.yml',
    // Only the top-level "version", which is always the first one in this file.
    re: /^(\s*"version"\s*:\s*")([^"]*)(")/m,
    sourceOfTruth: true,
  },
  {
    file: 'go-server/internal/server/server.go',
    label: 'server.Version — served by /version, feeds the in-app updater',
    re: /^(var Version = ")([^"]*)(")/m,
  },
  {
    file: 'go-server/main.go',
    label: 'main.Version — the CLI binary',
    re: /^(\tVersion\s*= ")([^"]*)(")/m,
  },
  {
    file: 'go-server/internal/cli/cli.go',
    label: 'cli.Version — overwritten by main.go init(), so it must not disagree',
    re: /^(\tVersion\s*= ")([^"]*)(")/m,
  },
  {
    file: 'go-server/cmd/installer/main.go',
    label: 'installer version — its own doc.go documents -X main.version',
    re: /^((?:var|const) version = ")([^"]*)(")/m,
    // Nothing in BUILD_FILES builds ./cmd/installer, so PART B never sees this
    // symbol and cannot catch a var->const regression. doc.go documents
    //     go build -ldflags "-X main.version=1.0.0" -o rigrun-installer.exe ./cmd/installer
    // and the Go linker can only patch package-level string VARS — as a const
    // it was declared for years while the documented injection did nothing.
    // Enforced here instead, where the declaration actually lives.
    mustBeVar: true,
  },
  {
    file: 'go-server/internal/security/backup.go',
    label: 'security.Version — assigned from server.Version at startup',
    re: /^(var Version = ")([^"]*)(")/m,
    sentinel: 'dev',
  },
];

const found = [];
for (const d of DECLARATIONS) {
  const abs = join(repoRoot, d.file);
  if (!existsSync(abs)) {
    fail('A', `${d.file} does not exist — this gate's declaration table is stale.`);
    continue;
  }
  const text = readFileSync(abs, 'utf8');
  const m = text.match(d.re);
  if (!m) {
    fail(
      'A',
      `${d.file}: could not find the version declaration this gate tracks.\n` +
        `      Pattern: ${d.re}\n` +
        `      Either it moved (update DECLARATIONS in this script) or it was deleted.\n` +
        `      Failing rather than silently checking one fewer thing.`
    );
    continue;
  }
  const line = text.slice(0, m.index).split('\n').length;
  if (d.mustBeVar && /^const\b/.test(m[1])) {
    fail(
      'A',
      `${d.file}:${line} declares \`version\` as a const.\n` +
        `      ${d.label}\n` +
        `      \`go build -ldflags -X\` can only patch package-level string VARS. As a\n` +
        `      const, the injection this file's own doc.go documents is silently\n` +
        `      discarded on every build. Declare it \`var\`.`
    );
  }
  found.push({ ...d, value: m[2], line, text, match: m });
}

const sot = found.find((f) => f.sourceOfTruth);
if (!sot) {
  console.error(`[check:versions] FATAL: source of truth ${SOURCE_OF_TRUTH} not readable.`);
  process.exit(1);
}

// --set mode: rewrite, then fall through to verify what we wrote.
if (setVersion) {
  for (const f of found) {
    if (f.sentinel) continue;
    const abs = join(repoRoot, f.file);
    const next = f.text.replace(f.re, `$1${setVersion}$3`);
    if (next !== f.text) {
      writeFileSync(abs, next, 'utf8');
      console.log(`  set  ${f.file}:${f.line}  ${f.value} -> ${setVersion}`);
    }
    f.value = setVersion;
  }
  sot.value = setVersion;
  console.log('');
}

console.log(`PART A — single source of truth: ${SOURCE_OF_TRUTH} = ${sot.value}\n`);
for (const f of found) {
  const where = `${f.file}:${f.line}`;
  if (f.sourceOfTruth) {
    console.log(`  ok        ${f.value.padEnd(14)} ${where}  (source of truth)`);
  } else if (f.sentinel) {
    if (f.value === f.sentinel) {
      console.log(`  ok        ${f.value.padEnd(14)} ${where}  (sentinel, assigned at runtime)`);
    } else {
      fail(
        'A',
        `${where} is "${f.value}" but must be the sentinel "${f.sentinel}".\n` +
          `      ${f.label}\n` +
          `      A real number here is a decoy: it is overwritten before anyone reads it.`
      );
    }
  } else if (f.value === sot.value) {
    console.log(`  ok        ${f.value.padEnd(14)} ${where}`);
  } else {
    fail(
      'A',
      `${where} declares "${f.value}", source of truth is "${sot.value}".\n` +
        `      ${f.label}\n` +
        `      Fix all of them at once:  node .github/scripts/check-versions.mjs --set ${sot.value}`
    );
  }
}

// ===========================================================================
// PART B — every -X names a symbol that exists, as a settable string var
// ===========================================================================
const BUILD_FILES = [
  { file: '.github/workflows/release.yml', moduleRoot: GO_ROOT, live: true },
  { file: 'go-server/Makefile', moduleRoot: GO_ROOT, live: true },
  { file: 'go-server/scripts/build_fips.sh', moduleRoot: GO_ROOT, live: true },
  { file: 'go-server/scripts/build_fips.ps1', moduleRoot: GO_ROOT, live: true },
  // Tracked, but GitHub Actions only reads workflows from the REPO-ROOT
  // .github/. Scanned anyway so a stale file cannot quietly rot into a
  // template someone copies. See FINISH.md P5-7 sub-problem 3.
  { file: 'go-server/.github/workflows/release.yml', moduleRoot: GO_ROOT, live: false },
];

/**
 * Collapse line continuations so one build command is one line.
 * Backslash for sh/Makefile, backtick for PowerShell — build_fips.ps1 carries
 * the same defect as build_fips.sh and must not escape the scan because it uses
 * a different continuation character.
 */
function joinContinuations(text) {
  return text.replace(/[\\`]\r?\n\s*/g, ' ');
}

/**
 * Resolve one level of variable indirection within a single file, covering the
 * three shapes this repo actually uses:
 *   Makefile      LDFLAGS := -X ...       referenced as $(LDFLAGS)
 *   shell         LDFLAGS="-X ..."        referenced as "$LDFLAGS" or ${LDFLAGS}
 *   workflow env  LDFLAGS: -s -w -X ...   referenced as "$LDFLAGS"
 *
 * The workflow `env:` shape is the one that matters most: .github/workflows/
 * release.yml is the only LIVE release lane, and its ldflags live in an env
 * block. An earlier version of this scanner handled only `=` assignments, found
 * zero injections in that file, and reported a clean pass on it — the exact
 * "silently checks one fewer thing" failure this gate exists to prevent.
 */
function expandVars(text) {
  const vars = new Map();
  const add = (k, v) => {
    const val = v.replace(/^["']|["']$/g, '').trim();
    if (!vars.has(k) && val !== '') vars.set(k, val);
  };
  // Makefile / shell assignment.
  for (const m of text.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::=|\?=|=)\s*(.+?)\s*$/gm)) {
    add(m[1], m[2]);
  }
  // YAML mapping (workflow `env:` entries). Restricted to values that mention
  // -X, so ordinary YAML keys are never mistaken for shell variables.
  for (const m of text.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*-X .+?)\s*$/gm)) {
    add(m[1], m[2]);
  }
  let out = text;
  for (let pass = 0; pass < 2; pass++) {
    for (const [k, v] of vars) {
      out = out
        .split('$(' + k + ')').join(v)
        .split('${' + k + '}').join(v)
        .split('"$' + k + '"').join(v)
        .split('$' + k).join(v);
    }
  }
  return out;
}

/** Index the top-level string vars and consts declared in one Go package dir. */
function goSymbols(pkgDir) {
  const abs = join(repoRoot, pkgDir);
  const vars = new Set();
  const consts = new Set();
  if (!existsSync(abs)) return { vars, consts, missing: true };
  let files;
  try {
    files = readdirSync(abs).filter(
      (f) => f.endsWith('.go') && !f.endsWith('_test.go') && statSync(join(abs, f)).isFile()
    );
  } catch {
    return { vars, consts, missing: true };
  }
  for (const f of files) {
    const lines = readFileSync(join(abs, f), 'utf8').split(/\r?\n/);
    let block = null; // 'var' | 'const'
    for (const line of lines) {
      if (/^var\s*\($/.test(line.trim()) && !line.startsWith(' ') && !line.startsWith('\t')) {
        block = 'var';
        continue;
      }
      if (/^const\s*\($/.test(line.trim()) && !line.startsWith(' ') && !line.startsWith('\t')) {
        block = 'const';
        continue;
      }
      if (block && /^\)/.test(line)) {
        block = null;
        continue;
      }
      let m;
      if ((m = line.match(/^var\s+([A-Za-z_]\w*)\s/))) vars.add(m[1]);
      else if ((m = line.match(/^const\s+([A-Za-z_]\w*)\s/))) consts.add(m[1]);
      else if (block && (m = line.match(/^\s+([A-Za-z_]\w*)\s*(?:string\s*)?=/))) {
        (block === 'var' ? vars : consts).add(m[1]);
      }
    }
  }
  return { vars, consts, missing: false };
}

/** Map an -X target's package part to a directory in this repo, or null. */
function resolvePkgDir(pkgPart, buildTarget, moduleRoot) {
  if (pkgPart === 'main') {
    if (!buildTarget) return null;
    const t = buildTarget.replace(/^\.\//, '').replace(/\/$/, '');
    return t === '.' || t === '' ? moduleRoot : `${moduleRoot}/${t}`;
  }
  if (pkgPart.startsWith(`${GO_MODULE}/`)) {
    return `${moduleRoot}/${pkgPart.slice(GO_MODULE.length + 1)}`;
  }
  return null;
}

console.log('\nPART B — ldflags -X targets resolve to real, settable symbols\n');

let injections = 0;
for (const bf of BUILD_FILES) {
  const abs = join(repoRoot, bf.file);
  if (!existsSync(abs)) {
    fail('B', `${bf.file} is in this gate's BUILD_FILES table but does not exist.`);
    continue;
  }
  // Per-file, not just global. Every entry in BUILD_FILES is here BECAUSE it
  // stamps a version; if one stops contributing, the scan has gone blind on it
  // and a global "found some injections somewhere" count would hide that.
  // This is not hypothetical: while fixing build_fips.sh, a comment inserted
  // between two backslash-continued lines both broke the script and made it
  // vanish from this scan, and the global counter stayed happy.
  const before = injections;
  // Two parallel views of the same lines. The -X list has to come from the
  // EXPANDED text (the flags live behind $(LDFLAGS) / "$LDFLAGS"), but the build
  // target has to come from the RAW text: go-server/Makefile's VERSION is
  // `$(shell git describe ... || echo "dev")`, so expanding it injects a `||`
  // mid-command and any attempt to trim trailing shell control then eats the
  // package argument along with it.
  const rawText = joinContinuations(readFileSync(abs, 'utf8'));
  const rawLines = rawText.split(/\r?\n/);
  const expLines = expandVars(rawText).split(/\r?\n/);
  for (let li = 0; li < expLines.length; li++) {
    const line = expLines[li];
    if (!line.includes('go build') || !line.includes('-X ')) continue;
    const targetLine =
      rawLines[li] && rawLines[li].includes('go build') ? rawLines[li] : line;

    // Build target = the last bare (non-flag, non-assignment) token of the
    // `go build` command itself. Trailing shell control is cut first: the
    // Makefile cross-compile loop ends `... -o "$output" . || exit 1;` and a
    // naive right-to-left scan lands on "1" instead of ".".
    let cmd = targetLine.slice(targetLine.indexOf('go build'));
    const stop = cmd.search(/\s(?:\|\||&&|;)|;/);
    if (stop > 0) cmd = cmd.slice(0, stop);
    const tokens = cmd.trim().split(/\s+/);
    let buildTarget = null;
    for (let i = tokens.length - 1; i >= 0; i--) {
      const t = tokens[i].replace(/^["']|["'\\;]+$/g, '');
      if (t === '' || t.startsWith('-') || t.includes('=')) continue;
      if (t === '.' || t.startsWith('./')) {
        buildTarget = t;
        break;
      }
      break;
    }

    for (const m of line.matchAll(/-X\s+["']?([^\s"'=]+)\.([A-Za-z_]\w*)=/g)) {
      injections++;
      const [, pkgPart, symbol] = m;
      const pkgDir = resolvePkgDir(pkgPart, buildTarget, bf.moduleRoot);
      const tag = bf.live ? '' : '  [dead path — Actions never reads it]';

      if (!pkgDir) {
        fail(
          'B',
          `${bf.file}: -X ${pkgPart}.${symbol}= — cannot resolve which package this targets.\n` +
            `      Build target parsed as: ${buildTarget ?? '(none found)'}\n` +
            `      Either the command shape changed or the -X path is not in this module.`
        );
        continue;
      }

      const { vars, consts, missing } = goSymbols(pkgDir);
      if (missing) {
        fail('B', `${bf.file}: -X ${pkgPart}.${symbol}= targets ${pkgDir}, which is not a directory.`);
      } else if (vars.has(symbol)) {
        console.log(`  ok     ${bf.file}\n           -X ${pkgPart}.${symbol}  ->  ${pkgDir}${tag}`);
      } else if (consts.has(symbol)) {
        fail(
          'B',
          `${bf.file}: -X ${pkgPart}.${symbol}= targets a CONST in ${pkgDir}.\n` +
            `      The Go linker can only patch package-level string VARS. This injection\n` +
            `      is silently discarded on every build. Change the declaration to \`var\`.`
        );
      } else {
        fail(
          'B',
          `${bf.file}: -X ${pkgPart}.${symbol}= — ${pkgDir} declares no such symbol.\n` +
            `      \`go build\` accepts this and exits 0; the value is silently discarded,\n` +
            `      so the binary ships the hardcoded default while the log claims a stamp.\n` +
            `      Point it at the symbol the built package actually reads, or delete it.`
        );
      }
    }
  }
  if (injections === before) {
    fail(
      'B',
      `${bf.file} contributed no -X injections to this scan.\n` +
        `      It is listed in BUILD_FILES because it stamps a build version. Either it\n` +
        `      stopped doing so (then remove it from the table deliberately) or its\n` +
        `      command shape changed and this scanner can no longer see it. Silence here\n` +
        `      reads identically to "nothing wrong", which is why it is an error.`
    );
  }
}

if (injections === 0) {
  fail(
    'B',
    'no -X injections found in any BUILD_FILES entry. Either version stamping was\n' +
      '      removed everywhere, or the command shapes changed and this scanner is blind.'
  );
}

// ===========================================================================
if (failures.length) {
  console.error(`\n[check:versions] FAILED — ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(`  PART ${f.part}: ${f.msg}\n`);
  process.exit(1);
}
console.log(`\n[check:versions] OK — ${found.length} declarations at ${sot.value}, ${injections} -X target(s) resolve.`);
