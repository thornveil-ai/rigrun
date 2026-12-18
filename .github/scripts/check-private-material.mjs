#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PRIVATE-MATERIAL GATE -- nothing on the KEEP-PRIVATE manifest becomes
// publishable, and no private material leaks into the tracked tree.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P0-630)
// ---------------------------------------------------------------------------
// This repository is going public and is about to accept outside contributors.
// Until now the control on private material has been that the maintainer
// remembers not to commit it. That control does not survive a second
// contributor, and it has already failed three times in ways this repo filed:
//
//   P5-7    `.gitignore:283` hid both desktop release workflows and nobody
//           noticed until someone went looking for them.
//   P4-15   the `shared-test-fixtures/` ignore rule matched more than its own
//           comment claimed, and broke every clone's contract test.
//   P0-279  the entire 17-document desktop audit corpus is untracked, so it
//           exists on one machine and in no commit -- and nobody decided that,
//           it just happened.
//
// Each of those is the SAME mechanism, pointed in whichever direction: an
// ignore rule's effect is not what reading it suggests. So this gate does not
// read `.gitignore`. It EXERCISES it, per file, and it asks the three
// independent questions that a single check cannot cover:
//
//   1. Is the file ignored?          (`git check-ignore`)
//   2. Is the file tracked?          (`git ls-files` -- gitignore does not
//                                     apply to a tracked file at all, so a
//                                     `git add -f` defeats question 1 in
//                                     silence)
//   3. Is the file in the COMMIT?    (`git ls-tree -r HEAD` -- what the world
//                                     actually downloads, which is not the
//                                     index and not the working tree)
//
// Plus a content scan of the tracked tree, and a ratchet on the history
// exposure so it can grow no further while the owner decides what to do about
// the part that is already there.
//
// ---------------------------------------------------------------------------
// WHY THE HISTORY RULE IS A RATCHET AND NOT A FAIL
// ---------------------------------------------------------------------------
// 370 private-material documents are already in this repository's history
// (FINISH.md P5-12, P0-631). Nothing this gate can do removes them -- that is
// a history rewrite, which is the owner's decision. A gate that failed on them
// would be red on every run forever, and P3-215 is the row that records what
// happens next: a gate that is usually red is one people learn to ignore.
//
// So the history rule pins the CURRENT exposure as a number and fails only if
// it GROWS. That makes it a real control over the thing an outside contributor
// can actually do (add the 371st), while leaving the 370 as an explicit,
// recorded, owner-facing decision rather than a permanent red light.
//
// ---------------------------------------------------------------------------
// NON-VACUITY
// ---------------------------------------------------------------------------
// Twelve vacuous gates have been found in this repo's tooling and seven
// instruments were blind to their own headline case. This one assumes it is
// the eighth until `--selftest` says otherwise:
//
//   * An empty manifest, an empty `git ls-files`, an empty `git ls-tree`, a
//     zero-file content scan, or a manifest DIRECTORY with no files under it
//     are all exit 2. "Found nothing" is only a clean when there was something
//     to look at.
//   * A manifest path that is not on disk is exit 2, not a pass. The manifest
//     has lost its subject -- the material may have been MOVED somewhere the
//     ignore rules do not cover, which is precisely the failure.
//   * `--selftest` builds a hostile fixture repository containing one planted
//     violation per rule -- including a `.gitignore` with a negation rule that
//     re-includes a private file, the mechanism this gate exists for -- runs
//     the real rule code against it, and requires EVERY rule to fire. A rule
//     that cannot fire is a rule that proves nothing, and that is exit 2.
//
// ---------------------------------------------------------------------------
// USAGE
// ---------------------------------------------------------------------------
//   node .github/scripts/check-private-material.mjs
//   node .github/scripts/check-private-material.mjs --report
//   node .github/scripts/check-private-material.mjs --selftest
//
// Exit codes: 0 clean | 1 private material is publishable | 2 could not check.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, dirname, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const TAG = '[check:private-material]';

const argv = process.argv.slice(2);
const REPORT = argv.includes('--report');
const SELFTEST = argv.includes('--selftest');

// ---------------------------------------------------------------------------
// THE MANIFEST -- what must never become publishable.
//
// Deliberately NOT a list of everything gitignored. `design-system/`,
// `agent-prompts/` and `installer/` are ignored too and are not private
// material; putting them here would dilute the manifest into a second copy of
// `.gitignore` and this gate would stop meaning anything. Every entry below is
// material whose PUBLICATION is the problem, with the reason recorded.
// ---------------------------------------------------------------------------
const MANIFEST = [
  {
    path: '_private_docs',
    kind: 'dir',
    why:
      'Internal strategy, wave plans, and -- the reason this entry is first --\n' +
      '      P5-3-secret-scan-history.md and P5-12-history-inventory.md, which\n' +
      '      together are a map of where credentials and confidential documents sit\n' +
      '      in this repository\'s git history, by commit. Publishing the history is\n' +
      '      one exposure; publishing the index to it is a different and larger one.',
  },
  {
    path: 'marketing',
    kind: 'dir',
    why:
      'Pre-written Hacker News / Reddit / Twitter launch posts, a cost-savings\n' +
      '      headline figure nothing in the repo reproduces, and a plan attributed to\n' +
      '      a "Marketing Strategy Team" that does not exist. Publishing the scripted\n' +
      '      organic-launch material alongside the launch is its own embarrassment.',
  },
  {
    path: 'rigrun-desktop/audit',
    kind: 'dir',
    why:
      '176-finding February-2026 security review of the shipping desktop app,\n' +
      '      ~125 of whose findings its own disposition calls "unproven, not clean".\n' +
      '      FINISH.md P0-279 is the owner\'s open posture call on publishing it.\n' +
      '      Until that call is made the corpus must not ship BY ACCIDENT, which is\n' +
      '      the only way it currently could.',
  },
  {
    path: 'PENTAGON_TEST_REPORT.md',
    kind: 'file',
    why:
      'Superseded test report whose title and body assert "Pentagon-Grade" and\n' +
      '      "MISSION READY". Its own banner records that no part of it was assessed\n' +
      '      by the Department of Defense and that the headline test count is not\n' +
      '      supported. Correct to retain; wrong to publish.',
  },
  {
    path: 'FINISH.md',
    kind: 'file',
    why: 'Internal working ledger -- every open defect in the product, unfiltered.',
  },
  {
    path: 'WAVES.md',
    kind: 'file',
    why: 'Internal dispatch doctrine, including the owner\'s own words verbatim.',
  },
  {
    path: 'RIGRUN-TASKS.md',
    kind: 'file',
    why: 'Historical 46-item defect backlog from an earlier audit round.',
  },
];

