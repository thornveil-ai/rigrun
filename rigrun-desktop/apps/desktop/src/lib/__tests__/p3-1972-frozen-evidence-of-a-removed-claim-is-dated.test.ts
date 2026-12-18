// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1972 — frozen QA-evidence artefacts still record an
 * "IL5-compliant" product claim that no longer ships.
 *
 * The claim was removed under P0-11 and the rationale sits in
 * settings-dialog.tsx: IL5 is a DISA provisional authorization for a SYSTEM,
 * not a property a shipped binary can assert about itself. `claims-gate.mjs`
 * refuses the string in live source — `claims-gate.test.ts` plants
 * `RigRun is IL5-compliant.` as its own positive control — but its
 * `SCAN_ROOTS` are `src`, `apps/desktop/src`, `electron`, `packages`, so
 * neither `docs/` nor a `.json` is in its subject at all.
 *
 * These files are stale EVIDENCE, not live claims. That is the one category a
 * reader trusts without checking, which is why they are worth a marker rather
 * than a deletion: the observations were true of the build under test.
 *
 * SCOPE, and what was deliberately NOT swept in. Measured: six tracked files
 * carry a removed-claim spelling. Three are evidence and are listed below.
 * The other three are not, and marking them would be wrong:
 *   - docs/compliance/CLAIMS-EVIDENCE.md is the claims REGISTER; discussing a refused
 *     claim is its job.
 *   - docs/stages/stage-02 and stage-07 are dated design drafts, which record
 *     what was intended, not what was observed.
 * A rule that could not tell those apart would be exempted into uselessness,
 * the failure check-private-material.mjs already writes down for its banner
 * rule. So the closed class is enumerated, and the OPEN half — anything new
 * under qa-reports/ — is swept, because that is where a fifth capture lands.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const REPO = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');

/**
 * The claim spellings P0-11 removed. A bare mention of IL5 is NOT here:
 * "telemetry off by default per IL5 requirements" was true of the build under
 * test and is correct history.
 */
const REMOVED_CLAIMS = [/IL5-Compliant AI Assistant/, /IL5[- ]compliant/i];

/** A marker that says: frozen, and this claim is gone. */
const SUPERSEDED = /SUPERSEDED/i;

/**
 * THE SUBJECT IS DERIVED FROM GIT, NOT ENUMERATED.
 *
 * This used to be a hand-written list of three paths. None of the three is
 * in the repository: `/docs/*` is gitignored at .gitignore:47 and the tracked
 * files under docs/ are individually force-added, which these were not. They
 * sit on the maintainer's disk and in no clone.
 *
 * That broke the test in the direction that is hardest to notice. Its own
 * non-vacuity arm requires each listed artefact to EXIST and still carry the
 * claim -- true here, false in CI and false for any reader -- so the file was
 * green on one machine for a reason nobody else could reproduce. [[P0-2763]]
 * is the same shape: a result about this disk read as a result about the
 * product.
 *
 * `git ls-files` answers identically here and in CI, so the two now agree by
 * construction. Unpublished evidence falls out of subject correctly -- it
 * cannot mislead a reader who cannot obtain it, which is the premise of the
 * row -- and anything that BECOMES tracked is swept the moment it does.
 */
function trackedFiles(): string[] {
  const out = execFileSync(
    'git',
    ['ls-files', '-z', '--', 'docs', 'rigrun-desktop/qa-reports', 'rigrun-desktop/docs'],
    { cwd: REPO, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  return out.split('\0').filter((p) => /\.(md|json|txt)$/i.test(p));
}

/**
 * NOT EVIDENCE, AND MARKING THEM WOULD BE WRONG. Enumerated rather than
 * matched, because the distinction is editorial and a pattern would get it
 * wrong in both directions -- the original header's words: "A rule that could
 * not tell those apart would be exempted into uselessness."
 *
 * The OPEN half -- what counts as an evidence artefact -- is derived from git
 * above, because that is the half that grows and where a fifth capture lands.
 * This CLOSED half stays written down.
 */
const NOT_EVIDENCE = new Set([
  // The claims REGISTER. Discussing a refused claim is its entire job.
  'docs/compliance/CLAIMS-EVIDENCE.md',
  // The dated design drafts under docs/stages/ belong in this category too --
  // they record what was INTENDED, not what was observed -- but they are NOT
  // listed, because they are untracked like the rest of /docs/* and so can
  // never reach trackedFiles(). Naming them here would be dead code AND a
  // reference to a document no reader can open, which check-dangling-refs
  // rule 2 refuses for exactly the right reason.
]);

/** Tracked evidence-shaped files that still carry a removed claim. */
function trackedCarryingClaim(): string[] {
  return trackedFiles()
    .filter((rel) => !NOT_EVIDENCE.has(rel))
    .filter((rel) => carriesClaim(path.join(REPO, rel)));
}

const QA_ROOT = path.join(REPO, 'rigrun-desktop', 'qa-reports');

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, out);
    else if (/\.(md|json|txt)$/i.test(name) && st.size < 12 * 1024 * 1024) out.push(p);
  }
  return out;
}

function carriesClaim(file: string): boolean {
  try {
    const text = readFileSync(file, 'utf8');
    return REMOVED_CLAIMS.some((re) => re.test(text));
  } catch {
    return false;
  }
}

/**
 * Covered either by carrying the marker itself, or by a sibling README that
 * carries the marker AND names the file. The second form exists for GENERATED
 * evidence: hand-editing `shots.json` is overwritten by the next capture run,
 * and a note the regeneration silently deletes is worse than no note.
 */
function covered(file: string): boolean {
  let own: string;
  try {
    own = readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  if (SUPERSEDED.test(own.slice(0, 4000))) return true;
  const readme = path.join(path.dirname(file), 'README.md');
  if (!existsSync(readme)) return false;
  const note = readFileSync(readme, 'utf8');
  return SUPERSEDED.test(note) && note.includes(path.basename(file));
}

describe('P3-1972 frozen evidence of a removed claim says so, and when', () => {
  it('the scan really reads the repository, so an empty result is not a pass', () => {
    // The non-vacuity control. It used to require three NAMED files to exist,
    // which is what made the file green here and red in any clone. It now
    // asserts only that the derivation works: a broken `git ls-files`, a
    // detached worktree or a bad pathspec yields nothing, and "nothing to
    // mark" must never read the same as "nothing is wrong".
    const files = trackedFiles();
    expect(
      files.length,
      'git ls-files returned no evidence-shaped tracked file at all. The sweep below ' +
        'would then pass by having looked at nothing.',
    ).toBeGreaterThan(0);
  });

  it('no tracked evidence records the claim without saying it is superseded', () => {
    const bare = trackedCarryingClaim().filter(
      (rel) => !covered(path.join(REPO, rel)),
    );
    expect(
      bare,
      'these are tracked, record a product claim that no longer ships, and do not ' +
        'say so \u2014 a reader takes frozen evidence at face value',
    ).toEqual([]);
  });

  it('no NEW capture under qa-reports/ records the claim unmarked', () => {
    const bare = walk(QA_ROOT)
      .filter(carriesClaim)
      .filter((f) => !covered(f))
      .map((f) => path.relative(REPO, f).split(path.sep).join('/'));
    expect(bare, 'a new capture froze the removed claim with no marker').toEqual([]);
  });
});
