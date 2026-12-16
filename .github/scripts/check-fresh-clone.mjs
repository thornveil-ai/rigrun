#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
//
// FRESH-CLONE GATE — everything the build and the gates need is actually in
// git, proven by materialising the repository somewhere else and running them
// there.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P4-15)
// ---------------------------------------------------------------------------
// Five first-party files or trees have now been invisible to git, each found by
// accident, by a different agent, weeks apart:
//
//   1. .gitignore:283 excluded rigrun-desktop/.github/, hiding two complete
//      desktop workflows for months                              (P5-15, P4-4)
//   2. .github/scripts/ was untracked while .github/workflows/ci.yml named four
//      scripts inside it — the packaging job dies on step one
//   3. check-licence.mjs shipped as a file nobody ran
//   4. rigrun_mobile/.gitignore's UNANCHORED `audit/` matched every directory
//      called audit at any depth, excluding lib/core/audit/ and test/core/audit/
//      entirely, so a fresh clone of the mobile app does not compile     (P0-46)
//   5. rigrun-desktop/eslint-baseline.json was untracked AND not ignored, so
//      `npm run lint:gate` exits 2 in a fresh checkout — the lint gate's own
//      baseline did not exist in the repository                          (P4-4)
//
// The list is not closed, and this gate caught the next one BEFORE a commit
// rather than weeks after. Measured 2026-08-25 under P0-59, in a --from=index
// run: go-server/cmd/serve/audit_key.go was untracked while a tracked, modified
// cmd/serve/main.go called ensureAuditHMACKey from it, so `git commit -a` would
// have published a server that does not compile —
//   cmd\serve\main.go:179:23: undefined: ensureAuditHMACKey
// and, separately, a tracked go-server/docs/POAM.md row cited two untracked
// test files. Both passed in the working tree. That is HOLE A, live, and it is
// the argument for --from=index in one paragraph.
//
// ---------------------------------------------------------------------------
// WHY THIS IS NOT A .gitignore LINTER
// ---------------------------------------------------------------------------
// The obvious gate reads the ignore files and reasons about them: flag
// unanchored directory patterns, flag rules that shadow source extensions, and
// so on. That gate is worthless here, and Wave 13A already wrote down the
// general form of why: a gate that reimplements what it checks agrees with
// itself. Its blind spots are the same blind spots as the rules it is reading,
// because it is the same reasoning done twice.
//
// Concretely, such a linter fails on four of the five above. Cases 2 and 5
// involve no ignore rule at all — the files were simply never `git add`ed, and
// there is nothing in any .gitignore to lint. Case 3 is a caller problem, not a
// tracking problem. Only cases 1 and 4 are ignore rules, and case 4 is a
// pattern (`audit/`) that is perfectly correct in most repositories.
//
// So this gate never parses a .gitignore. It asks git two questions git cannot
// get wrong — "what is in the index" and "give me those files" — and then it
// RUNS THE BUILD on the answer. If a file is missing for any reason, whether an
// ignore rule, a forgotten `git add`, a bad `git rm`, or a case collision on a
// case-insensitive filesystem, the build in the temporary directory fails.
// There is no rule to get wrong, because there is no rule.
//
// ---------------------------------------------------------------------------
// WHAT IS ACTUALLY BROKEN, WHICH IS NOT WHAT IT LOOKS LIKE
// ---------------------------------------------------------------------------
// In GitHub Actions, actions/checkout@v4 IS a fresh clone. Every existing CI
// job already builds from one. So "does a fresh clone build" is, for the
// *published* commit and for the trees CI covers, already answered — which
// raises the obvious question of how five files got past it.
//
// Two structural holes, and neither is fixed by adding another CI clone job:
//
//   HOLE A — THE COMMIT THAT HAS NOT HAPPENED YET. CI can only test what was
//   pushed. All five defects were created locally and lived for weeks in a
//   working tree where everything was on disk and everything worked. The
//   failure appears at the instant of `git commit`, when the tracked half is
//   committed and the untracked half silently is not, and it is discovered by
//   whoever clones next. Nothing has ever asked, before that commit, "if I
//   committed right now, would the result build?"
//
//   That is this gate's default mode, --from=index, and it is the half that
//   could not have been bought by scheduling a nightly.
//
//   HOLE B — TREES NO LANE BUILDS. The original instance was rigrun_mobile/:
//   it had no CI job at all, not a broken one and not a skipped one — nothing
//   in .github/workflows/ mentioned flutter, in any file. That is the entire
//   reason case 4 survived. A clone gate cannot fix that by cloning harder;
//   the lane has to exist, so this script grew one.
//
//   That instance is CLOSED, and not by this file: rigrun_mobile/ was split
//   into its own repository (FINISH.md P5-9) where its flutter_tests.yml runs
//   pub get + build_runner + analyze from a real checkout on every push. The
//   lane here was deleted with it — see the note where it used to be, below.
//
//   The hole is a CLASS, not that one tree. Any tree added to this repository
//   that no workflow builds recreates it, and the answer is the same: add a
//   lane, do not print a green tick over a tree the gate did not touch.
//
// ---------------------------------------------------------------------------
// THE TWO MODES, AND WHY --from=index IS THE DEFAULT
// ---------------------------------------------------------------------------
//   --from=index  (default)  The next commit. Copy the real index to a scratch
//                            file, `git add -u` against THAT index so tracked
//                            files pick up their working-tree content and
//                            working-tree deletions, then `git checkout-index`
//                            the result into a temp directory. This is
//                            `git commit -a` followed by a clone, without
//                            committing anything. The real index, HEAD, refs
//                            and working tree are never written.
//
//                            Untracked files are absent, because git says they
//                            are not in the index. That is the whole point: an
//                            untracked first-party file is exactly the defect.
//
//   --from=head              A literal `git clone --depth 1 file://<repo>`.
//                            What a stranger gets. Use in CI and the release
//                            lane, where HEAD and the working tree coincide,
//                            and where cloneability is itself worth proving.
//
// The distinction is not academic, and this repository is currently a
// demonstration of it. Measured 2026-08-24: HEAD is internally CONSISTENT — its
// ci.yml does not mention .github/scripts/ and .github/scripts/ does not exist,
// because both the workflow edits and the scripts are uncommitted. A --from=head
// run is green. The break is latent in the working tree and fires on the next
// commit, because ci.yml is a TRACKED file with uncommitted modifications while
// the scripts it now names were UNTRACKED. `git commit -a` takes the first and
// not the second. --from=index sees this; --from=head structurally cannot,
// until it is one commit too late.
//
// ---------------------------------------------------------------------------
// HOLE C — THIS GATE'S OWN STEP LIST WAS A HAND-MAINTAINED COPY (P0-59)
// ---------------------------------------------------------------------------
// Measured 2026-08-25, and it is the reason for RULES 3 and 4 below:
// `--from=head --tier=full` exited 0 over thirteen steps in 3m14s, in a clone
// where `go test ./...` was failing, check-nist-counts.mjs was failing and the
// reachability crawl was failing. It ran NO `go test` at all, and it was
// missing two of the gate scripts ci.yml runs — check-tls-floor.mjs and
// check-nist-counts.mjs — because the LANES table below was a literal list
// somebody had to remember to update.
//
// That is HOLE B pointed inward. HOLE B is "a tree no lane builds"; HOLE C is
// "a lane this gate does not run", and the failure looks identical from the
// outside: a green tick over ground nobody walked.
//
// It is not fixable by being more careful with the list, because being careful
// with the list is exactly what failed, twice, silently. So the list is DERIVED
// from .github/workflows/*.yml — see THE CI CENSUS. What remains hand-written
// is an EXCUSE table, and the asymmetry is the design: an excused step is
// printed under COVERAGE on every run, an absent one fails the build.
//
// ---------------------------------------------------------------------------
// TIERS
// ---------------------------------------------------------------------------
//   --tier=fast  (default)  RULES 1/3/4 + every dependency-free repository gate
//                           any workflow runs + `go build ./...` + `go vet
//                           ./...`. No package installs. Measured on a 9950X:
//                           materialise ~8s, gates ~10s, go build ~20s. Cheap
//                           enough for every push and for a pre-commit hook.
//
//   --tier=full             Everything above plus `go test ./...` and the
//                           desktop lane as .github/workflows/ci.yml runs it —
//                           npm ci, orphans, spec/i18n/claims/lint gates, both
//                           typechecks, the generated-API-types assertion,
//                           vitest, next build, the Electron bundle and
//                           Storybook. `npm ci --legacy-peer-deps` in a fresh
//                           clone measured 25.8s with a warm npm cache; the Go
//                           suite is the long pole at roughly fifteen minutes.
//                           Nightly and pre-release.
//
// RULE 1 is the cheap approximation — a text scan for paths the workflows and
// the package scripts name, checked against `git ls-files`. It is deliberately
// SUBORDINATE to actually running things, because it shares the blind spot this
// file opens by warning about: it can only catch a reference it knows how to
// recognise. It earns its place by costing about 50ms, which makes it usable in
// a pre-commit hook where a 30-second materialise is not. It is never the only
// check; --tier=fast always runs the real thing too.
//
// RULES 3 and 4 are static too, and cost about the same, so --static-only runs
// all three. They are the answer to HOLE C: rule 3 asserts this gate runs a
// SUPERSET of the workflows, rule 4 asserts every advertised gate and test
// runner has a workflow at all.
//
// Usage:
//   node .github/scripts/check-fresh-clone.mjs
//   node .github/scripts/check-fresh-clone.mjs --from=head --tier=full
//   node .github/scripts/check-fresh-clone.mjs --static-only    # ~50ms tripwire
//   node .github/scripts/check-fresh-clone.mjs --keep           # leave temp dir

import {
  existsSync,
  readFileSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  copyFileSync,
} from 'node:fs';
import { join, dirname, resolve, posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const repoRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), '..', '..'));

// --------------------------------------------------------------------- args
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const FROM = arg('from', 'index');
const TIER = arg('tier', 'fast');
const KEEP = flag('keep');
// Rules 1, 3 and 4 are all static analysis of the repository and cost ~50ms
// between them. --rule1-only is kept as the name a hook may already use.
const STATIC_ONLY = flag('static-only') || flag('rule1-only');

if (!['index', 'head'].includes(FROM)) {
  console.error(`[check:fresh-clone] --from must be "index" or "head", got "${FROM}"`);
  process.exit(2);
}
if (!['fast', 'full'].includes(TIER)) {
  console.error(`[check:fresh-clone] --tier must be "fast" or "full", got "${TIER}"`);
  process.exit(2);
}

const failures = [];
const notCovered = [];
const preExisting = [];
const fail = (rule, msg) => failures.push({ rule, msg });