// ---------------------------------------------------------------------------
// HISTORY RATCHET BASELINE.
//
// Measured 2026-09-15 on a development branch over `git log --all`.
// 370 document-shaped private-material paths have been ADDED at some point in
// this repository's history. 348 of them are `rigrun_mobile/audit/**`, a second
// audit corpus that FINISH.md P5-12 does not mention at all -- that row names
// ten files and the real figure is thirty-seven times larger.
//
// This number may only go DOWN (a history rewrite) or stay the same. If it goes
// up, someone has committed new private material and this gate is the thing
// that says so.
// ---------------------------------------------------------------------------
const HISTORY_BASELINE = 370;

// Path shapes that count as private material in history. Kept in one place so
// the ratchet and the report agree about what is being counted.
const HISTORY_PATTERNS = [
  /(^|\/)(BUSINESS_EVALUATION_REPORT|BATTLE_PLAN|OFFLINE_BATTLE_PLAN|REDDIT_POST|PENTAGON_TEST_REPORT|RIGRUN-TASKS)[^/]*\.(md|txt)$/,
  /COMPETITIVE_INTEL/,
  /COMPETITIVE_DESTRUCTION/,
  /INTEL_DESIGN/,
  /INTEL_CAPABILITIES/,
  /INTEL_QUICK_START/,
  /INTEL_SYSTEM_README/,
  /INTEL_ARCHITECTURE/,
  /^marketing\//,
  /^_private_docs\//,
  /(^|\/)audit\//,
];

// ---------------------------------------------------------------------------
// CONTENT RULES -- private material that has leaked into a TRACKED file.
//
// Every pattern below was measured against the tracked tree before being
// added, and every one is zero-hit today outside the exemptions. A content
// rule that is already firing on legitimate code arrives pre-disabled.
// ---------------------------------------------------------------------------
const CONTENT_RULES = [
  {
    id: 'private-doc-name',
    re: /\b(BUSINESS_EVALUATION_REPORT|BATTLE_PLAN|COMPETITIVE_INTEL[A-Z_]*|COMPETITIVE_DESTRUCTION[A-Z_]*|REDDIT_POST|INTEL_DESIGN_COMPLETE)\b/g,
    what: 'the filename of a document this project has already decided is private',
    why:
      'These are the documents FINISH.md P5-12 names as the material that must\n' +
      '      not survive into a public repository. A tracked file that names one is\n' +
      '      either the document itself under a new name, or a pointer telling a\n' +
      '      reader of the public repo to go and look for it in the history.',
  },
  {
    id: 'doc-classification-self-label',
    // P3-1970. This used to anchor the caveat to the character AFTER the field,
    // so a marking that put prose first slipped past: V2_STORAGE.md:6 read
    // '**Classification:** IL5 compliance audit -- CUI protection requirements
    // per NIST 800-171 / DFARS 252.204-7012', and the 'IL5' between the field
    // and the 'CUI' was the whole of it. Ten of eleven markings in that corpus
    // were the immediate form and would have fired; the eleventh -- the one
    // naming the DFARS clause -- would have stood.
    //
    // The obvious remedy, "match the caveat anywhere on a Classification: line",
    // was MEASURED before it was adopted and is wrong: it fires on 10 tracked
    // files, all legitimate. Two shapes account for all ten, and each is
    // excluded by name rather than by exemption entry:
    //
    //   1. A DISCLAIMER. POAM.md and SYSTEM_SECURITY_PLAN.md both open
    //      '**Document Classification:** UNCLASSIFIED. **Not CUI, and not
    //      marked as such.**' -- the model this rule's own `why` points at. A
    //      line that says a document is NOT CUI is the opposite of the defect.
    //   2. A STRUCT FIELD. `Classification: "CUI",` in spillage.go and kin is
    //      product code: the app routes on classification levels, and the
    //      quote right after the colon is what separates a code literal from a
    //      document header. Same reasoning as false-government-marking above,
    //      which already refuses to match the WORD and matches only the banner.
    //
    // The `i` flag is also gone: a real marking is uppercase, and case
    // insensitivity was what let `classification: 'cui'` into the candidate
    // set. The field name keeps its tolerance as [Cc] explicitly.
    re: /^[ \t>*#]*(?:Document[ \t]+)?[Cc]lassification:[^\r\n]*?\b(?:CONFIDENTIAL|CUI|FOR OFFICIAL USE ONLY|UNCLASSIFIED[ \t]*\/\/)/gm,
    unless: /\b[Nn]ot[ \t]+\**(?:CUI|FOUO|CONFIDENTIAL|SECRET)\b|[Cc]lassification:[ \t]*["']/,
    what: 'a document header that classifies the document itself as non-public',
    why:
      'A file that declares its own handling caveat is a file somebody meant to\n' +
      '      restrict. go-server/docs/POAM.md is the model for the other direction: it\n' +
      '      states "UNCLASSIFIED. Not CUI, and not marked as such" and explains why.',
  },
  {
    id: 'false-government-marking',
    // A BANNER line, not a mention. "NOFORN" and "FOUO" are product vocabulary
    // here -- the app routes on classification levels and names them in help
    // text, enums and locale strings -- so a rule that matched the WORDS would
    // fire on ~30 legitimate files and be exempted into uselessness within a
    // week. What is never legitimate is a marking standing alone on its own
    // line, which is what an actual banner looks like.
    re: /^[ \t>*#]*(?:(?:UNCLASSIFIED|CONFIDENTIAL|SECRET|TOP SECRET)[ \t]*\/\/[ \t]*[A-Z][A-Z /]*|FOR OFFICIAL USE ONLY)[ \t]*$/gm,
    what: 'a government control marking used as a document banner',
    why:
      'RigRun is a commercial product of a private company and no document here\n' +
      '      meets the bar for a CUI or FOUO marking (32 CFR 2002 / DoDI 5200.48).\n' +
      '      P0-60 removed exactly such a banner from go-server/docs/POAM.md. A false\n' +
      '      marking devalues real ones and misleads whoever has to handle the file --\n' +
      '      and in a PUBLIC repository it also reads as a claim of government\n' +
      '      standing the project does not have.',
  },
  {
    id: 'maintainer-personal-email',
    // Match the general @gmail.com shape and compare the lowercase SHA-256
    // digest against stored hashes (real owner address + synthetic selftest
    // fixture) so this gate never publishes the email literal it guards.
    re: /\b[A-Za-z0-9._%+-]+@gmail\.com\b/gi,
    match: (hit) =>
      MAINTAINER_PERSONAL_EMAIL_HASHES.has(
        createHash('sha256').update(hit.toLowerCase()).digest('hex')
      ),
    what: "the maintainer's personal email address",
    why:
      'This repository already publishes a business contact -- licensing@thornveil.ai,\n' +
      '      in thirteen tracked files. A personal free-mail address in a public repo\n' +
      '      ties the maintainer\'s personal identity to the project permanently and\n' +
      '      hands it to every scraper, for no information a reader does not already\n' +
      '      have from the business address.',
  },
  {
    id: 'competitor-as-adversary',
    re: /competitive destruction|\b(?:destroy|crush|kill|annihilate)\s+(?:the\s+)?competit/gi,
    what: 'a named competitor treated as an adversary rather than a competitor',
    why:
      'FINISH.md P5-12 records that BATTLE_PLAN.md names a competitor as "Enemy".\n' +
      '      That vocabulary is survivable in a private document and is not survivable\n' +
      '      in a public one -- it is the first thing a hostile reader quotes.',
  },
  {
    id: 'catastrophic-self-audit',
    re: /NOT SUITABLE FOR (?:DoD|PRESIDENTIAL)|CATASTROPHIC FAILURE|facade of security/gi,
    what: 'a self-audit verdict that the product is unfit for its stated market',
    why:
      'This exact language is already in this repository\'s HISTORY, in 23 of the\n' +
      '      348 rigrun_mobile/audit documents committed earlier. For a project\n' +
      '      whose capability sheet asks defence evaluators for a pilot, a\n' +
      '      self-assessment reading "NOT SUITABLE FOR DoD OR PRESIDENTIAL USE" is the\n' +
      '      single most quotable sentence in the repository. It must not gain a\n' +
      '      TRACKED copy on top of the historical ones.',
  },
];

// SHA-256 digests of blocked personal email addresses (lowercase), plus one
// synthetic selftest sentinel so --selftest exercises the real hash comparison
// without storing any personal email literal in the repository.
const MAINTAINER_PERSONAL_EMAIL_HASHES = new Set([
  'c598a8d242f141c495222c9421fb00264bb9671891102927f0ee433bbe1957b4',
  // Synthetic selftest sentinel
  '416a8e80ff62988faaa069c451dc62de37094fd468f7226084ed596fd1095f0c',
]);

// Files exempt from the content scan, each with the reason. Two entries, and
// both have to contain the patterns in order to do their job. An allowlist is
// where a gate goes to die.
const CONTENT_EXEMPT = new Map([
  ['.gitignore', 'it has to name the private documents in order to ignore them'],
  [
    '.github/scripts/check-private-material.mjs',
    'this file -- it has to contain the patterns it bans',
  ],
]);

// ===========================================================================
// Git helpers. Every one of them distinguishes "answered no" from "did not
// answer", because collapsing those is how a gate reports a clean it never
// measured.
// ===========================================================================

class CouldNotCheck extends Error {}

function git(root, args, { allowExit1 = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowExit1 && err.status === 1) return err.stdout ?? '';
    throw new CouldNotCheck(`git ${args.join(' ')} failed: ${err.message}`);
  }
}

function gitStdin(root, args, input, { allowExit1 = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      input,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowExit1 && err.status === 1) return err.stdout ?? '';
    throw new CouldNotCheck(`git ${args.join(' ')} failed: ${err.message}`);
  }
}

function lines(s) {
  return s.split(/\r?\n/).filter(Boolean);
}

/** Every file under `rel`, relative to `root`, POSIX-separated. */
function walk(root, rel) {
  const abs = join(root, rel);
  let st;
  try {
    st = statSync(abs);
  } catch {
    return null; // caller turns this into exit 2
  }
  if (st.isFile()) return [rel.split(sep).join('/')];
  const out = [];
  const stack = [rel];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(join(root, cur), { withFileTypes: true });
    } catch (err) {
      throw new CouldNotCheck(`cannot read ${cur}: ${err.message}`);
    }
    for (const e of entries) {
      const child = `${cur}/${e.name}`;
      if (e.isDirectory()) stack.push(child);
      else if (e.isFile()) out.push(child.split(sep).join('/'));
    }
  }
  return out;
}

// ===========================================================================
// THE RULES. Factored as one pure-ish function over a root + manifest so that
// --selftest can run the REAL code against a hostile fixture, rather than a
// reimplementation of it that could agree with a bug.
// ===========================================================================

function evaluate({ root, manifest, historyBaseline, contentRules, contentExempt }) {
  const failures = [];
  const stats = {
    manifestEntries: manifest.length,
    manifestFiles: 0,
    trackedFiles: 0,
    scanned: 0,
    binary: 0,
    deletedInWorktree: 0,
    headEntries: 0,
    historyPaths: 0,
    // 'source'   -- the tree this material lives in. Every rule below applies.
    // 'published'-- a tree that contains NONE of it. See PUBLISHED TREE, below.
    mode: 'source',
    notChecked: [],
  };

  if (manifest.length === 0) {
    throw new CouldNotCheck(
      'the KEEP-PRIVATE manifest is empty. A gate with nothing to protect has ' +
        'not found the tree clean; it has lost its subject.'
    );
  }

  // -- RULE manifest-resolves / manifest-ignored / manifest-untracked -------
  const trackedAll = lines(git(root, ['ls-files']));
  stats.trackedFiles = trackedAll.length;
  if (trackedAll.length === 0) {
    throw new CouldNotCheck(
      '`git ls-files` returned zero files. Either this is not a checkout or the ' +
        'index is empty. Reporting "nothing found" would mean "looked nowhere".'
    );
  }
  const trackedSet = new Set(trackedAll);

  // -------------------------------------------------------------------------
  // PUBLISHED TREE -- the tree that has none of it (wave 65C, FINISH.md P3-2128)
  // -------------------------------------------------------------------------
  // "manifest path is not on disk" was exit 2 for every entry, unconditionally.
  // In THIS tree that is right: the material is here, and an entry that has
  // gone missing was either deleted or MOVED somewhere the ignore rules do not
  // cover, which is the failure arriving as an absence.
  //
  // In a MATERIALISED CLONE it is exactly backwards. check-fresh-clone.mjs
  // builds the repository from git alone and runs the gates ci.yml runs; this
  // gate is one of them, and every manifest path is absent there BECAUSE THE
  // IGNORE RULES WORKED. Both halves behaved correctly and the pair was wrong:
  // the gate answered "could not check" to the one tree where the answer is the
  // best one it can give. Measured 2026-09-20: all seven entries absent, no
  // HEAD commit, no history -- three separate exit-2 conditions, of which the
  // first short-circuited and hid the other two.
  //
  // The filed remedy was to excuse the whole step in the clone lane. That is
  // cheaper and worse: it also discards the content rules, which scan 2,366
  // tracked files in that tree and are the largest part of this gate's actual
  // work. So the gate distinguishes the two trees instead, and the test is
  // UNANIMITY, not a flag somebody passes:
  //
  //   none of the manifest present  -> published tree. No ignore rule is
  //                                    exercisable, so those rules are NAMED as
  //                                    not checked, and the stronger assertion
  //                                    is made in their place: nothing under a
  //                                    manifest path is in this tree at all.
  //   all present                   -> source tree. Everything below applies.
  //   SOME present, some absent     -> still exit 2, and now for a stated
  //                                    reason: a partial manifest is what a
  //                                    MOVE looks like.
  //
  // A developer who deletes every piece of private material from their own
  // checkout lands in published mode. That is not a hole -- a tree with none of
  // it can leak none of it -- but the mode is PRINTED on every run rather than
  // chosen silently, because a gate that quietly changes what it measures is
  // the thing this file exists to stop.
  const census = manifest.map((entry) => ({ entry, files: walk(root, entry.path) }));
  const presentEntries = census.filter((c) => c.files !== null);
  const absentEntries = census.filter((c) => c.files === null);

  if (presentEntries.length === 0) {
    stats.mode = 'published';
    // The clone-containment question, asked of the INDEX rather than of HEAD.
    // A materialised tree has no commit, and here it does not need one: the
    // tracked set IS what this tree would publish.
    for (const entry of manifest) {
      const prefix = entry.kind === 'dir' ? `${entry.path}/` : entry.path;
      for (const t of trackedAll) {
        const hit = entry.kind === 'dir' ? t.startsWith(prefix) : t === prefix;
        if (hit) {
          failures.push({
            rule: 'clone-containment',
            where: t,
            detail:
              'tracked in a tree that otherwise contains no private material at all -- ' +
              'this file would ship',
            why: entry.why,
          });
        }
      }
    }
    stats.notChecked.push(
      `manifest-ignored / manifest-untracked -- all ${manifest.length} manifest entries are ` +
        'absent from this tree, so no ignore rule could be exercised. That those rules ' +
        'WORK is asserted in the source tree, and by --selftest.',
      'history-ratchet -- a materialised or shallow tree has no history to count.'
    );
  } else if (absentEntries.length) {
    throw new CouldNotCheck(
      `manifest path "${absentEntries[0].entry.path}" is not on disk, while ` +
        `${presentEntries.length} of ${manifest.length} manifest entries ARE.\n` +
        '  This is NOT a pass, and the partial state is the reason. A tree with NONE of\n' +
        '  this material is a published copy and is checked as one; a tree with SOME of\n' +
        '  it has either lost an entry (say so and remove it) or MOVED one somewhere the\n' +
        '  ignore rules do not cover -- which is the exact failure this gate exists to\n' +
        '  catch, arriving as an absence.\n' +
        `  Absent: ${absentEntries.map((c) => c.entry.path).join(', ')}`
    );
  }

  for (const { entry, files } of presentEntries) {
    if (files.length === 0) {
      throw new CouldNotCheck(
        `manifest directory "${entry.path}" contains no files.\n` +
          '  Its ignore rule cannot be exercised, so this run proves nothing about it.'
      );
    }
    stats.manifestFiles += files.length;

    // (a) every file must be ignored. check-ignore prints the ones that ARE
    //     ignored and exits 1 when NONE matched -- which is a legitimate answer,
    //     not an error, hence allowExit1.
    const ignoredOut = gitStdin(root, ['check-ignore', '--stdin'], files.join('\n') + '\n', {
      allowExit1: true,
    });
    const ignored = new Set(lines(ignoredOut).map((p) => p.split(sep).join('/')));
    for (const f of files) {
      if (!ignored.has(f)) {
        failures.push({
          rule: 'manifest-ignored',
          where: f,
          detail: `under manifest entry "${entry.path}" but NOT ignored`,
          why: entry.why,
        });
      }
    }

    // (b) nothing under it may be tracked. A tracked file is not subject to
    //     gitignore AT ALL, so (a) can be green while the file ships.
    for (const f of files) {
      if (trackedSet.has(f)) {
        failures.push({
          rule: 'manifest-untracked',
          where: f,
          detail: `under manifest entry "${entry.path}" and TRACKED -- gitignore does not apply to tracked files`,
          why: entry.why,
        });
      }
    }
  }

  // -- RULE clone-containment ----------------------------------------------
  // The index is not what the world downloads; the commit is. A file deleted
  // from the working tree but still in HEAD passes every check above and still
  // lands in every clone.
  //
  // In a published tree this question was already answered against the tracked
  // set, above, and there may be no commit at all to ask it of: a tree
  // materialised with `git checkout-index` + `git init` has an index and no
  // HEAD, which is a real and correct state, not a broken repository.
  if (stats.mode !== 'published') {
    const head = lines(git(root, ['ls-tree', '-r', 'HEAD', '--name-only']));
    stats.headEntries = head.length;
    if (head.length === 0) {
      throw new CouldNotCheck(
        '`git ls-tree -r HEAD` returned zero entries. There is no commit to check, ' +
          'so nothing here is a statement about what a clone would contain.'
      );
    }
    for (const entry of manifest) {
      const prefix = entry.kind === 'dir' ? `${entry.path}/` : entry.path;
      for (const p of head) {
        const hit = entry.kind === 'dir' ? p.startsWith(prefix) : p === prefix;
        if (hit) {
          failures.push({
            rule: 'clone-containment',
            where: p,
            detail: `present in the HEAD commit -- every fresh clone gets this file`,
            why: entry.why,
          });
        }
      }
    }
  }

  // -- RULE tracked-content ------------------------------------------------
  const blocked = [];
  for (const rel of trackedAll) {
    if (contentExempt.has(rel)) continue;
    let buf;
    try {
      buf = readFileSync(join(root, rel));
    } catch (err) {
      // ENOENT is a staged deletion: no content to scan, and it leaves the
      // index when the deletion lands. Every other error is a file this gate
      // failed to inspect, and unread is not clean.
      if (err.code === 'ENOENT') {
        stats.deletedInWorktree++;
        continue;
      }
      blocked.push(`${rel}: ${err.message}`);
      continue;
    }
    if (buf.subarray(0, 8192).includes(0)) {
      stats.binary++;
      continue;
    }
    stats.scanned++;
    const text = buf.toString('utf8');
    const fileLines = text.split(/\r?\n/);
    for (const rule of contentRules) {
      // Rules are applied per line so a report can name one, and lastIndex is
      // reset every time: a /g regex carries state between calls and a gate
      // that forgets this silently skips every other match.
      const multiline = rule.re.flags.includes('m');
      if (multiline) {
        rule.re.lastIndex = 0;
        let m;
        while ((m = rule.re.exec(text)) !== null) {
          const line = text.slice(0, m.index).split(/\r?\n/).length;
          // P3-1970: an optional per-rule exclusion, tested against the whole
          // LINE the match sits on. It is not an exemption list -- an exemption
          // names a file and goes stale the moment the file is renamed; this
          // names the SHAPE that is legitimate, so a new file of the same shape
          // is right by construction and a new file of the wrong shape still
          // fires.
          if (rule.unless && rule.unless.test(fileLines[line - 1] ?? '')) continue;
          failures.push({
            rule: rule.id,
            where: `${rel}:${line}`,
            detail: rule.what,
            why: rule.why,
          });
          if (m[0].length === 0) rule.re.lastIndex++;
        }
      } else {
        for (let i = 0; i < fileLines.length; i++) {
          rule.re.lastIndex = 0;
          let m;
          while ((m = rule.re.exec(fileLines[i])) !== null) {
            if (rule.unless && rule.unless.test(fileLines[i])) break;
            if (rule.match && !rule.match(m[0], fileLines[i])) {
              if (m[0].length === 0) rule.re.lastIndex++;
              continue;
            }
            failures.push({
              rule: rule.id,
              where: `${rel}:${i + 1}`,
              detail: rule.what,
              why: rule.why,
            });
            if (m[0].length === 0) rule.re.lastIndex++;
          }
        }
      }
    }
  }
  if (blocked.length) {
    throw new CouldNotCheck(
      `${blocked.length} tracked file(s) could not be read:\n    ` +
        blocked.join('\n    ') +
        '\n  Unread is not clean.'
    );
  }
  if (stats.scanned === 0) {
    throw new CouldNotCheck(
      'every tracked file was skipped as binary or exempt. A zero-file content ' +
        'scan proves nothing.'
    );
  }

  // -- RULE history-ratchet ------------------------------------------------
  // A SHALLOW CLONE IS THE VACUITY TRAP HERE, and it was nearly shipped.
  //
  // `actions/checkout@v4` defaults to fetch-depth 1. On a shallow clone
  // `git log --all --diff-filter=A` lists only the paths added by the one
  // commit that was fetched -- a non-empty answer, so the "did it enumerate
  // anything" guard passes -- and the private-material count comes back near
  // zero, comfortably under the baseline. The rule would then report a clean
  // it never measured, on every pull request, forever. That is the exact
  // failure mode this repository has filed twelve times.
  //
  // So shallowness is not a degraded mode, it is "could not check": exit 2 and
  // say which flag fixes it.
  //
  // A PUBLISHED TREE HAS NO HISTORY TO RATCHET. The ratchet's subject is what
  // this repository has ALREADY committed over its life; a materialised copy
  // carries none of that, and a shallow clone carries a slice of it that reads
  // as clean for the wrong reason -- which is why the shallow guard below is
  // exit 2. The published case is not a degraded measurement of the same thing,
  // it is a different tree with no such history, so it is NAMED as not checked
  // (recorded above) rather than measured, excused, or guessed at.
  if (stats.mode === 'published') return { failures, stats };

  const shallow = git(root, ['rev-parse', '--is-shallow-repository']).trim();
  if (shallow !== 'false') {
    throw new CouldNotCheck(
      'this is a SHALLOW clone, so the history ratchet cannot be evaluated.\n' +
        '  `git log --all` would enumerate only the fetched commits and report a\n' +
        '  near-zero private-material count that passes the baseline for the wrong\n' +
        '  reason.\n' +
        '  Fix: give the checkout step `fetch-depth: 0`.'
    );
  }
  const added = lines(
    git(root, ['log', '--all', '--pretty=format:', '--name-only', '--diff-filter=A'])
  );
  if (added.length === 0) {
    throw new CouldNotCheck(
      '`git log --all --diff-filter=A` named no paths. The history could not be ' +
        'enumerated, so the ratchet measured nothing.'
    );
  }
  const privHist = new Set();
  for (const p of added) {
    if (!/\.(md|txt)$/.test(p)) continue;
    if (HISTORY_PATTERNS.some((re) => re.test(p))) privHist.add(p);
  }
  stats.historyPaths = privHist.size;
  if (privHist.size > historyBaseline) {
    const extra = [...privHist].sort().slice(0, 20);
    failures.push({
      rule: 'history-ratchet',
      where: `${privHist.size} private-material paths in history (baseline ${historyBaseline})`,
      detail: 'the history exposure GREW -- new private material has been committed',
      why:
        'The baseline records an exposure the owner has not yet decided how to\n' +
        `      handle. It may shrink (a rewrite) and it may not grow. First 20 of the\n` +
        `      current set: ${extra.join(', ')}`,
    });
  }

  return { failures, stats };
}