// ------------------------------------------------------------------ helpers
function git(args, opts = {}) {
  const r = spawnSync('git', args, {
    cwd: opts.cwd ?? repoRoot,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
  if (r.status !== 0 && !opts.allowFail) {
    console.error(`[check:fresh-clone] git ${args.join(' ')} failed (exit ${r.status})`);
    if (r.stderr) console.error(r.stderr.trim());
    process.exit(2);
  }
  return r;
}

/** Every path in the index, POSIX-separated. This is git's answer, not ours. */
const tracked = new Set(git(['ls-files', '-z']).stdout.split('\0').filter(Boolean));

// ===========================================================================
// THE CI CENSUS — ask the workflows what they run, do not keep a copy.
// ===========================================================================
// FINISH.md P0-59. This gate reported OK over 13 steps in 3m14s while, in the
// very same clone, `go test ./...` failed, check-nist-counts.mjs failed and the
// reachability crawl failed. Three of the gate scripts ci.yml runs were absent
// from the lane table below — check-tls-floor.mjs and check-nist-counts.mjs had
// simply never been added when they were written, and nobody could tell,
// because the list of things to run was a HAND-MAINTAINED COPY of the list of
// things CI runs.
//
// A hand-maintained copy of a list is not a weaker version of that list. It is
// a second, silently-diverging list. `check-fresh-clone --tier=full` exiting 0
// is a strictly WORSE outcome than it not existing, because it is a green tick
// over ground it never walked, and the whole argument of this file's header is
// that such a tick is how a defect class survives.
//
// So the list is derived. This block reads .github/workflows/*.yml, extracts
// every build-shaped command the workflows actually run, and:
//
//   * BUILDS the repository-gates lane from it, so a gate script added to a
//     workflow is run here with no edit to this file (RULE 2), and
//   * ASSERTS parity, so any OTHER command CI runs is either run here too, or
//     carries a written reason for why it is not (RULE 3).
//
// rigrun-desktop/scripts/spec-gate.mjs already argued the general form of this
// and is the precedent: it ASKS `vitest list` and `playwright test --list` what
// they collect rather than re-implementing their globs, because a gate that
// reimplements the thing it is checking agrees with itself and not with
// reality. Same reasoning, applied to the CI lane list.
//
// WHY A HAND-ROLLED YAML READER. These scripts run as `node .github/scripts/X`
// straight off actions/setup-node with no install step: there is no
// package.json at the repository root and no node_modules, so there is no yaml
// dependency available and adding one would put an `npm ci` in front of the
// cheapest job in CI. The reader below is deliberately small and deliberately
// narrow — it recognises jobs, working directories and `run:` blocks, and it
// recognises nothing else. Anything it fails to parse shows up as a MISSING
// command in RULE 3 (loud) rather than as silent coverage (fatal), so its
// failure mode points the right way.
// ---------------------------------------------------------------------------

/** Commands worth asserting parity on. Everything else in a run: block is shell. */
const BUILD_CMD = /^(?:node|npm|npx|go)\s/;

/**
 * Every build-shaped command line the workflows run, with the directory it runs
 * in. Returns { file, job, wd, cmd, line }.
 */
function ciCensus() {
  const out = [];
  const wfDir = join(repoRoot, '.github', 'workflows');
  if (!existsSync(wfDir)) return out;
  const files = readdirSync(wfDir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort();

  for (const f of files) {
    const relPath = `.github/workflows/${f}`;
    const lines = readFileSync(join(wfDir, f), 'utf8').split(/\r?\n/);
    let job = '?';
    let fileWd = '.';
    let jobWd = '.';
    let stepWd = null;
    let inDefaults = false;
    let defaultsIndent = -1;
    let inRun = false;
    let runIndent = 0;
    let runStart = 0;
    let buf = [];

    const flush = () => {
      for (const raw of buf) {
        const c = raw.trim();
        if (!BUILD_CMD.test(c)) continue;
        if (c.includes('${{')) continue; // a GitHub expression, not a command
        out.push({ file: relPath, job, wd: stepWd ?? jobWd, cmd: c, line: runStart });
      }
      buf = [];
    };

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const indent = l.length - l.trimStart().length;
      if (inRun) {
        if (l.trim() === '') { buf.push(''); continue; }
        if (indent > runIndent) { buf.push(l); continue; }
        inRun = false;
        flush();
      }
      const jm = l.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
      if (jm) { job = jm[1]; jobWd = fileWd; stepWd = null; inDefaults = false; continue; }
      // WHY THIS IS NOT AN INDENT TEST (wave 65C).
      //
      // It used to be: `indent <= 8` meant the job's default, deeper meant the
      // step's. EVERY `working-directory:` in this repository sits at indent 8 --
      // all six real `defaults:` ones AND all twenty-two step-level ones -- because
      // `defaults:`/`run:`/`working-directory:` and `- name:`/`working-directory:`
      // land on the same column in ordinary GitHub Actions YAML. The test could not
      // separate them and called all twenty-eight job defaults.
      //
      // A job default LEAKS: `- name: Cross-compile` sets go-server at release.yml:338
      // and nothing resets it, so the two Windows signature gates 200 lines later --
      // which have no working-directory and run at the repository root -- were
      // reported as running in rigrun-desktop/, and check-backend-binary.mjs was
      // reported as running in go-server/. Both are false. A gate this load-bearing
      // cannot afford a confident wrong directory: it is what makes a reader stop
      // believing the rest (FINISH.md P0-2129 is the same class, found one wave ago).
      //
      // So the test is SCOPE, not column: `defaults:` opens the only region where
      // working-directory belongs to the job, and the next list item or any line at
      // or above its own indentation closes it.
      if (/^\s*defaults:\s*$/.test(l)) { inDefaults = true; defaultsIndent = indent; continue; }
      const item = l.match(/^\s*-\s+[A-Za-z0-9_-]+:/);
      if (item) { stepWd = null; inDefaults = false; }
      else if (inDefaults && indent <= defaultsIndent) inDefaults = false;
      const wd = l.match(/^\s*(?:-\s+)?working-directory:\s*(\S+)\s*$/);
      // A workflow-level `defaults:` (indent 0) outlives every job header, so it
      // seeds jobWd rather than being reset by one.
      if (wd) {
        if (inDefaults) { if (defaultsIndent === 0) fileWd = wd[1]; jobWd = wd[1]; }
        else stepWd = wd[1];
        continue;
      }
      const run = l.match(/^(\s*)-?\s*run:\s*(.*)$/);
      if (run) {
        const inline = run[2].trim();
        runStart = i + 1;
        // A BARE `run:` with nothing after it is the mapping key under
        // `defaults:`, not a script. Treating it as a block scalar swallows the
        // `working-directory:` line beneath it, and every step in the job is
        // then attributed to the repository root — which reads as "CI runs
        // `npm ci` at the root and no lane does": a confident false finding,
        // observed while writing this.
        if (/^[|>][-+]?$/.test(inline)) {
          inRun = true;
          runIndent = run[1].length;
          buf = [];
        } else if (inline !== '') {
          buf = [inline];
          flush();
        }
      }
    }
    if (inRun) flush();
  }
  return out;
}

/**
 * Flags that swallow the next token, so a package pattern is not confused with
 * a timeout value or an output filename.
 */
const GO_FLAG_TAKES_VALUE = new Set([
  '-o', '-timeout', '-run', '-ldflags', '-count', '-covermode', '-coverprofile', '-tags', '-gcflags',
]);

/**
 * One key per DISTINCT PIECE OF WORK, so that `go test -v -timeout 15m ./...`
 * and `go test ./...` are the same step while `npx tsc --noEmit` and
 * `npx tsc -p electron/tsconfig.json --noEmit` are not.
 *
 * Verbosity, timeouts, coverage profiles and --no-audit change how a step is
 * reported, not what it compiles, and a parity check that treated them as
 * significant would demand a lane entry per flag spelling and be abandoned.
 */
function canonCmd(cmd) {
  const c = cmd.replace(/\s+/g, ' ').trim();
  const p = c.split(' ');
  if (p[0] === 'go') {
    if (p[1] === 'mod' || p[1] === 'tool') return `go ${p[1]} ${p[2] ?? ''}`.trim();
    const pos = [];
    for (let i = 2; i < p.length; i++) {
      if (p[i].startsWith('-')) { if (GO_FLAG_TAKES_VALUE.has(p[i])) i++; continue; }
      pos.push(p[i]);
    }
    // Only package patterns survive: an -o output name is not a target.
    return `go ${p[1]} ${pos.filter((x) => x.startsWith('.')).join(' ')}`.trim();
  }
  if (p[0] === 'npm') {
    if (p[1] === 'ci' || p[1] === 'install') return 'npm ci';
    if (p[1] === 'run') return `npm run ${p[2]}`;
    return c;
  }
  // `node script.mjs --from=head --tier=fast` and `--tier=full` are one step.
  if (p[0] === 'node') return `node ${p[1]}`;
  return c; // npx: verbatim, because its arguments ARE the step
}

const census = ciCensus();

// ---------------------------------------------------------------------------
// CI steps this gate deliberately does not re-run, each with its reason.
//
// This is an EXCUSE table, not a step list, and the difference matters: an
// entry here is a recorded decision that is printed in the COVERAGE block on
// every run. A step that is merely absent is a FAILURE. That asymmetry is the
// whole point — silence has to be the failing state, because silence is what
// three missing gate scripts looked like.
// ---------------------------------------------------------------------------
const CI_STEPS_NOT_RUN_HERE = [
  {
    match: 'node .github/scripts/check-fresh-clone.mjs',
    why: 'this script. Running it inside its own materialised tree recurses.',
  },
  {
    match: 'node scripts/eol-gate.mjs',
    why: 'its subject is the edits in a git working tree: files changed since the index, and '
       + 'new untracked files. A materialised tree has neither, so a run here could only pass.',
  },
  {
    match: 'node .github/scripts/check-release-version.mjs',
    why: 'takes a v* tag argument that only exists inside the release lane. There is no tag '
       + 'to hand it here, and inventing one would test the invention.',
  },
  {
    match: 'node .github/scripts/check-backend-binary.mjs',
    why: 'asserts properties of a cross-compiled server binary produced earlier in the '
       + 'release job. Nothing in a materialised tree has built one.',
  },
  {
    // WAVE 65C. Added to ci.yml in this wave because check-fresh-clone RULE 4
    // asked for a lane, and NOT re-run here, because the lane it would run is
    // the one directly below. repo-gates.mjs derives its registry from
    // .github/workflows/*.yml and executes every `node .github/scripts/*.mjs`
    // it finds; the `gates` lane in LANES derives ITS steps from the same text
    // and already runs all of them in the materialised tree. Running
    // repo-gates here would execute each of those gates a SECOND time, roughly
    // doubling the lane for no new assertion, and its one extra check -- that
    // no .github/scripts gate is orphaned -- is about the workflow FILES,
    // which are identical in this tree and the materialised one.
    //
    // THIS IS A REASON, NOT A WAIVER, and it carries a condition: it holds
    // only for as long as the `gates` lane stays DERIVED from the same
    // workflows. Narrow that lane to a hand list and this entry becomes a hole.
    match: 'node scripts/repo-gates.mjs',
    why: 'runs every `node .github/scripts/*.mjs` the workflows declare, derived from the '
       + 'same text the `gates` lane derives its own steps from. Running it here would '
       + 'execute that whole lane a second time and assert nothing new.',
  },
  {
    // WAVE 65C. These two were RULE 3 violations reported against the wrong
    // directory -- the census called them `in rigrun-desktop/` because a
    // step-level working-directory 200 lines earlier leaked as a job default.
    // With that fixed they resolve to the repository root, which is where
    // release.yml actually runs them, and the honest answer is this entry
    // rather than a lane: both read `rigrun-desktop/release/` for installers
    // that electron-builder produced EARLIER IN THE SAME JOB. Measured at the
    // repository root on 2026-09-20, both exit 2 -- "no artefact to check" --
    // and they would exit 2 in a materialised tree forever, which is how exit 2
    // stops meaning anything. Same shape as check-backend-binary.mjs above.
    //
    // THIS IS A REASON, NOT A WAIVER: the signing lane is still ungated by this
    // gate, and the only thing that can gate it is a real pack.
    match: 'node .github/scripts/check-signature-chain.mjs',
    why: 'validates Authenticode chains on installers electron-builder produced earlier in '
       + 'the release job. A materialised tree has packaged nothing, so it can only ever '
       + 'return exit 2 here. Its real lane is release.yml, after the pack step.',
  },
  {
    match: 'node .github/scripts/check-signing.mjs',
    why: 'reads release/signing-verdict.json, written by the pack hook in the same release '
       + 'job. Nothing in a materialised tree has packed, so there is no verdict to read '
       + 'and no artefact to compare it against. Its real lane is release.yml.',
  },
  {
    match: 'npx electron-builder',
    why: 'produces signed installers: certificates plus several GB of platform toolchain. '
       + 'The packaging CONFIG is gated instead by check-packaging.mjs, which does run in '
       + 'the gates lane below.',
  },
  {
    match: 'npx playwright install',
    why: 'downloads browser binaries (~400MB). The two lanes it feeds are excused '
       + 'immediately below for their own reasons, so installing browsers here would cost '
       + 'the download and then run nothing.',
  },
  {
    match: 'npm run e2e',
    why: 'the Playwright suite needs browser binaries and a dev server. It has its own '
       + 'workflow (.github/workflows/e2e.yml) which is DECLARED to run it from an '
       + 'actions/checkout on every push.'
       + ' MEASURED 2026-09-20 AND THIS IS A COST, NOT A COVERAGE CLAIM: e2e.yml does not exist on origin/main, and GitHub only runs what is on the default branch, so that job has never executed. The cost argument above still holds; the words "which is the same assurance this lane would give" did not, and are struck. See the wave-65C row on origin/main.',
  },
  {
    match: 'npm run qa:reachability',
    why: 'the reachability crawl budgets 42 minutes per spec and needs two dev servers and '
       + 'a fake media device. .github/workflows/e2e.yml DECLARES it nightly from a real '
       + 'checkout; nesting it inside a clone would double a 40-minute job.'
       + ' MEASURED 2026-09-20 AND THIS IS A COST, NOT A COVERAGE CLAIM: e2e.yml does not exist on origin/main, and GitHub only runs what is on the default branch, so that job has never executed. The cost argument above still holds; the words "which is the same assurance this lane would give" did not, and are struck. See the wave-65C row on origin/main.',
  },
  {
    match: 'npx playwright test --config=playwright.backend-isolation.config.ts',
    why: 'the P0-61 isolation suite starts a stub backend and a dev server on their own '
       + 'ports and needs browser binaries. .github/workflows/e2e.yml DECLARES it on every '
       + 'push from an actions/checkout.'
       + ' MEASURED 2026-09-20 AND THIS IS A COST, NOT A COVERAGE CLAIM: e2e.yml does not exist on origin/main, and GitHub only runs what is on the default branch, so that job has never executed. The cost argument above still holds; the words "which is the same assurance this lane would give" did not, and are struck. See the wave-65C row on origin/main.',
  },
  {
    match: 'npm run qa:dead-controls',
    why: 'runs a full static export (npm run qa:build) and then drives it through a browser '
       + 'on its own port. .github/workflows/e2e.yml DECLARES it nightly from a real '
       + 'checkout.'
       + ' MEASURED 2026-09-20 AND THIS IS A COST, NOT A COVERAGE CLAIM: e2e.yml does not exist on origin/main, and GitHub only runs what is on the default branch, so that job has never executed. The cost argument above still holds; the words "which is the same assurance this lane would give" did not, and are struck. See the wave-65C row on origin/main.',
  },
  {
    match: 'go tool cover',
    why: 'reads a coverage profile produced by the go test step before it. It reports on an '
       + 'artefact rather than building anything, so it can hide no missing file.',
  },
];

/**
 * Does an excuse cover this step?
 *
 * BOUNDARY-AWARE, AND A BARE startsWith WAS SWALLOWING A SIBLING (wave 65C).
 * The excuse `npm run e2e` is about the Playwright suite. As a prefix it also
 * matches `npm run e2e:write-gate`, `npm run e2e:ui` and `npm run e2e:report`
 * -- three different scripts, one of which this wave had just given a real lane
 * and which RULE 3 then reported under COVERAGE as a step CI runs and this gate
 * does not. It ran; the report was wrong about it.
 *
 * That is worse than a wrong line, because it inverts the property the excuse
 * table is built on: an excused step is silent and an absent one fails, so a
 * prefix that swallows a NEW step excuses it automatically, the day it is
 * added, with somebody else's reason. Every entry in the table is either a
 * whole command or a command plus arguments, so the boundary is a space.
 */
function excuseFor(key) {
  return CI_STEPS_NOT_RUN_HERE.find(
    (x) => key === x.match || key.startsWith(`${x.match} `)
  );
}

/**
 * A CI step is covered when this gate runs the same work, or strictly more.
 *
 * The subsumption rules are narrow and each is an argument about THIS gate's
 * question, which is "is every file needed to build present in git" and not "is
 * the product correct". A package-scoped `go test ./internal/router/...` cannot
 * fail for a missing file in a way `go test ./...` does not, so the wider run
 * covers it. That claim is about file completeness only, which is also why the
 * -race, coverage-instrumented and BoringCrypto variants are covered: they
 * differ in environment, not in which files have to exist.
 */
function subsumes(laneKeys, key, wd) {
  const at = (k) => laneKeys.has(`${wd}|${k}`);
  const m = key.match(/^go (test|build|vet) (.+)$/);
  if (m && m[2] !== './...' && at(`go ${m[1]} ./...`)) return `go ${m[1]} ./...`;
  if (key === 'go mod download' && [...laneKeys].some((k) => k.startsWith(`${wd}|go `))) {
    return 'a go build/test in the same directory, which downloads modules itself';
  }
  if (key === 'npx next build --webpack' && at('npm run build')) {
    return 'npm run build, which is `next build --webpack` plus the SPA fallback';
  }
  return null;
}

// ---------------------------------------------------------------------------
// The repository-gates lane, DERIVED. Every `node .github/scripts/*.mjs` any
// workflow runs, in workflow order, with its arguments carried across.
//
// The arguments matter and are not stripped: ci.yml runs check-evidence.mjs
// with an --accept-partial count, and a lane that dropped the flag would run a
// different check from the one CI runs, which is the defect in miniature.
// ---------------------------------------------------------------------------
const GATE_SCRIPT = /^node\s+(\.github\/scripts\/[A-Za-z0-9._-]+\.mjs)\b/;
const derivedGateSteps = [];
const seenGate = new Set();
for (const e of census) {
  const m = e.cmd.match(GATE_SCRIPT);
  if (!m || e.wd !== '.') continue;
  if (excuseFor(canonCmd(e.cmd))) continue;
  const cmd = e.cmd.split(/\s+/);
  const key = cmd.join(' ');
  if (seenGate.has(key)) continue;
  seenGate.add(key);
  // reRunnable: every gate under .github/scripts/ reads the repository and
  // writes nothing, so classify() may safely repeat it against the developer's
  // live tree to tell a MISSING file from an already-red lane. That is a
  // property of what these scripts are, not an assumption about a name — if one
  // ever grows a --write or --update mode, it needs an entry in
  // CI_STEPS_NOT_RUN_HERE or a reRunnable:false carve-out here, because
  // classify() would otherwise run it over somebody's working tree.
  derivedGateSteps.push({ cmd, reRunnable: true, from: `${e.file}:${e.line}` });
}

// ===========================================================================
// RULE 1 — the cheap tripwire. Every file the live workflows and the package
// scripts NAME must be in the index.
//
// This is the 50ms version of the whole gate, for a pre-commit hook. It is an
// approximation and this file says so out loud: it can only see a reference
// whose shape it recognises, which is precisely the failure mode that lets
// something new slip past. Run it as a fast warning, never as the only check.
// ===========================================================================

const CMD_REF = /\b(?:node|bash|sh)\s+(["']?)([A-Za-z0-9_@./-]+\.(?:mjs|cjs|js|sh))\1/g;

/** Repo-relative paths that a workflow `run:` step or a `with:` key names. */
function workflowReferences() {
  const refs = [];
  const fromIndex = [...tracked].filter(
    (p) => p.startsWith('.github/workflows/') && /\.ya?ml$/.test(p)
  );
  // Untracked workflow files matter too — a lane whose yaml is not committed
  // does not exist. Include anything on disk so the diagnosis is complete, and
  // let the tracked-ness assertion below judge what it names.
  const onDisk = git([
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    '.github/workflows',
  ])
    .stdout.split('\0')
    .filter((p) => p && /\.ya?ml$/.test(p));

  for (const rel of new Set([...fromIndex, ...onDisk])) {
    const abs = join(repoRoot, rel.split('/').join(sep));
    if (!existsSync(abs)) continue;
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/);

    // FINISH.md P0-2129. Two defects here produced one false positive, and
    // the gate reported a TRACKED file as missing from the index.
    //
    // A COMMENT IS NOT A STEP. This scanned every line, so a `#` sentence
    // EXPLAINING a step was read as a step. Nothing runs a comment, and a
    // path named in prose is check-dangling-refs.mjs's subject, not this one.
    //
    // AND THE BASE WAS ALWAYS THE REPO ROOT. This file already parses
    // `working-directory:` for RULE 3, and RULE 1 ignored it, so a reference
    // in a job that declares one resolved against the wrong directory.
    // deploy-demo.yml declares `defaults.run.working-directory: rigrun-desktop`
    // and rigrun-desktop/scripts/spa-fallback.mjs has been tracked since wave
    // 45. Collected per FILE, not per step: RULE 1 is the cheap approximation
    // and says so, and a reference that resolves under any working-directory
    // the workflow declares is not evidence of a hole.
    const bases = [''];
    for (const l of lines) {
      const wd = l.match(/^\s*working-directory:\s*(["\x27]?)([^"\x27\s]+)\1\s*$/);
      if (wd && wd[2] !== '.') {
        const d = wd[2].replace(/\/+$/, '');
        if (!bases.includes(d)) bases.push(d);
      }
    }

    lines
      .forEach((line, i) => {
        if (/^\s*#/.test(line)) return; // a comment is not a step
        for (const m of line.matchAll(CMD_REF)) {
          refs.push({ path: m[2], from: `${rel}:${i + 1}`, base: '', bases });
        }
        const cdp = line.match(/^\s*cache-dependency-path:\s*(["']?)([^"'\s]+)\1\s*$/);
        if (cdp) refs.push({ path: cdp[2], from: `${rel}:${i + 1}`, base: '', bases });
      });
  }
  return refs;
}

/** `node scripts/x.mjs` and `--config=y.ts` inside a package.json scripts map. */
function packageScriptReferences() {
  const refs = [];
  for (const pkgRel of [...tracked].filter((p) => /(^|\/)package\.json$/.test(p))) {
    if (pkgRel.includes('node_modules/')) continue;
    const abs = join(repoRoot, pkgRel.split('/').join(sep));
    if (!existsSync(abs)) continue;
    let json;
    try {
      json = JSON.parse(readFileSync(abs, 'utf8'));
    } catch {
      continue;
    }
    const dir = posix.dirname(pkgRel);
    const base = dir === '.' ? '' : dir;
    for (const [name, body] of Object.entries(json.scripts ?? {})) {
      if (typeof body !== 'string') continue;
      for (const m of body.matchAll(CMD_REF)) {
        refs.push({ path: m[2], from: `${pkgRel} scripts.${name}`, base });
      }
      for (const m of body.matchAll(/--config=(["']?)([A-Za-z0-9_@./-]+\.[cm]?[jt]s)\1/g)) {
        refs.push({ path: m[2], from: `${pkgRel} scripts.${name}`, base });
      }
    }
  }
  return refs;
}

function runRule1() {
  const refs = [...workflowReferences(), ...packageScriptReferences()];
  const seen = new Set();
  let checked = 0;
  for (const r of refs) {
    // Skip anything that is plainly not a repo path: a shell variable, an
    // absolute path, a home-relative path, a dependency entry point.
    if (/^[$/~]/.test(r.path) || r.path.includes('node_modules')) continue;
    const rel = posix.normalize(
      r.base ? posix.join(r.base, r.path) : r.path.replace(/^\.\//, '')
    );
    if (rel.startsWith('..')) continue; // escapes the repo; not ours to judge
    const key = `${rel}|${r.from}`;
    if (seen.has(key)) continue;
    seen.add(key);
    checked++;
    if (tracked.has(rel)) continue;
    // P0-2129: a workflow reference may be relative to a declared
    // working-directory rather than to the repo root. Satisfied under any one
    // of them is satisfied -- that is the directory the step actually runs in.
    if ((r.bases ?? []).some((bse) => bse && tracked.has(posix.normalize(posix.join(bse, r.path))))) continue;
    const onDisk = existsSync(join(repoRoot, rel.split('/').join(sep)));
    fail(
      1,
      `${r.from} names ${rel}, which is NOT in the index.\n` +
        `      ${
          onDisk
            ? 'It exists on your disk and is not tracked, so it works for you and for\n' +
              '      nobody else. `git add` it.'
            : 'It does not exist at all. The step that names it cannot run.'
        }\n` +
        '      This is the shape of FINISH.md P4-15 case 2: .github/scripts/ was untracked\n' +
        '      while ci.yml named four scripts inside it.'
    );
  }
  return checked;
}

console.log(`[check:fresh-clone] repo ${repoRoot}`);
const rule1Checked = runRule1();
console.log(
  `  RULE 1  ${failures.length ? 'FAIL' : 'ok  '}  ${rule1Checked} build reference(s) checked against the index`
);

const LANES = [
  {
    id: 'gates',
    tier: 'fast',
    cwd: '.',
    label: 'repository gates',
    requires: null,
    // INDEPENDENT, AND THE DEFAULT WAS COSTING NINE GATES (wave 65C).
    //
    // Every other lane here is a PIPELINE: `npm ci` then a build then a test,
    // where a failure makes everything below it meaningless, so the loop
    // `break`s and says so. This lane is not a pipeline. It is a list of
    // separate scripts that each read the repository and write nothing, in
    // whatever order the workflows happen to name them, and none of them is
    // downstream of any other.
    //
    // Under the pipeline rule one already-red gate ended the lane. Measured
    // 2026-09-20 at --tier=full: check-private-material.mjs was sixth of
    // sixteen and stopped it, so TEN gate scripts -- ledger-citations,
    // evidence, tls-floor, nist-counts, readme-counts, publication-readiness,
    // issue-template-labels, positive-controls, contract-enums and the rest --
    // had never once been run against a materialised tree. Fixing
    // private-material moved the wall exactly one step, to
    // check-dangling-refs.mjs, and nine were still dark. A chain of
    // independent assertions that stops at the first red reports health over
    // ground it never walked, which is the sentence RULE 3 fails the build
    // with.
    //
    // So a failure here is RECORDED and the lane CONTINUES. Nothing is
    // softened: a missing-file failure still fails the gate, a pre-existing one
    // is still printed as somebody's red, and both are still named under
    // COVERAGE. The only thing that changes is that the fifteen gates behind
    // the first red now get run.
    independent: true,
    // NOT A LIST — derived above, from every `node .github/scripts/*.mjs` the
    // workflows actually run, in workflow order, arguments carried across.
    //
    // Four literal entries used to sit here, and that is exactly how
    // check-tls-floor.mjs and check-nist-counts.mjs — both written, both wired
    // into ci.yml, one of them RED — went unrun by this gate while it printed
    // OK (FINISH.md P0-59). Adding a gate script to a workflow now adds it
    // here, with no edit to this file and no opportunity to forget.
    //
    // These import only node: builtins, so they run in a bare tree with no
    // package install; that is why the lane is in the fast tier. A future gate
    // script that needs dependencies will fail here loudly rather than be
    // quietly skipped, which is the right way round.
    steps: derivedGateSteps,
  },
  {
    id: 'go',
    tier: 'fast',
    cwd: 'go-server',
    label: 'Go server',
    requires: 'go',
    // `go build ./...` is the compile assertion from ci.yml's go-test job, and
    // it is what fails when a .go file is not in the repository.
    //
    // `go test ./...` USED TO BE DELIBERATELY ABSENT, on the argument that it
    // takes fifteen minutes and CI already runs it from an actions/checkout.
    // P0-59 is what that argument cost: on 2026-08-25 this gate exited 0 over
    // thirteen steps in a clone where `go test ./...` was failing, because
    // go-server/openapi-undocumented.txt — a fixture openapi_contract_test.go
    // READS — had been caught by an ignore rule. `go build` cannot see that
    // class at all. A missing test fixture is a missing file, which is this
    // gate's entire question.
    //
    // It is in the full tier because of the fifteen minutes: the PR path
    // (--tier=fast) is unchanged, and the nightly and release lanes get it.
    //
    // reRunnable: build and vet write only to the shared build cache. `go test`
    // is marked NOT re-runnable because a test may write inside its own package
    // directory, and classify() would re-run it against the developer's live
    // checkout.
    steps: [
      { cmd: ['go', 'build', './...'], reRunnable: true },
      { cmd: ['go', 'vet', './...'], reRunnable: true },
      // scratchTmp: NOT a workaround, a correction. This gate materialises the
      // repository under os.TempDir(), and six tests in internal/security
      // assert a precondition that is FALSE for any checkout living there:
      // IsProductionAuditPath() classifies everything under os.TempDir() as
      // scratch (audit_writeguard.go), so the write-guard tests cannot build a
      // production-like path and t.Fatalf with "test setup is wrong".
      //
      // A real clone is not inside the temp directory, so a run that let those
      // six fail would be this gate reporting a defect it created itself —
      // which is the same class of lie as reporting health it did not measure.
      // Pointing Go's temp directory at a sibling of the materialised tree
      // restores the relationship a real checkout has, and changes nothing else.
      //
      // -short: FINISH.md P0-128. THIS STEP COULD NOT PASS ON ANY TREE.
      //
      //   panic: test timed out after 10m0s
      //   FAIL  github.com/thornveil-ai/rigrun/internal/orchestrator  602.611s
      //
      // reproduced verbatim at HEAD on 2026-08-27. `go test` has a DEFAULT
      // per-binary timeout of ten minutes, and internal/orchestrator takes
      // about 1800s (34B re-measured it; the P4-31 row's 838s was wrong by
      // 2x). So this step's own timeout was shorter than the suite it runs,
      // and it reported `panic: test timed out` — which reads as a HANG — on a
      // completely healthy tree, forever. P0-118 names this check as THE
      // verification for the whole publish; a gate that cannot pass certifies
      // nothing, and one everybody knows is red is one nobody reads.
      //
      // -short takes internal/orchestrator from 1800s to 0.583s. The fix
      // already existed (internal/orchestrator/slowtest_test.go, which marks
      // all 32 real-toolchain tests) and this gate simply did not use it.
      //
      // WHAT -short COSTS HERE, checked rather than assumed. The 32 skipped
      // tests shell out to the genuine Go toolchain in a SCRATCH MODULE; grep
      // for os.ReadFile / os.Open / testdata outside t.TempDir() across
      // internal/orchestrator/*_test.go returns nothing, so not one of them
      // reads a repository fixture. This lane's question is "is every file
      // needed to build present in git", and -short still COMPILES and
      // type-checks every package including those tests. The case that put
      // `go test` in this lane at all — openapi_contract_test.go reading the
      // untracked go-server/openapi-undocumented.txt (P0-59) — carries no
      // testing.Short() guard and still runs. So does its routingapi sibling.
      //
      // CI is unaffected and keeps the full signal: no line in
      // .github/workflows/ passes -short. Checked, not assumed.
      //
      // -timeout is explicit at 20m so that a future package which grows past
      // the default reports a number somebody chose, and canonCmd() drops both
      // flags, so lane parity with ci.yml's `go test ./...` is unchanged.
      {
        cmd: ['go', 'test', '-short', '-timeout', '20m', './...'],
        reRunnable: false,
        tier: 'full',
        scratchTmp: true,
      },
    ],
  },
  {
    id: 'desktop',
    tier: 'full',
    cwd: 'rigrun-desktop',
    label: 'desktop lane (mirrors ci.yml desktop-frontend)',
    requires: 'npm',
    // reRunnable marks the steps that are safe to repeat in the DEVELOPER'S
    // working tree in order to classify a failure (see classify(), below).
    // `npm ci` deletes and reinstalls node_modules and `npm run build` writes
    // .next/ — neither may ever be re-run against somebody's live checkout, so
    // a failure in those is reported as unclassified rather than guessed at.
    // `npm run test` can write vitest snapshots, so it is excluded too.
    steps: [
      // FINISH.md P0-128, second half — and the row's diagnosis of it was
      // WRONG, so this note corrects it rather than repeating it. The failure
      // was read as "an npm USAGE dump … this is how the flags are passed, not
      // a missing file — likely a workspace-root invocation". It is neither.
      // The usage dump is the FOOTER npm prints after an EUSAGE error, and the
      // error is the first line above it:
      //
      //   npm error code EUSAGE
      //   npm error `npm ci` can only install packages when your package.json
      //   and package-lock.json … are in sync.
      //   npm error Missing: @floating-ui/dom@1.8.0 from lock file
      //   npm error Invalid: lock file's @floating-ui/core@1.7.5 does not
      //             satisfy @floating-ui/core@1.8.0
      //
      // rigrun-desktop/package-lock.json was tracked, as the row says, and out
      // of sync with package.json, which the row rules out. `npm install
      // --package-lock-only --legacy-peer-deps` reconciled it (+54/-237 lines:
      // one added @floating-ui/dom, and the electron-builder-squirrel-windows
      // PEER tree dropped, which --legacy-peer-deps does not install and
      // electron-builder.yml does not target — it builds nsis).
      //
      // THIS WAS NOT ONLY THIS GATE. Every `npm ci --legacy-peer-deps` in
      // .github/workflows/ — ci.yml, e2e.yml x4, release.yml, deploy-demo.yml
      // — takes the same lock file and would have failed the same way.
      { cmd: ['npm', 'ci', '--legacy-peer-deps', '--no-audit', '--no-fund'], reRunnable: false },
      { cmd: ['npm', 'run', 'orphans'], reRunnable: true },
      // WAVE 65C. The six steps marked below were RULE 3 violations: ci.yml's
      // desktop-frontend job ran them and this lane did not, so every
      // --tier=full run printed a green tick over six gates it had not walked.
      // None needed an excuse -- all six are node scripts over the tree that
      // `npm ci` two lines above has already prepared, and the whole block
      // costs seconds. The cheap answer here was the correct one, so it is the
      // one taken: a lane, not a reason.
      //
      // wiring:gate reads ../go-server as well as this tree, which is the point
      // of running it in a MATERIALISED clone: an untracked Go file breaks it
      // here rather than on a stranger's machine.
      { cmd: ['npm', 'run', 'wiring:gate'], reRunnable: true },
      // P3-307 / P0-920. Wired into ci.yml in the same wave that added them
      // here: both were RULE 4 findings -- gates `npm run check` runs that no
      // workflow ran. paging:gate reads the Go route table, so like
      // wiring:gate it is a cross-tree assertion and the materialised clone is
      // the interesting place to make it.
      { cmd: ['npm', 'run', 'address:gate'], reRunnable: true },
      { cmd: ['npm', 'run', 'paging:gate'], reRunnable: true },
      { cmd: ['npm', 'run', 'spec:gate'], reRunnable: true },
      // P0-261. The other half of spec:gate: a spec can be collected by exactly
      // one runner and still be unable to fail.
      { cmd: ['npm', 'run', 'spec:conditional-gate'], reRunnable: true },
      // P0-156 / P0-1632. e2e-write-gate READS the Playwright configs, which is
      // why a materialised tree is the right subject: a config that is not in
      // git is a config this gate cannot police, and that absence shows up here
      // and nowhere else.
      { cmd: ['npm', 'run', 'e2e:write-gate'], reRunnable: true },
      { cmd: ['npm', 'run', 'harness-config:gate'], reRunnable: true },
      { cmd: ['npm', 'run', 'i18n:gate'], reRunnable: true },
      // P0-600. Self-test FIRST and as its own step, exactly as ci.yml orders
      // them: a scanner that has gone blind reports a clean repository in the
      // same words as a clean one.
      { cmd: ['npm', 'run', 'secret:selftest'], reRunnable: true },
      { cmd: ['npm', 'run', 'secret:gate'], reRunnable: true },
      // P0-1751 / P3-1971. Its subject is a WORKING-TREE WALK rather than git,
      // deliberately -- so in the materialised tree it walks the materialised
      // tree, which is the set a stranger downloads.
      { cmd: ['npm', 'run', 'byte:gate'], reRunnable: true },
      { cmd: ['npm', 'run', 'claims:gate'], reRunnable: true },
      // P0-440. Its subject includes ../go-server and electron/, so it fails
      // here on a source file either half is missing.
      { cmd: ['npm', 'run', 'homework:gate'], reRunnable: true },
      // P0-228 / P0-362. mock-policy-gate has no npm script -- ci.yml and
      // check.mjs both invoke the file directly, and so does this lane, so the
      // three spellings stay one command.
      { cmd: ['node', 'scripts/mock-policy-gate.mjs'], reRunnable: true },
      // WAVE 70D. Same shape as mock-policy-gate above -- no npm script, three
      // callers (ci.yml, check.mjs and here) naming the one file. It belongs in
      // the clone lane for a reason beyond parity: its ceilings live in a
      // TRACKED json beside it, so a materialised run is what proves
      // `scripts/ratchet-ceilings.json` is actually in git. An untracked
      // ceilings file makes the gate exit 2 for a stranger while passing on the
      // author's disk, which is FINISH.md P4-4's eslint-baseline case exactly.
      { cmd: ['node', 'scripts/ratchet-gate.mjs'], reRunnable: true },
      // WAVE 71E, FINISH.md [[P0-3181]] item 7. Third gate in this shape:
      // written into `npm run check` and into no workflow, so RULE 4 caught it
      // within the hour of the fix for the previous instance landing. It is in
      // the clone lane and not merely in ci.yml because its subject is which
      // source trees a tsconfig covers, and a tsconfig that is on the author's
      // disk but not in the index would pass here and cover nothing for a
      // stranger -- the same argument the ratchet-ceilings note above makes.
      { cmd: ['node', 'scripts/tsconfig-coverage-gate.mjs'], reRunnable: true },
      { cmd: ['npm', 'run', 'long-call:gate'], reRunnable: true },
      // FINISH.md P0-660. Runs on a fresh clone deliberately, and it is one of
      // the few gates where the fresh clone is the MORE interesting run: the
      // launch ledger it pins verdicts against is gitignored, so a materialised
      // tree is exactly the state a stranger has, and the gate must degrade to
      // "ledger absent, rules A/B/D still ran" rather than exit 2 for everyone
      // who clones the repository. If it ever stops doing that, this lane goes
      // red on a fresh clone while passing here, which is the right way round.
      { cmd: ['npm', 'run', 'public-claims:selftest'], reRunnable: true },
      { cmd: ['npm', 'run', 'public-claims:gate'], reRunnable: true },
      // FINISH.md P3-308. Runs on a fresh clone because it reads only
      // src/app/globals.css -- no tokens, no build, no browser -- and because
      // the check it replaces had ZERO live callers: its only invocation was
      // rigrun-desktop/.github/workflows/design-system.yml, which
      // .gitignore:339 excludes, so it had never executed anywhere.
      { cmd: ['npm', 'run', 'contrast:gate'], reRunnable: true },
      { cmd: ['npm', 'run', 'lint:gate'], reRunnable: true },
      { cmd: ['npx', 'tsc', '--noEmit'], reRunnable: true },
      { cmd: ['npx', 'tsc', '-p', 'electron/tsconfig.json', '--noEmit'], reRunnable: true },
      // P3-155 / P3-301. The THIRD TypeScript project, and the one that drifted
      // to 17 errors while the tree read green, because nothing ran it. ci.yml
      // gained the step; this lane had not.
      {
        cmd: ['npx', 'tsc', '-p', 'electron/tsconfig.tests.json', '--noEmit'],
        reRunnable: true,
      },
      // P1-42, run on its own and before the suite so a stale generated file is
      // named in the log rather than buried in it. ci.yml runs this same
      // assertion as its own step; RULE 3 is what noticed it was missing here.
      {
        cmd: ['npx', 'vitest', 'run', 'packages/shared/src/__tests__/api-types-generated.test.ts'],
        reRunnable: true,
      },
      { cmd: ['npm', 'run', 'build'], reRunnable: false },
      // release.yml builds the Electron main/preload bundle after the Next
      // build; a missing electron/ source file fails here rather than during a
      // tagged release.
      { cmd: ['npm', 'run', 'build:electron'], reRunnable: false },
      // FINISH.md P4-19. The tracked Storybook did not run, for two independent
      // reasons, and neither was visible from anywhere: the config listed
      // @storybook/addon-essentials at 8.6.14 against a 10.2.17 core (Storybook
      // 9 folded essentials into core, so the build died on `No matching export
      // ... for import "Icons"`, SB_CORE-SERVER_0004), and package.json had no
      // storybook script at all — there was no command to discover it with.
      //
      // The only thing in the repository that ever referenced a Storybook build
      // was rigrun-desktop/.github/workflows/design-system.yml, which sits under
      // a sub-directory .gitignore excludes and GitHub never reads. That job has
      // never run once. This step is the first real gate on it, and because it
      // runs against a MATERIALISED CLONE, an untracked .storybook file fails
      // here rather than on a stranger's machine.
      { cmd: ['npm', 'run', 'build-storybook'], reRunnable: false },
      // LAST ON PURPOSE, AND THE REASON IS A FINDING, NOT A PREFERENCE (wave 65C).
      //
      // ci.yml runs the unit suite before the builds. Here it runs after, because
      // a failing step BREAKS the lane and everything below it is then never
      // walked -- and this step cannot pass in a materialised tree for a
      // structural reason that no amount of `git add` fixes.
      //
      // THE ORDERING IS PERMANENT. FINISH.md P0-279, OWNER DECISION TAKEN
      // 2026-09-21 (Jesse): the desktop audit corpus stays OUT of the public
      // repository, permanently. It is a prioritised 176-finding map of the
      // product's own attack surface, which is the clearest possible
      // replication manual. The corpus is version-controlled off the public
      // tree, in the private ledger repository, so nothing is unversioned; the
      // three FIRST-PARTY risk acceptances the product actually depends on were
      // extracted to the tracked rigrun-desktop/docs/adr/0003-csp-risk-acceptances.md
      // (P0-2481) and a clone has those. (The path is written from the REPO
      // ROOT on purpose: this file lives in .github/scripts/, and the first
      // draft of this comment said `docs/adr/...`, which check-dangling-refs
      // correctly failed -- it resolves a cited path against the citing file's
      // directory and then the repo root, and neither of those is
      // rigrun-desktop/. A reader following the short form lands nowhere.)
      // This comment used to say "when the posture is
      // decided it can move back". It is decided. It does not move back.
      //
      // WHAT WAS MEASURED, AND WHEN -- because the reason recorded here has
      // already gone stale once and a stale reason is a hole with better
      // manners (WAVES.md, wave 65):
      //
      //   2026-09-20, --tier=full: 4 test files / 6 tests failed, because they
      //   graded the product against rigrun-desktop/audit/ -- KEEP-PRIVATE
      //   manifest material that must never be in a clone -- plus one file
      //   depending on resources/backend/rigrun-server.exe, a gitignored build
      //   artefact.
      //
      //   2026-09-22, wave 69E, re-measured STATICALLY and only for the audit
      //   half: ZERO tracked files under rigrun-desktop/ construct a runtime
      //   path into audit/ any more. 66A moved the acceptances to the ADR and
      //   66B made the tests stop reading the corpus; the only surviving
      //   mention is an assertion on an error-message string. So the audit half
      //   of the 2026-09-20 reason NO LONGER HOLDS.
      //
      //   NOT re-measured at wave 69: the gitignored-binary half, and therefore
      //   the live failing-file count. This is exit-2 shaped and is written as
      //   such rather than guessed -- a comment that replaces a measured figure
      //   with an unmeasured one is the defect this file exists to catch. The
      //   re-measure is one command:
      //       node .github/scripts/check-fresh-clone.mjs --from=head --tier=full
      //   If it reports zero failures here, this step may move back to ci.yml's
      //   position and this block shrinks to the ordering rationale below.
      //
      // WHY LAST, INDEPENDENT OF ALL THAT: with this step in ci.yml's position,
      // the four steps above it -- the Next build, the Electron bundle and
      // Storybook -- had NEVER been reached by a --tier=full run. A known-blocked
      // step standing in front of unwalked ground is a coverage loss disguised as
      // an ordering detail, so the step that cannot pass goes last and the ground
      // behind it gets walked.
      //
      // THIS IS NOT A SKIP. The step still runs and still fails the gate.
      //
      // RE-MEASURED 2026-12-16, on the first release run of the public
      // repository (v0.3.0, --tier=full, ubuntu): 2 test files failed and 558
      // passed. Both failures were the gitignored-binary half recorded above and
      // nothing else: the two P0-2520 real-server suites start
      // resources/backend/rigrun-server and throw "COULD NOT CHECK: no server
      // binary" when it is absent. The audit half is confirmed gone.
      //
      // ci.yml's desktop-frontend job has built that binary immediately before
      // its unit suite for some time. This lane claims to mirror that job and
      // did not, so the release lane -- the only place --tier=full gates a
      // publish -- could not pass. The step below is the same build ci.yml
      // runs, written with `go build -C` because every step in a lane runs from
      // the lane's own directory. The server is BUILT from the materialised
      // tree, never copied from anywhere, so a missing .go file still fails
      // here.
      {
        cmd: [
          'go', 'build', '-C', '../go-server', '-o',
          `../rigrun-desktop/resources/backend/rigrun-server${process.platform === 'win32' ? '.exe' : ''}`,
          './cmd/serve/',
        ],
        reRunnable: false,
      },
      { cmd: ['npm', 'run', 'test'], reRunnable: false },
    ],
  },
  // THE MOBILE LANE LIVED HERE, AND IT IS GONE ON PURPOSE (FINISH.md P5-9).
  //
  // It ran `flutter pub get` + `dart run build_runner build` + a scoped
  // `flutter analyze` inside rigrun_mobile/, and it was the ONLY coverage that
  // tree ever had -- no workflow in .github/workflows/ mentioned flutter. It is
  // what caught P0-46 (an unanchored `audit/` deleting lib/core/audit/ from the
  // repository) and P3-14 (a fresh clone with no generated code at all: 917
  // analyzer issues, because *.g.dart and *.freezed.dart are ignored and no
  // workflow had ever run the generator).
  //
  // rigrun_mobile/ is now its own repository, so there is nothing here to clone
  // and nothing here to build. The lane was DELETED rather than left to report
  // `skipped (absent)`, because a lane that can never run reads like coverage
  // and is the exact failure mode HOLE B was written to name.
  //
  // WHAT THIS COSTS, STATED PLAINLY: the mobile tree no longer has a
  // clone-completeness gate from this repository. In rigrun-mobile that job now
  // belongs to its own flutter_tests.yml, which DOES run `flutter pub get`,
  // build_runner and analyze on every push from a real actions/checkout -- i.e.
  // from a clone. That is stronger coverage than this lane was, because it runs
  // on every PR rather than only under --tier=full with a local toolchain.
  // HOLE B is therefore closed for mobile, not merely relocated.
];

// ===========================================================================
// RULE 3 — LANE PARITY. Everything CI runs, this gate runs too, or says why.
//
// FINISH.md P0-59. The failure this rule exists for is not "a gate was wrong",
// it is "a gate was ABSENT and nothing noticed". check-tls-floor.mjs and
// check-nist-counts.mjs were written, wired into ci.yml, and never added to the
// lane table here; `go test ./...` and `go vet ./...` were never here either.
// The result was a fresh-clone verdict of OK, in a clone where three of those
// four were failing.
//
// So the assertion is set-shaped rather than value-shaped: the union of what
// the LANES run has to be a SUPERSET of what the workflows run. A CI step with
// no lane entry and no excuse is a build failure, here, before the commit.
// ===========================================================================

const laneKeys = new Set();
for (const lane of LANES) {
  for (const step of lane.steps) laneKeys.add(`${lane.cwd}|${canonCmd(step.cmd.join(' '))}`);
}

const parityCovered = [];
const parityExcused = [];
const seenParity = new Set();
for (const e of census) {
  const key = canonCmd(e.cmd);
  const id = `${e.wd}|${key}`;
  if (seenParity.has(id)) continue;
  seenParity.add(id);

  const excuse = excuseFor(key);
  if (excuse) { parityExcused.push({ id, why: excuse.why }); continue; }
  if (laneKeys.has(id)) { parityCovered.push(id); continue; }
  const by = subsumes(laneKeys, key, e.wd);
  if (by) { parityCovered.push(`${id}  (covered by ${by})`); continue; }

  fail(
    3,
    `${e.file}:${e.line} (job "${e.job}") runs \`${e.cmd}\` in ${e.wd}/, and no lane in this\n` +
      '      gate runs it.\n' +
      '      A fresh-clone check that runs LESS than CI reports health over ground it never\n' +
      '      walked. Either add the step to LANES, or add an entry to CI_STEPS_NOT_RUN_HERE\n' +
      '      with a written reason — which is printed under COVERAGE on every run, so the\n' +
      '      decision stays visible instead of becoming a silent hole.'
  );
}

// ===========================================================================
// RULE 4 — EVERY ADVERTISED GATE HAS AN AUTOMATED LANE.
//
// FINISH.md P0-59, second half. `npm run check` is this project's own list of
// what it checks, and two of its eight gates — spec:gate and i18n:gate — ran in
// no workflow at all. Separately, NOTHING in .github/workflows/ named
// playwright, e2e, reachability or qa: while the README advertised a
// Playwright suite and the reachability crawl was the instrument that measured
// which product surfaces render.
//
// A gate a human has to remember to type is not automated, and the record shows
// exactly what happens to it: rigrun-desktop/scripts/check.mjs's own header
// records that people stopped typing `npm run check` when it short-circuited,
// and the rule that would have caught the hooks crash sat in the config
// unexecuted for months.
//
// WHY THE RULE IS SCOPED TO THESE TWO SETS. The tempting version — "every .mjs
// under scripts/ must run in CI" — immediately needs excuses for
// spa-fallback.mjs, notarize.js, extract-cert-pins.mjs and half a dozen more
// build helpers, and an excuse table IS the hand-maintained list this whole
// item is about. Both sets below are instead derived from artefacts that mean
// "this is a check": check.mjs's own GATES array, and the Playwright configs,
// which exist for no purpose other than collecting tests.
// ===========================================================================

const DESKTOP = 'rigrun-desktop';

function npmScripts(dirRel) {
  const abs = join(repoRoot, dirRel.split('/').join(sep), 'package.json');
  if (!existsSync(abs)) return {};
  try {
    return JSON.parse(readFileSync(abs, 'utf8')).scripts ?? {};
  } catch {
    return {};
  }
}

/** The gate scripts `npm run check` runs, read from check.mjs rather than copied. */
function checkRunnerGates() {
  const abs = join(repoRoot, DESKTOP.split('/').join(sep), 'scripts', 'check.mjs');
  if (!existsSync(abs)) return null;
  const src = readFileSync(abs, 'utf8');
  const m = src.match(/const GATES\s*=\s*\[([\s\S]*?)\n\];/);
  if (!m) return null;
  return [...m[1].matchAll(/['"](scripts\/[A-Za-z0-9._-]+\.mjs)['"]/g)].map((x) => x[1]);
}

const desktopScripts = npmScripts(DESKTOP);
const checkGates = checkRunnerGates();
if (checkGates === null) {
  fail(
    4,
    `${DESKTOP}/scripts/check.mjs has no readable GATES array.\n` +
      '      This rule derives the advertised gate list from that array. If the file moved or\n' +
      '      its shape changed, this rule has gone blind and is reporting nothing — which is\n' +
      '      the failure mode it exists to prevent, so it fails loudly instead.'
  );
}

/** Every command the workflows ultimately execute, npm-run indirection resolved. */
function executedCommands() {
  const out = new Set();
  const visit = (body, depth) => {
    if (depth > 4) return;
    for (const line of body.split(/&&|;/)) {
      const c = line.trim().replace(/\s+/g, ' ');
      if (!c) continue;
      out.add(c);
      const run = c.match(/^npm run ([A-Za-z0-9:_-]+)/);
      if (run && desktopScripts[run[1]]) visit(desktopScripts[run[1]], depth + 1);
      // check.mjs invokes its gates as `node <script>` from an array, not from
      // a shell string, so the text expansion above cannot see them. Read them
      // from the array instead of assuming.
      if (/^node scripts\/check\.mjs\b/.test(c) && checkGates) {
        for (const g of checkGates) out.add(`node ${g}`);
      }
    }
  };
  for (const e of census) {
    if (e.wd !== DESKTOP && e.wd !== '.') continue;
    visit(e.cmd, 0);
  }
  return out;
}

const executed = executedCommands();
const ruleFourCovered = [];

for (const g of checkGates ?? []) {
  // The npm script name, if one exposes this gate — better diagnostics, and it
  // is what a person would add to a workflow.
  //
  // Matched on the SCRIPT PATH, not on the whole command line: `npm run
  // orphans` is `node scripts/orphan-check.mjs --report` while check.mjs runs
  // the same file without --report, and an equality test called that gate
  // unlanded when it has run in ci.yml since P4-5. The flags are a different
  // question from whether a lane exists.
  const named = (body) => typeof body === 'string' && body.includes(g);
  const scriptName = Object.entries(desktopScripts).find(([, body]) => named(body))?.[0];
  if ([...executed].some((c) => c.includes(g))) {
    ruleFourCovered.push(`${g}${scriptName ? ` (npm run ${scriptName})` : ''}`);
    continue;
  }
  fail(
    4,
    `${DESKTOP}/${g} is a gate \`npm run check\` runs, and NO workflow runs it.\n` +
      `      Nothing in .github/workflows/ executes it, directly or through an npm script.\n` +
      (scriptName
        ? `      Add \`npm run ${scriptName}\` to a job in .github/workflows/, in ${DESKTOP}/.\n`
        : `      Add \`node ${g}\` to a job in .github/workflows/, in ${DESKTOP}/.\n`) +
      '      A gate a person has to remember to type is not automated. check.mjs\'s own header\n' +
      '      records what happens next: people stopped typing it, and the rule that would\n' +
      '      have caught the hooks crash sat unexecuted in the config for months.'
  );
}

// Playwright configs. Each exists to collect a set of specs; a config no
// workflow names is a suite that has never run in CI, which is FINISH.md P4-13
// with the polarity reversed — there the specs had no runner, here the runner
// has no lane.
const pwConfigs = [...tracked].filter((p) =>
  /^rigrun-desktop\/playwright[A-Za-z0-9._-]*\.config\.ts$/.test(p)
);
// ---------------------------------------------------------------------------
// THE RUNNER IS NOT ALWAYS SPELLED `playwright test` (wave 65C).
//
// This rule used to accept only a literal `playwright test` on the command
// line, and it reported THREE configs as having no lane: playwright.config.ts,
// playwright.qa.config.ts and playwright.reachability.config.ts. All three are
// false. e2e.yml runs every one of them:
//
//   e2e.yml:106  npm run e2e             -> node scripts/e2e-run.mjs
//   e2e.yml:211  npm run qa:reachability -> node scripts/e2e-run.mjs --config=playwright.reachability.config.ts
//   e2e.yml:256  npm run qa:dead-controls
//                   -> node scripts/e2e-run.mjs --config=playwright.qa.config.ts ...
//
// scripts/e2e-run.mjs spawns `node node_modules/@playwright/test/cli.js test`
// and forwards its arguments. It exists so a missing hook reports COULD NOT
// CHECK instead of a vacuous pass -- so the repository stopped writing the two
// words this rule was matching on, and the rule went blind the day the wrapper
// landed. It did not report going blind; it reported three live suites as dead
// coverage, and the remedy it printed is "delete it".
//
// That is the failure mode this whole file opens by naming -- a gate that can
// only catch a reference it knows how to recognise -- arriving in the gate
// itself. So the wrapper is DERIVED, not listed: any script under
// rigrun-desktop/scripts/ that names @playwright and spawns a literal 'test'
// argument is a Playwright entry point, and a workflow command that invokes one
// counts exactly as `playwright test` does. Rename the wrapper and this still
// works; stop spawning Playwright from it and it correctly stops counting.
// ---------------------------------------------------------------------------
function playwrightWrappers() {
  const dir = join(repoRoot, DESKTOP.split('/').join(sep), 'scripts');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!/\.(mjs|cjs|js)$/.test(f)) continue;
    let src;
    try {
      src = readFileSync(join(dir, f), 'utf8');
    } catch {
      continue;
    }
    // Both halves are required: naming @playwright alone is what e2e-write-gate
    // does (it READS the configs), and spawning 'test' alone is any test runner.
    if (!src.includes('@playwright')) continue;
    if (!/spawn\w*\([^;]*['"]test['"]/.test(src)) continue;
    out.push(`scripts/${f}`);
  }
  return out;
}
const pwWrappers = playwrightWrappers();
const pwCommands = [...executed].filter(
  (c) =>
    /(^|\s)(npx\s+)?playwright\s+test\b/.test(c) || pwWrappers.some((w) => c.includes(w))
);
for (const cfg of pwConfigs) {
  const base = cfg.slice(`${DESKTOP}/`.length);
  const named = pwCommands.some((c) => c.includes(base));
  // A bare `playwright test` with no --config uses playwright.config.ts.
  const isDefault = base === 'playwright.config.ts';
  const byDefault = isDefault && pwCommands.some((c) => !/--config[= ]/.test(c));
  if (named || byDefault) { ruleFourCovered.push(`${cfg}`); continue; }
  fail(
    4,
    `${cfg} is a Playwright config that NO workflow runs.\n` +
      '      Nothing in .github/workflows/ names it, directly or through one of this\n' +
      `      repository's Playwright wrappers (${pwWrappers.join(', ') || 'none found'}), and\n` +
      '      nothing runs a bare `playwright test` that would pick it up, so every spec it\n' +
      '      owns has never executed in CI.\n' +
      '      A test suite with no automated lane is FINISH.md P4-13 in reverse: there the\n' +
      '      spec files had no runner; here the runner has no lane. Either give it a job or\n' +
      '      delete it — a config that cannot run reads like coverage.'
  );
}

// --------------------------------------------------------------- rule 3/4 report
const rule3Failed = failures.some((f) => f.rule === 3);
const rule4Failed = failures.some((f) => f.rule === 4);
console.log(
  `  RULE 3  ${rule3Failed ? 'FAIL' : 'ok  '}  ` +
    `${seenParity.size} distinct CI step(s) across ${new Set(census.map((c) => c.file)).size} workflow(s): ` +
    `${parityCovered.length} run here, ${parityExcused.length} excused with a reason`
);
console.log(
  `  RULE 4  ${rule4Failed ? 'FAIL' : 'ok  '}  ` +
    `${ruleFourCovered.length} advertised gate(s)/runner(s) have an automated lane ` +
    `(${(checkGates ?? []).length} from \`npm run check\`, ${pwConfigs.length} Playwright config(s))`
);

// Every excuse is a coverage gap, and is printed as one. An excuse that stops
// being read is an excuse that has become a hole.
for (const x of parityExcused) {
  const [wd, cmd] = x.id.split('|');
  notCovered.push(`CI runs \`${cmd}\` in ${wd}/ and this gate does not — ${x.why}`);
}

if (STATIC_ONLY) {
  if (failures.length) {
    console.error(`\n[check:fresh-clone] FAILED — ${failures.length} violation(s)\n`);
    for (const f of failures) console.error(`  RULE ${f.rule}: ${f.msg}\n`);
    console.error(
      '  NOTE: --static-only ran the three STATIC rules and NOTHING ELSE. Nothing\n' +
        '  was materialised and nothing was built, so a missing file that no workflow\n' +
        '  or package script names by literal path is still invisible. Run without\n' +
        '  --static-only to materialise the tree and build it.\n'
    );
    process.exit(1);
  }
  console.log(
    `\n[check:fresh-clone] STATIC RULES OK — ${rule1Checked} reference(s) tracked, ` +
      `${seenParity.size} CI step(s) accounted for, ${ruleFourCovered.length} advertised gate(s) lane'd.\n` +
      '  NOT COVERED: this was static analysis only. Nothing was materialised and\n' +
      '  nothing was built. Run without --static-only for the real check.'
  );
  process.exit(0);
}

// ===========================================================================
// RULE 2 — materialise, then RUN. The check that has no rule to get wrong.
// ===========================================================================
const scratch = mkdtempSync(join(tmpdir(), 'rigrun-freshclone-'));
const dest = join(scratch, 'repo');
let materialisedCount = 0;

process.on('exit', () => {
  if (KEEP) return;
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* a locked file on Windows is not worth failing the gate over */
  }
});

const t0 = Date.now();
if (FROM === 'head') {
  // The literal thing. file:// (not a plain path) so git uses the transport
  // rather than an optimised local copy, and --no-hardlinks so the result
  // cannot share objects with the source repository.
  const url = `file://${repoRoot.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}`;
  git(['clone', '--quiet', '--depth', '1', '--no-hardlinks', url, dest]);
  // WAVE 70D, FINISH.md [[P3-2503]]. CARRY THE **UPSTREAM** ORIGIN, NOT THE
  // IMMEDIATE ONE.
  //
  // `git clone` does set an origin here, so the --from=index hole below does
  // not apply -- and that is exactly what made this one invisible. The origin
  // it sets is `file:///C:/rigrun`, a real remote that is not a github.com
  // remote, so every gate that asks WHICH REPOSITORY IT IS IN gets a confident
  // wrong answer instead of an absent one. 66B measured both
  // check-issue-template-labels.mjs and check-publication-readiness.mjs
  // exiting 2 inside a worktree clone while passing at the repository root,
  // for that single cause.
  //
  // An absent origin is a "could not check"; a LOCAL PATH origin is worse,
  // because it is answerable and the answer is wrong. So the real upstream is
  // written over it, which is what a stranger's clone actually has. Nothing is
  // fetched and nothing is pushed: `git remote set-url` writes one config line.
  const upstream = git(['remote', 'get-url', 'origin'], { allowFail: true });
  if (upstream.status === 0 && upstream.stdout.trim()) {
    git(['remote', 'set-url', 'origin', upstream.stdout.trim()],
      { cwd: dest, allowFail: true });
  }
  materialisedCount = git(['ls-files'], { cwd: dest }).stdout.split('\n').filter(Boolean).length;
} else {
  // The next commit, without committing. Three git commands, no interpretation.
  //
  //   1. copy the real index to scratch — nothing below writes the real one
  //   2. `git add -u` against the scratch index: tracked files take their
  //      working-tree content, and working-tree deletions are staged. This is
  //      the -a in `git commit -a`. It never adds an untracked file, which is
  //      exactly the property under test.
  //   3. `git checkout-index -a` writes that index out to a fresh directory.
  //
  // `git add -u` writes blobs into .git/objects. That is additive, unreferenced
  // and garbage-collectable; it does not touch refs, HEAD, the real index or
  // the working tree. Safe to run while other work is in progress.
  // checkout-index --prefix does not create the root itself, and it wants a
  // forward-slash prefix with a trailing separator on every platform.
  mkdirSync(dest, { recursive: true });
  const scratchIndex = join(scratch, 'index');
  copyFileSync(join(repoRoot, '.git', 'index'), scratchIndex);
  const env = { GIT_INDEX_FILE: scratchIndex };
  // CRLF advisories on a repo this size are hundreds of lines of noise and are
  // not findings; surface stderr only if the command actually fails.
  const add = git(['add', '-u'], { env, allowFail: true });
  if (add.status !== 0) {
    console.error(`[check:fresh-clone] git add -u (scratch index) failed:\n${add.stderr}`);
    process.exit(2);
  }
  const prefix = `${dest.replace(/\\/g, '/')}/`;
  const co = git(['checkout-index', '-a', `--prefix=${prefix}`], { env, allowFail: true });
  if (co.status !== 0) {
    console.error(`[check:fresh-clone] git checkout-index failed:\n${co.stderr}`);
    process.exit(2);
  }
  materialisedCount = git(['ls-files', '-z'], { env }).stdout.split('\0').filter(Boolean).length;

  // Make the result a real repository. Some gates are ABOUT tracked files —
  // check-licence.mjs refuses to run outside a checkout precisely so it can
  // never silently fall back to a directory walk and check a different set —
  // and a bare checkout-index output has no .git at all.
  //
  // `add -A --force` is deliberate. Without --force, git would re-apply the
  // materialised .gitignore to files that are legitimately tracked upstream
  // (ignore rules never affect already-tracked files), and the new repository's
  // index would be a SUBSET of what was materialised. That would quietly hide
  // exactly the files this gate exists to find. With --force, the temp
  // repository's tracked set is precisely the set of files that were written.
  git(['init', '--quiet'], { cwd: dest });
  git(['add', '-A', '--force'], { cwd: dest, allowFail: true });

  // AND IT NEEDS AN ORIGIN, BECAUSE A CLONE HAS ONE (wave 65C).
  //
  // `git init` produces a repository with no remote. --from=head does not have
  // this problem -- `git clone` sets origin -- so a gate that asks which
  // repository it is in passed there and exited 2 here, in the DEFAULT mode,
  // for a reason that is a property of how this script builds its tree and not
  // a property of the repository.
  //
  // Measured 2026-09-20, the moment the gates lane stopped breaking at the
  // first red (see LANES): check-issue-template-labels.mjs exited 2 with
  // `no origin remote -- cannot tell which repository to ask`, and this gate
  // reported it as a MISSING FILE, which is a confident wrong finding of
  // exactly the kind that costs a gate its reader.
  //
  // Carrying the real origin URL across is not a workaround, it is the
  // accurate thing: a clone of this repository HAS that origin, so the
  // materialised tree should too. Nothing is fetched and nothing is pushed --
  // `git remote add` writes one line of local config.
  const originUrl = git(['remote', 'get-url', 'origin'], { allowFail: true });
  if (originUrl.status === 0 && originUrl.stdout.trim()) {
    git(['remote', 'add', 'origin', originUrl.stdout.trim()], { cwd: dest, allowFail: true });
  }
}
const materialiseSecs = ((Date.now() - t0) / 1000).toFixed(1);
console.log(
  `  RULE 2  ..    materialised ${materialisedCount} file(s) from ${
    FROM === 'head' ? 'a clone of HEAD' : 'the index + working tree'
  } in ${materialiseSecs}s`
);

// --------------------------------------------------------------- the lanes
const has = (bin) =>
  spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8' })
    .status === 0;

/**
 * A temp directory that is NOT an ancestor of the materialised tree, for steps
 * marked scratchTmp. See the go lane's `go test` entry for why that matters.
 */
const goScratchTmp = join(scratch, 'tmp');

function runStep(cmd, root, lane, step) {
  let env = process.env;
  if (step?.scratchTmp) {
    mkdirSync(goScratchTmp, { recursive: true });
    env = { ...process.env, TMPDIR: goScratchTmp, TMP: goScratchTmp, TEMP: goScratchTmp };
  }
  return spawnSync(cmd[0], cmd.slice(1), {
    cwd: join(root, lane.cwd === '.' ? '' : lane.cwd),
    encoding: 'utf8',
    env,
    shell: process.platform === 'win32', // npm/npx are .cmd shims here
    maxBuffer: 128 * 1024 * 1024,
  });
}

/**
 * A step that fails in the materialised tree has two possible meanings, and
 * conflating them is how a gate loses its signal:
 *
 *   MISSING   it passes in the working tree and fails in the materialised one.
 *             The difference between those two trees is precisely "files that
 *             are not in git", so this IS the P4-15 defect. Fails the gate.
 *
 *   PRE-EXISTING  it fails in both. The repository may well be complete; this
 *             lane is simply red already, and it is red for whoever owns that
 *             gate. Counting it here would make this gate red for reasons that
 *             are not its concern — and lint-gate.mjs already wrote down where
 *             that ends: a gate that is red on a clean checkout stops being
 *             read at all. Reported loudly, does not fail the gate, and the
 *             lane is recorded as NOT COVERED because nothing was learned
 *             about its clone-completeness.
 *
 *   UNKNOWN   the step is not safe to repeat against a live working tree
 *             (npm ci, next build, flutter pub get). Treated as MISSING,
 *             because refusing to fail on an unclassified failure would let a
 *             genuinely absent file through, and labelled so in the output.
 */
function classify(step, lane) {
  if (!step.reRunnable) return 'unknown';
  return runStep(step.cmd, repoRoot, lane, step).status === 0 ? 'missing' : 'pre-existing';
}

let stepsRun = 0;
for (const lane of LANES) {
  if (lane.tier === 'full' && TIER !== 'full') {
    notCovered.push(`${lane.label} — tier "${lane.tier}", this run was --tier=${TIER}`);
    console.log(`  RULE 2  skip  ${lane.id.padEnd(8)} not in --tier=${TIER}`);
    continue;
  }
  if (!existsSync(join(dest, lane.cwd === '.' ? '' : lane.cwd))) {
    // The directory is not in the materialised tree at all. For a lane that is
    // supposed to exist, that IS the finding.
    fail(
      2,
      `${lane.label}: ${lane.cwd}/ is not present in the materialised tree.\n` +
        `      Every file under it is missing from ${
          FROM === 'head' ? 'HEAD' : 'the index'
        }, so a fresh clone has no such directory.`
    );
    console.log(`  RULE 2  FAIL  ${lane.id.padEnd(8)} ${lane.cwd}/ absent from the tree`);
    continue;
  }
  const needs = lane.requires ? [lane.requires].flat() : [];
  const missing = needs.filter((b) => !has(b));
  if (missing.length) {
    notCovered.push(
      `${lane.label} — ${missing
        .map((b) => `"${b}"`)
        .join(' and ')} not on PATH on this machine, so the lane did not run`
    );
    console.log(`  RULE 2  skip  ${lane.id.padEnd(8)} ${missing.join(', ')} not installed`);
    continue;
  }
  for (const step of lane.steps) {
    const label = step.cmd.join(' ');
    // A step may sit in a HIGHER tier than its lane: `go test ./...` is fifteen
    // minutes inside an otherwise thirty-second lane. Skipping it is recorded as
    // a coverage gap, never as a pass.
    if (step.tier === 'full' && TIER !== 'full') {
      notCovered.push(
        `${lane.label} step \`${label}\` — step tier "full", this run was --tier=${TIER}`
      );
      console.log(`  RULE 2  skip  ${lane.id.padEnd(8)} ${label}  not in --tier=${TIER}`);
      continue;
    }
    const started = Date.now();
    const r = runStep(step.cmd, dest, lane, step);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    stepsRun++;
    if (r.status === 0) {
      console.log(`  RULE 2  ok    ${lane.id.padEnd(8)} ${label}  (${secs}s)`);
      continue;
    }

    const verdict = classify(step, lane);
    // THE LAST FOURTEEN LINES ARE NOT THE INTERESTING ONES, and this gate spent
    // a session proving it: `go test ./...` prints one line per package in
    // package order, so a failure in internal/server is followed by ~70 `ok`
    // lines and the tail reads, in full, as a wall of passes ending in a bare
    // "FAIL". The diagnosis had to be reproduced by hand to learn which package
    // it was — from a gate whose whole subject is output that does not say what
    // it means.
    //
    // So: show the lines that carry the failure if there are any, and fall back
    // to the last fourteen only when nothing matches. The final lines are
    // appended either way, because an exit code sometimes lives there alone.
    const outLines = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/);
    const SIGNIFICANT =
      /^(?:FAIL|--- FAIL|\s*--- FAIL|panic:|\s+Error:|Error:|error[: ]|##\[error\]|\s*\|)|(?:\bFAIL\b\s+\S*\t)|(?:^#\s)|Test.*failed|cannot find|undefined:|no such file|not found/i;
    const hits = outLines.filter((l) => SIGNIFICANT.test(l));
    const chosen = hits.length
      ? [...hits.slice(0, 12), ...(outLines.length > 12 ? ['   ... (last lines)'] : []), ...outLines.slice(-3)]
      : outLines.slice(-14);
    const tail = chosen.map((l) => `        | ${l}`).join('\n');
    const exited = r.status ?? `on signal ${r.signal}`;

    if (verdict === 'pre-existing') {
      console.log(`  RULE 2  red   ${lane.id.padEnd(8)} ${label}  (${secs}s)  PRE-EXISTING`);
      preExisting.push(
        `${lane.label}: \`${label}\` exits ${exited} in the materialised tree AND in your\n` +
          '      working tree, so it is not a missing-file defect — that lane is already red\n' +
          '      and belongs to whoever owns it.\n' +
          `      Last lines:\n${tail}`
      );
      notCovered.push(
        lane.independent
          ? `${lane.label} — \`${label}\` is already red, so nothing was learned about ` +
            'whether the files IT needs are complete in git. The other steps in this ' +
            'lane are independent and still ran.'
          : `${lane.label} — stopped at an already-red step (\`${label}\`), so nothing was ` +
            'learned about whether the rest of that lane is complete in git'
      );
      if (lane.independent) continue;
      break;
    }

    console.log(
      `  RULE 2  FAIL  ${lane.id.padEnd(8)} ${label}  (${secs}s)` +
        (verdict === 'unknown' ? '  (unclassified)' : '')
    );
    fail(
      2,
      `${lane.label}: \`${label}\` exited ${exited} in the materialised tree.\n` +
        (verdict === 'missing'
          ? '      The SAME command passes in your working tree. The only difference between\n' +
            '      those two trees is files that are not in git, so one of them is needed and\n' +
            '      missing.\n'
          : '      This step is not safe to repeat against your live working tree, so it was\n' +
            '      not classified. Treated as a missing file, which is the conservative\n' +
            '      reading; confirm by hand before assuming otherwise.\n') +
        `      Re-run with --keep and inspect ${join(dest, lane.cwd)}\n` +
        `      Last lines:\n${tail}`
    );
    // Downstream only in a pipeline. In an independent lane the next step is a
    // different script asking a different question, and skipping it would turn
    // one finding into fifteen unknowns reported as nothing.
    if (lane.independent) continue;
    break; // the rest of the lane is downstream of this failure
  }
}

// ===========================================================================
// COVERAGE — say plainly what was and was not tested. A gate that prints a
// green tick over ground it never walked is how this class of defect survives.
// ===========================================================================
const modified = git(['diff', '--name-only']).stdout.split('\n').filter(Boolean).length;
const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'])
  .stdout.split('\0')
  .filter(Boolean);

console.log('\n  COVERAGE');
console.log(
  `    tested   ${materialisedCount} file(s), from ${
    FROM === 'head'
      ? 'a --depth 1 clone of HEAD — exactly what a stranger gets'
      : 'the index with working-tree content applied to tracked\n' +
        '             files — exactly what `git commit -a` would publish'
  }`
);
console.log(`    ran      ${stepsRun} build/gate step(s) inside it`);

if (FROM === 'head' && (modified || untracked.length)) {
  notCovered.push(
    `${modified} modified and ${untracked.length} untracked file(s) in the working tree — ` +
      '--from=head tests the last commit, not your desk. Re-run with --from=index.'
  );
}
if (FROM === 'index' && untracked.length) {
  // Not a failure. Excluding these is the entire mechanism of the check. But
  // the developer should see the number, because any one of them being needed
  // is the bug.
  notCovered.push(
    `${untracked.length} untracked file(s) were EXCLUDED on purpose — that exclusion is the ` +
      'test. If the run above is green, none of them are needed to build.'
  );
}
for (const n of notCovered) console.log(`    NOT      ${n}`);

// Printed whether the gate passes or fails. These are real failures; they are
// just somebody else's, and burying them under a green verdict is how a gate
// becomes a rubber stamp.
if (preExisting.length) {
  console.log(`\n  PRE-EXISTING FAILURES — ${preExisting.length}, not counted against this gate\n`);
  for (const p of preExisting) console.log(`  * ${p}\n`);
}

// ------------------------------------------------------------------ verdict
if (failures.length) {
  console.error(`\n[check:fresh-clone] FAILED — ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(`  RULE ${f.rule}: ${f.msg}\n`);
  console.error(
    '  Rules:\n' +
      '    1. every file a workflow step or package script names is in the index\n' +
      '       (cheap text scan; subordinate to rule 2, never a substitute for it)\n' +
      '    2. the repository, materialised elsewhere from git alone, builds and\n' +
      '       passes its own gates (FINISH.md P4-15)\n\n' +
      '  The usual cause is a first-party file that exists on your disk and was\n' +
      '  never `git add`ed, or one an ignore rule matched by accident. Ask git,\n' +
      '  not your eyes:\n' +
      '    git status --short --untracked-files=all <path>\n' +
      '    git check-ignore -v <path>\n'
  );
  process.exit(1);
}

console.log(
  `\n[check:fresh-clone] OK — ${materialisedCount} file(s) materialised from ${
    FROM === 'index' ? 'the index' : 'HEAD'
  }, ` +
    `${stepsRun} step(s) run, ${rule1Checked} build reference(s) verified` +
    (notCovered.length ? `, ${notCovered.length} coverage gap(s) reported above` : '') +
    '.'
);