// ===========================================================================
// SELFTEST -- the adversarial fixture.
//
// Builds a repository designed to defeat this gate, runs the real rule code
// against it, and requires every rule to fire. The fixture's `.gitignore`
// contains the negation-re-include hole that is the whole point of the
// manifest-ignored rule, because a rule that has never been shown firing is
// indistinguishable from a rule that cannot.
// ===========================================================================

function w(root, rel, body) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body, 'utf8');
}

// Fixture paths are COMPOSED, never written out as a literal path token.
//
// check-dangling-refs.mjs RULE 2 (FINISH.md P0-153) treats every literal
// multi-segment path ending in .md, anywhere in tracked source, as a document
// reference and resolves it. The first version of this fixture spelled its
// paths out in full and collected six dangling-reference findings for
// documents that exist only in a temp directory for four milliseconds, plus
// three more from the comments explaining them. Interpolating the directory
// name keeps the fixture readable and keeps it out of that gate's subject,
// which is the correct answer for both: those are not references, and a
// reader should not be sent to look for them.
const FX_PRIV = '_fixture_private_docs';
const FX_FORCED = '_fixture_secret_notes';
const FX_AUDIT = '_fixture_audit';

// ---------------------------------------------------------------------------
// THE PUBLISHED-TREE FIXTURE (wave 65C).
//
// The published branch above is a SECOND code path through this gate, and a
// branch that has never been shown running is indistinguishable from a branch
// that cannot run -- which is the argument the rest of this selftest is built
// on, applied to the thing that was just added rather than only to the things
// that were already here.
//
// It has to prove two separate claims, because getting one and not the other is
// how a mode becomes a hole:
//
//   1. the mode is ENTERED when no manifest path is on disk, and
//   2. inside it the gate still FINDS things -- both the content rules, which
//      are the bulk of its real work and which the filed remedy (excuse the
//      whole step in the clone lane) would have thrown away, and
//      clone-containment, which in this mode reads the INDEX rather than HEAD.
//
// Making clone-containment fire here takes a state only git can hold: a file
// that is TRACKED and NOT ON DISK. Delete a committed private file from the
// working tree without staging the deletion and that is exactly what you have
// -- the path is absent, so the tree enters published mode, and the index still
// carries it, so it would still ship. That is not a contrived shape; it is the
// ordinary deleted-but-not-committed state, which is precisely the case the
// HEAD-based rule was written for ("a file deleted from the working tree but
// still in HEAD passes every check above").
// ---------------------------------------------------------------------------
function selftestPublished() {
  const root = join(tmpdir(), `pm-selftest-pub-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  try {
    git(root, ['init', '--quiet', '-b', 'main']);
    git(root, ['config', 'user.email', 'selftest@example.com']);
    git(root, ['config', 'user.name', 'selftest']);
    git(root, ['config', 'commit.gpgsign', 'false']);

    w(root, `${FX_PRIV}/leaked.md`, 'private, and committed\n');
    // A content-rule plant in a tracked file, to prove the content scan still
    // runs when the manifest material is gone.
    w(root, 'README.md', ['# fixture', 'UNCLASSIFIED // FOUO', ''].join('\n'));
    git(root, ['add', '-A']);
    git(root, ['commit', '--quiet', '-m', 'fixture']);

    // Tracked, then removed from the working tree WITHOUT staging the deletion.
    rmSync(join(root, FX_PRIV), { recursive: true, force: true });

    const { failures, stats } = evaluate({
      root,
      manifest: [{ path: FX_PRIV, kind: 'dir', why: 'fixture' }],
      historyBaseline: 0,
      contentRules: CONTENT_RULES,
      contentExempt: new Map(),
    });

    const fired = new Set(failures.map((f) => f.rule));
    const checks = [
      ['mode is "published"', stats.mode === 'published'],
      ['clone-containment fires from the INDEX', fired.has('clone-containment')],
      ['content rules still run', fired.has('false-government-marking')],
      ['the unrun rules are NAMED', stats.notChecked.length > 0],
      ['tracked files were actually scanned', stats.scanned > 0],
    ];
    console.log(`\n${TAG} SELFTEST (published tree) -- fixture at ${root}`);
    for (const [name, ok] of checks) {
      console.log(`  ${ok ? 'OK    ' : 'FAILED'}  ${name}`);
    }
    const bad = checks.filter(([, ok]) => !ok);
    if (bad.length) {
      console.error(
        `\n${TAG} COULD NOT CHECK: the published-tree branch did not behave against a\n` +
          '  fixture built to exercise it:\n    ' +
          bad.map(([n]) => n).join('\n    ') +
          '\n  Until it does, every materialised-clone run of this gate is unproven.'
      );
      return 2;
    }
    return 0;
  } catch (err) {
    console.error(`${TAG} SELFTEST (published tree) COULD NOT RUN: ${err.message}`);
    return 2;
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* a leftover temp dir is not a verdict */
    }
  }
}

function selftest() {
  const root = join(tmpdir(), `pm-selftest-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  const expected = [
    'manifest-ignored',
    'manifest-untracked',
    'clone-containment',
    'private-doc-name',
    ['doc-classification-self-label', 2], // P3-1970: both marking shapes
    'false-government-marking',
    'maintainer-personal-email',
    'competitor-as-adversary',
    'catastrophic-self-audit',
    'history-ratchet',
  ];
  try {
    git(root, ['init', '--quiet', '-b', 'main']);
    git(root, ['config', 'user.email', 'selftest@example.com']);
    git(root, ['config', 'user.name', 'selftest']);
    git(root, ['config', 'commit.gpgsign', 'false']);

    // THE HOLE, and the first version of this fixture GOT IT WRONG in a way
    // worth keeping the note for.
    //
    // It excluded the fixture directory with a TRAILING SLASH and then negated
    // one file inside it, and the rule did not fire -- git cannot re-include a
    // file whose PARENT DIRECTORY is excluded (gitignore(5): "It is not
    // possible to re-include a file if a parent directory of that file is
    // excluded"). So that fixture
    // planted a violation git itself refuses to commit, the gate correctly
    // found nothing, and the selftest reported 10/10 FIRED anyway -- because
    // `manifest-ignored` was being carried by the two TRACKED fixture files,
    // which fail for an entirely different reason (`git check-ignore` skips
    // tracked paths). The headline class was untested behind a green light.
    //
    // The form that IS a hole is `dir/*` -- a glob, so git still traverses the
    // directory -- followed by a negation. That is not hypothetical here:
    // .gitignore lines 44-50 of this repository use exactly that construction
    // for `/docs/*`, with a comment explaining that it is deliberate so the
    // negations below it can re-include evaluator-facing files. A private
    // directory written that way is one `!` away from publishing a file.
    w(
      root,
      '.gitignore',
      [`${FX_PRIV}/*`, `${FX_FORCED}/`, `!${FX_PRIV}/leaked.md`, ''].join('\n')
    );
    w(root, `${FX_PRIV}/keep.md`, 'private\n');
    w(root, `${FX_PRIV}/leaked.md`, 'private but re-included by the negation rule\n');
    // A manifest directory whose files are TRACKED despite the ignore rule --
    // `git add -f`, which gitignore has no opinion about at all.
    w(root, `${FX_FORCED}/plan.md`, 'internal\n');

    // One planted violation per content rule, in a tracked file.
    w(
      root,
      'README.md',
      [
        '# fixture',
        'see BUSINESS_EVALUATION_REPORT for the numbers',
        'Document Classification: FOR OFFICIAL USE ONLY',
        // P3-1970: the shape that was MEASURED in the corpus and that the
        // first version of this rule did not match -- the caveat sits one
        // clause right of the field, behind '**' and a description. Ten of
        // eleven markings were the immediate form, and the eleventh, the one
        // naming the DFARS clause, was this. Both forms are planted so a
        // future narrowing of the regex cannot pass on the easy one alone.
        '**Classification:** IL5 compliance audit -- CUI protection requirements per NIST 800-171 / DFARS 252.204-7012',
        'UNCLASSIFIED // FOUO',
        ['contact ', 'rigrun', '-', 'selftest', '@', 'gmail.com'].join(''),
        'phase two: destroy the competition',
        'OVERALL ASSESSMENT: CATASTROPHIC FAILURE',
        '',
      ].join('\n')
    );
    // A file that must be in HEAD under a manifest dir, to fire clone-containment.
    w(root, `${FX_AUDIT}/V2_TRIAGE.md`, 'findings\n');
    // History material for the ratchet: added then deleted.
    w(root, 'BATTLE_PLAN.md', 'plan\n');

    git(root, ['add', '-A']);
    git(root, ['add', '-f', `${FX_FORCED}/plan.md`]);
    git(root, ['commit', '--quiet', '-m', 'fixture']);
    rmSync(join(root, 'BATTLE_PLAN.md'));
    git(root, ['add', '-A']);
    git(root, ['commit', '--quiet', '-m', 'delete battle plan']);
    // Restore it on disk so the manifest-resolves guard is not what fires.
    w(root, 'BATTLE_PLAN.md', 'plan\n');

    const fixtureManifest = [
      { path: FX_PRIV, kind: 'dir', why: 'fixture' },
      { path: FX_FORCED, kind: 'dir', why: 'fixture' },
      { path: FX_AUDIT, kind: 'dir', why: 'fixture' },
    ];

    const { failures, stats } = evaluate({
      root,
      manifest: fixtureManifest,
      historyBaseline: 0, // any private-material path in history must trip it
      contentRules: CONTENT_RULES,
      contentExempt: new Map(), // the fixture README is the subject, not exempt
    });

    // An entry is either 'rule-id' (fire at least once) or ['rule-id', n]
    // (fire at least n times). The count form exists because a rule with two
    // distinct planted shapes reports FIRED off whichever one it still
    // matches, which is how P3-1970's hole survived a green selftest.
    const spec = expected.map((e) => (Array.isArray(e) ? e : [e, 1]));
    const hitsFor = (r) => failures.filter((f) => f.rule === r).length;
    const missing = spec
      .filter(([r, n]) => hitsFor(r) < n)
      .map(([r, n]) => (n > 1 ? `${r} (${hitsFor(r)} of ${n} planted shapes)` : r));

    console.log(`${TAG} SELFTEST — hostile fixture at ${root}`);
    console.log(
      `  ${stats.trackedFiles} tracked, ${stats.scanned} scanned, ` +
        `${stats.manifestFiles} manifest file(s), ${failures.length} finding(s).`
    );
    for (const [r, want] of spec) {
      const hits = failures.filter((f) => f.rule === r);
      console.log(
        `  ${hits.length >= want ? 'FIRED ' : 'SILENT'}  ${r.padEnd(30)} ` +
          `${hits.length}/${want} hit(s)` +
          (hits.length ? `  e.g. ${hits[0].where}` : '')
      );
      // --report prints EVERY hit, not a sample. The manifest-ignored rule has
      // two fixture cases and they fail for different reasons -- a negation rule
      // re-including a private file, and `git add -f` putting a file outside
      // gitignore's reach entirely. A sample of one cannot show both fired, and
      // "seven instruments were blind to their own headline case" is this repo's
      // own count of what that costs.
      if (REPORT) for (const h of hits) console.log(`            ${h.where}`);
    }
    if (missing.length) {
      console.error(
        `\n${TAG} COULD NOT CHECK: ${missing.length} rule(s) did not fire against a ` +
          'fixture built to trip them:\n    ' +
          missing.join('\n    ') +
          '\n  A rule that cannot fire is indistinguishable from a rule that found\n' +
          '  nothing. Until it fires here, this gate proves nothing about that class.'
      );
      return 2;
    }
    console.log(`\n${TAG} SELFTEST OK — all ${spec.length} rules fired.`);
    // The published-tree branch is the other half of this gate and gets the
    // same treatment: shown running, or the whole selftest is exit 2.
    return selftestPublished();
  } catch (err) {
    console.error(`${TAG} SELFTEST COULD NOT RUN: ${err.message}`);
    return 2;
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* a leftover temp dir is not a verdict */
    }
  }
}

// ===========================================================================
// MAIN
// ===========================================================================

if (SELFTEST) {
  process.exit(selftest());
}

let result;
try {
  result = evaluate({
    root: REPO_ROOT,
    manifest: MANIFEST,
    historyBaseline: HISTORY_BASELINE,
    contentRules: CONTENT_RULES,
    contentExempt: CONTENT_EXEMPT,
  });
} catch (err) {
  if (err instanceof CouldNotCheck) {
    console.error(`\n${TAG} COULD NOT CHECK\n  ${err.message}\n`);
    process.exit(2);
  }
  console.error(`\n${TAG} COULD NOT CHECK — unexpected: ${err.stack}\n`);
  process.exit(2);
}

const { failures, stats } = result;

if (failures.length) {
  console.error(`\n${TAG} FAILED — ${failures.length} private-material finding(s)\n`);
  const byRule = new Map();
  for (const f of failures) {
    if (!byRule.has(f.rule)) byRule.set(f.rule, []);
    byRule.get(f.rule).push(f);
  }
  for (const [id, hits] of byRule) {
    console.error(`  ${id} — ${hits[0].detail}`);
    console.error(`      ${hits[0].why}\n`);
    for (const h of hits.slice(0, 40)) console.error(`      ${h.where}`);
    if (hits.length > 40) console.error(`      ... and ${hits.length - 40} more`);
    console.error('');
  }
  console.error(
    '  This repository is going public. Private material is not made safe by\n' +
      '  being in a directory whose name suggests it is private -- only by an\n' +
      '  ignore rule that has been EXERCISED, and by not being in the commit.\n'
  );
  process.exit(1);
}

// THE VERDICT NAMES THE TREE IT IS ABOUT. A published tree and a source tree
// are two different subjects and this gate answers a different question of
// each; printing one sentence for both is how "I did not check that here"
// becomes "it is fine".
if (stats.mode === 'published') {
  console.log(
    `${TAG} OK (PUBLISHED TREE) — none of the ${stats.manifestEntries} KEEP-PRIVATE manifest ` +
      `entries is present, and no tracked path falls under one: this tree carries no private ` +
      `material at all. ` +
      `${stats.scanned} tracked text file(s) scanned against ${CONTENT_RULES.length} content ` +
      `rules (${stats.binary} binary, ${stats.deletedInWorktree} deleted-in-worktree, ` +
      `${CONTENT_EXEMPT.size} exempt).`
  );
} else {
  console.log(
    `${TAG} OK — ${stats.manifestEntries} manifest entries (${stats.manifestFiles} files) ` +
      `all ignored, untracked and absent from HEAD; ` +
      `${stats.scanned} tracked text file(s) scanned against ${CONTENT_RULES.length} content rules ` +
      `(${stats.binary} binary, ${stats.deletedInWorktree} deleted-in-worktree, ${CONTENT_EXEMPT.size} exempt); ` +
      `history holds ${stats.historyPaths} private-material path(s), baseline ${HISTORY_BASELINE}.`
  );
}

// Printed on a PASS, which is the only time anybody would otherwise stop
// reading. Every line here is a rule that did not fire because it had no
// subject in this tree -- not a rule that found nothing.
for (const n of stats.notChecked) console.log(`  NOT CHECKED: ${n}`);

// ---------------------------------------------------------------------------
// FINISH.md P0-2106 -- A CLEARANCE NAMES EVERY DIRECTORY IT MEASURED.
//
// [[P0-1771]] measured `rigrun-desktop/audit/`, found it clean, and concluded
// "[[P0-1701]]'s fix is now safe to execute". P0-1701's subject is BOTH
// untracked directories, and the OTHER one was never measured -- so a
// clearance over half the corpus reads as a clearance over all of it.
//
// The durable answer is not a better sentence. It is that the measurement is
// RE-RUNNABLE and names both directories on every run, out of the gate that
// owns the rules, so nobody has to re-apply them by hand and nobody can
// summarise a scope they did not walk. The rules below are `CONTENT_RULES`
// itself -- derived, not a second copy that drifts.
//
// A NOTICE, NEVER A FAILURE. These directories are gitignored deliberately;
// content in them is not a defect, it is the reason they are private. What the
// number answers is one question and only one: WOULD TRACKING THEM TODAY TURN
// THIS GATE RED? On a clone neither directory exists and the block says so
// rather than printing a zero, because absent is not clean.
// ---------------------------------------------------------------------------
{
  const UNTRACKED_PRIVATE = ['_private_docs', 'rigrun-desktop/audit'];
  const TEXT_EXT = /\.(md|txt|ts|tsx|js|mjs|cjs|go|py|json|ya?ml|toml|sh|ps1)$/i;
  const SKIP_DIRS = new Set(['__pycache__', 'node_modules', '.git', 'backup']);
  const walk = (dir, out = []) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (TEXT_EXT.test(e.name)) out.push(p);
    }
    return out;
  };
  console.log('');
  console.log(
    `${TAG} UNTRACKED-PRIVATE SURVEY (FINISH.md P0-2106) — a NOTICE, never a failure. ` +
      'It answers only: would tracking these turn this gate red today?'
  );
  for (const dir of UNTRACKED_PRIVATE) {
    const abs = join(REPO_ROOT, dir);
    if (!existsSync(abs)) {
      console.log(`  ${dir}: NOT PRESENT in this tree — NOT MEASURED. Absent is not clean.`);
      continue;
    }
    let files;
    try {
      files = walk(abs);
    } catch (err) {
      console.log(`  ${dir}: COULD NOT READ (${err.code}) — NOT MEASURED.`);
      continue;
    }
    const perRule = new Map();
    const dirtyFiles = new Set();
    for (const f of files) {
      let text;
      try {
        text = readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      for (const rule of CONTENT_RULES) {
        const re = new RegExp(rule.re.source, rule.re.flags.replace(/g/g, ''));
        if (re.test(text)) {
          perRule.set(rule.id, (perRule.get(rule.id) ?? 0) + 1);
          dirtyFiles.add(f);
        }
      }
    }
    const total = [...perRule.values()].reduce((a, b) => a + b, 0);
    console.log(
      `  ${dir}: ${files.length} text file(s), ${total} finding(s) across ` +
        `${dirtyFiles.size} file(s) against the same ${CONTENT_RULES.length} content rules.`
    );
    for (const [id, n] of [...perRule].sort((a, b) => b[1] - a[1])) {
      console.log(`      ${id.padEnd(30)} ${n}`);
    }
    if (total === 0) {
      console.log('      clear as measured TODAY — a statement about this run, not a standing clearance.');
    }
  }
  console.log(
    '  This survey applies CONTENT rules only. The manifest, clone-containment and\n' +
      '  history rules above are about TRACKED paths and are not re-run here, so a zero\n' +
      '  above does not mean a directory is safe to track.'
  );
}

if (REPORT) {
  console.log('\n  KEEP-PRIVATE manifest:');
  for (const e of MANIFEST) console.log(`    ${e.kind.padEnd(5)} ${e.path}`);
  console.log('\n  Content rules:');
  for (const r of CONTENT_RULES) console.log(`    ${r.id.padEnd(30)} ${r.what}`);
  console.log(
    '\n  Run `--selftest` to prove every rule above can still fire.\n' +
      '  The history figure is a RATCHET, not a clean: 370 private-material\n' +
      '  documents are already in this history and removing them is a rewrite,\n' +
      '  which is the owner\'s decision (FINISH.md P5-12).'
  );
}
