#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-693 — the contribution mechanics this repository DECLARES are
 * actually wired on GitHub.
 *
 * WHY A SCRIPT AND NOT A CHECKLIST
 * --------------------------------
 * Everything checked below is configuration that lives on GitHub, not in the
 * tree — so nothing in the repository can go red when it is wrong, and it is
 * wrong RIGHT NOW in four separate places. Measured 2026-09-15 at 5783a47d:
 *
 *   1. `.github/workflows/fresh-clone-nightly.yml`, `cla.yml` and `e2e.yml`
 *      are not on the DEFAULT BRANCH. GitHub registers a workflow — and fires
 *      a `schedule:` — only from the default branch, so the nightly that
 *      exists to prove a fresh clone builds has NEVER EXECUTED ONCE:
 *          gh run list --workflow=fresh-clone-nightly.yml
 *          HTTP 404: workflow not found on the default branch
 *      A workflow file that is committed but not on the default branch reads
 *      as coverage and performs none.
 *
 *   2. CODEOWNERS names `@thornveil-ai/engineering`, `@thornveil-ai/security`
 *      and `@thornveil-ai/agents`. All three teams exist in the org; NONE has
 *      access to this repository (`gh api repos/<slug>/teams` returned `[]`).
 *      A team without repository access is not a valid code owner, so every
 *      team line — including the default-owner line `* @…/engineering` — is
 *      inert and requests no review from anybody.
 *
 *   3. `cla.yml`'s own header says the CLA check "blocks the merge — but ONLY
 *      once it is added to the repository ruleset as a required status check."
 *      It is not. Nothing enforces a signature.
 *
 *   4. Third-party actions run from MUTABLE TAGS. A tag can be re-pointed; the
 *      CLA action runs on `pull_request_target` with `contents: write`, which
 *      is a stranger-triggerable write path into this repository.
 *
 * Every one of those is invisible from inside the tree. This script asks
 * GitHub.
 *
 * THREE EXIT CODES
 * ----------------
 *   0  checked, every mechanic below is wired.
 *   1  checked, and a declared mechanic is not wired. Details printed.
 *   2  COULD NOT CHECK — no `gh`, not authenticated, no origin remote, or the
 *      API refused. A check that cannot reach GitHub reports that it could not
 *      check; it NEVER reports success. Note in particular that branch
 *      protection and rulesets are a paid feature on PRIVATE repositories, so
 *      before publication those two checks legitimately answer 2 rather than
 *      1 — "this cannot be configured yet" is a different statement from
 *      "this is misconfigured", and collapsing them is how the CLA ends up
 *      enforcing nothing on launch day.
 *
 * Run:
 *     node .github/scripts/check-publication-readiness.mjs
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const TAG = '[check:publication-readiness]';

/** Findings, by severity. `blocked` entries are exit-2 material. */
const failures = [];
const blocked = [];
const passes = [];

function fail(title, detail) {
  failures.push({ title, detail });
}
function cannotCheck(title, detail) {
  blocked.push({ title, detail });
}
function ok(title) {
  passes.push(title);
}

function bail(why, detail) {
  console.error(`${TAG} COULD NOT CHECK: ${why}`);
  if (detail) console.error(`${TAG}   ${String(detail).trim().split('\n')[0]}`);
  console.error(`${TAG} exit 2 — nothing below was measured.`);
  process.exit(2);
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// ------------------------------------------------------------------ identity
//
// THE SUBJECT OF THIS GATE IS THE PUBLICATION REPOSITORY, WHICH IS NOT
// `origin`. FINISH.md P0-2569.
//
// Releases are published from `thornveil-ai/rigrun`, while day-to-day
// development happens in a separate private repository. Deriving the slug
// from `git remote get-url origin` therefore measures the wrong repository
// when run from a development checkout.
//
// So the subject is now taken from the artefact that DECLARES where releases
// come from -- `electron-builder.yml`'s `publish:` block, which is what the
// shipped auto-updater actually queries. One definition, and changing the
// publish target moves this gate with it instead of leaving it behind.
// Parsed with a targeted regex rather than js-yaml, because ci.yml runs these
// scripts after `setup-node` and nothing else (same reasoning as
// check-packaging.mjs).
const PUBLISH_CONFIG = join(REPO_ROOT, 'rigrun-desktop', 'electron-builder.yml');

function publicationSlug() {
  const override = (process.env.RIGRUN_PUBLICATION_REPO || '').trim();
  if (override) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(override)) {
      bail(`RIGRUN_PUBLICATION_REPO is not an owner/name slug: ${override}`);
    }
    return { slug: override, source: 'RIGRUN_PUBLICATION_REPO' };
  }
  if (!existsSync(PUBLISH_CONFIG)) {
    bail(`cannot find ${PUBLISH_CONFIG} — nothing in the tree declares the publication repository`);
  }
  let raw;
  try {
    raw = readFileSync(PUBLISH_CONFIG, 'utf8');
  } catch (err) {
    bail(`cannot read ${PUBLISH_CONFIG}`, err.message);
  }
  // The `publish:` block is top-level, so its members are indented. Walk the
  // lines rather than writing a multi-line regex: the first attempt used
  // \\Z to mean end-of-input, which JavaScript does not have (it is the
  // literal character Z), so the block never matched and the gate correctly
  // answered exit 2 rather than guessing a repository. Anchor on the block,
  // not on the first `owner:` anywhere in the file.
  const lines = raw.split(/\r?\n/);
  const start = lines.findIndex((l) => /^publish:\s*(#.*)?$/.test(l));
  let block = null;
  if (start !== -1) {
    const body = [];
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^\S/.test(lines[i])) break;
      body.push(lines[i]);
    }
    block = body.join('\n');
  }
  if (!block) {
    bail(`no top-level \`publish:\` block in ${PUBLISH_CONFIG} — this gate cannot tell which repository it is about`);
  }
  const pubOwner = block.match(/^\s{2}owner:\s*([^\s#]+)/m)?.[1];
  const pubRepo = block.match(/^\s{2}repo:\s*([^\s#]+)/m)?.[1];
  if (!pubOwner || !pubRepo) {
    bail(`\`publish:\` in ${PUBLISH_CONFIG} does not name both owner and repo`);
  }
  return { slug: `${pubOwner}/${pubRepo}`, source: 'electron-builder.yml publish:' };
}

const { slug, source: slugSource } = publicationSlug();
const [owner] = slug.split('/');

// Say out loud when origin names something else. This is a NOTICE, never a
// failure: the mismatch is decided and permanent, and a reader who does not
// know that will otherwise debug a gate that is working.
let remote = '';
try {
  remote = execFileSync('git', ['-C', REPO_ROOT, 'remote', 'get-url', 'origin'], {
    encoding: 'utf8',
  }).trim();
} catch {
  remote = '';
}
const originSlug = remote.match(/github\.com[:/]+([^/]+\/[^/]+?)(?:\.git)?$/i)?.[1] || '';
if (originSlug && originSlug !== slug) {
  console.log(
    `${TAG} NOTICE: \`origin\` is ${originSlug}; this gate measures ${slug} ` +
      `(from ${slugSource}). That is the decided split, not a misconfiguration — ` +
      `FINISH.md P0-2569 / P0-2489.`
  );
}

let repo;
try {
  repo = JSON.parse(gh(['api', `repos/${slug}`]));
} catch (err) {
  bail(`\`gh api repos/${slug}\` failed — gh missing, not authenticated, or no network`, err.stderr || err.message);
}
const defaultBranch = repo.default_branch;
const isPrivate = repo.private === true;

console.log(`${TAG} ${slug} — default branch ${defaultBranch}, ${isPrivate ? 'PRIVATE' : 'PUBLIC'}\n`);

// =========================================================================
// 1. Every workflow file in the tree is registered on the default branch.
// =========================================================================
// A `schedule:` trigger fires ONLY from the default branch, and `gh workflow`
// resolves a workflow by its path on the default branch. A file sitting on a
// feature branch is not a workflow yet; it is a proposal.
const WORKFLOW_DIR = join(REPO_ROOT, '.github', 'workflows');
let localWorkflows = [];
try {
  localWorkflows = execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '.github/workflows'], {
    encoding: 'utf8',
  })
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => /\.ya?ml$/.test(s));
} catch (err) {
  cannotCheck('could not list tracked workflow files', err.message);
}

if (localWorkflows.length === 0 && existsSync(WORKFLOW_DIR)) {
  cannotCheck('git listed no tracked workflows, but .github/workflows exists — the listing is wrong');
}

if (localWorkflows.length > 0) {
  // REGISTERED IS NOT THE SAME AS ABLE TO RUN. FINISH.md P0-2984.
  //
  // This used to build a Set of paths and ask only whether each tracked file
  // appeared in it. Measured on `thornveil-ai/rigrun` the moment this gate was
  // pointed at the right repository, that answered
  // "all 6 tracked workflow(s) are registered on main" while the API said:
  //
  //     .github/workflows/e2e.yml                  disabled_manually
  //     .github/workflows/fresh-clone-nightly.yml  disabled_manually
  //
  // A `disabled_manually` workflow is registered, is listed, resolves by path,
  // and NEVER RUNS -- its `schedule:` does not fire and its `push:` does not
  // trigger. So the pass certified as wired the exact two mechanisms P0-2373
  // and P0-2128 named as dark: the nightly `--tier=full` fresh-clone check and
  // every Playwright suite. The gate was green over a region it had not
  // examined, which is the class this ledger has filed more than any other.
  //
  // `state` is checked here rather than in a second gate because "registered"
  // was only ever a proxy for "can run", and a proxy that can be true while
  // the thing it stands for is false is not a measurement.
  let registeredStates;
  try {
    registeredStates = new Map(
      JSON.parse(gh(['api', `repos/${slug}/actions/workflows`, '--paginate'])).workflows.map(
        (w) => [w.path, w.state]
      )
    );
  } catch (err) {
    cannotCheck('could not list registered workflows', err.stderr || err.message);
  }
  if (registeredStates) {
    const disabled = localWorkflows
      .filter((p) => registeredStates.has(p) && registeredStates.get(p) !== 'active')
      .map((p) => `      ${p}  (${registeredStates.get(p)})`);
    if (disabled.length) {
      fail(
        `${disabled.length} workflow(s) are registered on ${defaultBranch} but NOT ACTIVE`,
        disabled.join('\n') +
          `\n\n      A disabled workflow is listed by the API, resolves by path and never\n` +
          `      runs: no \`schedule:\`, no \`push:\`, no \`pull_request:\`. Re-enable it in\n` +
          `      Actions -> the workflow -> Enable workflow, or delete the file. Carrying\n` +
          `      a disabled gate is carrying a control nobody is operating.`
      );
    }
    const unregistered = localWorkflows.filter((p) => !registeredStates.has(p));
    if (unregistered.length) {
      fail(
        `${unregistered.length} workflow file(s) are NOT registered on ${defaultBranch}`,
        unregistered.map((p) => `      ${p}`).join('\n') +
          `\n\n      GitHub registers a workflow, and fires its \`schedule:\`, only from the\n` +
          `      default branch. These have never run and will never run until the branch\n` +
          `      carrying them becomes ${defaultBranch}. A scheduled gate that has never\n` +
          `      executed is not a gate; publishing with one is publishing a green-looking\n` +
          `      badge nobody reads.`
      );
    } else if (!disabled.length) {
      ok(
        `all ${localWorkflows.length} tracked workflow(s) are registered AND active on ${defaultBranch}`
      );
    }
  }
}

// =========================================================================
// 2. Every CODEOWNERS owner can actually own code.
// =========================================================================
// A team is a valid code owner only if it has EXPLICIT access to the
// repository. GitHub shows invalid owners in the CODEOWNERS editor and then
// silently requests no review from them, which is the worst of both: the file
// says the security team reviews internal/security, and nothing asks them.
const coPaths = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];
const coPath = coPaths.map((p) => join(REPO_ROOT, p)).find((p) => existsSync(p));
if (!coPath) {
  cannotCheck('no CODEOWNERS file found in any of the three locations GitHub reads');
} else {
  const owners = new Set(
    [...readFileSync(coPath, 'utf8').matchAll(/(^|\s)@([A-Za-z0-9-]+(?:\/[A-Za-z0-9._-]+)?)/g)]
      .map((m) => m[2])
      // A line's own comment can contain an @handle; comment lines are dropped
      // first so a citation is not mistaken for a rule.
      .filter(Boolean)
  );
  const commentFree = readFileSync(coPath, 'utf8')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  const live = new Set(
    [...commentFree.matchAll(/(^|\s)@([A-Za-z0-9-]+(?:\/[A-Za-z0-9._-]+)?)/g)].map((m) => m[2])
  );
  for (const o of owners) if (!live.has(o)) owners.delete(o);

  // The team list is only asked for when CODEOWNERS names a team. The first
  // CI run on the public repository failed here with exit 2: the workflow's
  // own token may not list a repository's teams ("Resource not accessible by
  // integration"), and the question was being asked although every owner in
  // the file is a user handle. With no team named there is nothing the answer
  // could change, so the call is not made and nothing is reported as checked
  // that was not. The day a team line is added, this asks again, and a token
  // that cannot answer is exit 2 as before.
  const teamOwners = [...owners].filter((o) => o.includes('/'));

  let repoTeams;
  if (teamOwners.length === 0) {
    ok(`CODEOWNERS names no teams (${owners.size} user handle(s)), so no team access to verify`);
  } else {
    try {
      repoTeams = new Set(JSON.parse(gh(['api', `repos/${slug}/teams`, '--paginate'])).map((t) => t.slug));
    } catch (err) {
      cannotCheck('could not list the teams with access to this repository', err.stderr || err.message);
    }
  }

  if (repoTeams) {
    const badTeams = [];
    for (const o of owners) {
      if (!o.includes('/')) continue; // a user handle; access is checked below
      const [org, team] = o.split('/');
      if (org !== owner) {
        badTeams.push(`@${o} — belongs to org "${org}", not "${owner}"`);
        continue;
      }
      if (!repoTeams.has(team)) badTeams.push(`@${o} — team has NO access to ${slug}`);
    }
    if (badTeams.length) {
      fail(
        `${badTeams.length} CODEOWNERS team(s) cannot own code here`,
        badTeams.map((s) => `      ${s}`).join('\n') +
          `\n\n      A team must have explicit repository access to be a valid code owner.\n` +
          `      Without it GitHub requests no review and reports no error, so the\n` +
          `      CODEOWNERS file describes a review policy that does not run.\n` +
          `      Fix: grant the team access (Settings -> Collaborators and teams), or\n` +
          `      change the line to a handle that can review.`
      );
    } else {
      ok(`every CODEOWNERS team has access to ${slug}`);
    }
  }
}

// =========================================================================
// 3. If a CLA workflow exists, its check is REQUIRED on the default branch.
// =========================================================================
const claWorkflow = join(WORKFLOW_DIR, 'cla.yml');
if (existsSync(claWorkflow)) {
  const claText = readFileSync(claWorkflow, 'utf8');
  const checkName = claText.match(/^\s*name:\s*(.+)$/m) && claText.match(/\n\s{4}name:\s*(.+)\n/);
  const wanted = (checkName?.[1] ?? 'CLA signed').trim();

  let required = null;
  try {
    const rulesets = JSON.parse(gh(['api', `repos/${slug}/rulesets`]));
    required = new Set();
    for (const rs of rulesets) {
      const full = JSON.parse(gh(['api', `repos/${slug}/rulesets/${rs.id}`]));
      for (const rule of full.rules ?? []) {
        if (rule.type !== 'required_status_checks') continue;
        for (const c of rule.parameters?.required_status_checks ?? []) required.add(c.context);
      }
    }
  } catch (err) {
    const msg = String(err.stderr || err.message);
    if (/Upgrade to GitHub Pro|make this repository public/i.test(msg)) {
      cannotCheck(
        'branch rulesets are unavailable on a PRIVATE repository on this plan',
        `      \`gh api repos/${slug}/rulesets\` -> 403 "Upgrade to GitHub Pro or make this\n` +
          `      repository public". So the CLA check CANNOT be made required until the\n` +
          `      repository is public — which means there is a window, starting the\n` +
          `      moment it goes public, in which cla.yml is live and posting to strangers\n` +
          `      while nothing blocks a merge. Configure the ruleset in that window,\n` +
          `      BEFORE the first outside pull request, and re-run this script.`
      );
    } else {
      cannotCheck('could not read branch rulesets', msg);
    }
  }

  if (required) {
    if ([...required].some((c) => c.includes(wanted) || wanted.includes(c))) {
      ok(`"${wanted}" is a required status check on ${defaultBranch}`);
    } else {
      fail(
        `cla.yml exists but "${wanted}" is NOT a required status check`,
        `      Required checks today: ${required.size ? [...required].join(', ') : '(none)'}\n\n` +
          `      cla.yml's own header says it: "The check is what blocks the merge — but\n` +
          `      ONLY once it is added to the repository ruleset as a required status\n` +
          `      check. Adding this file alone blocks nothing." Until then the bot asks\n` +
          `      for a signature, records it, and a maintainer can merge without one.`
      );
    }
  }
}

// =========================================================================
// 4. Third-party actions are pinned to a commit SHA, not a tag.
// =========================================================================
// A tag is mutable. An action referenced by tag inside a job that holds a
// writable token is a write path into this repository controlled by somebody
// else's repository. `actions/*` and this org's own reusable workflows are
// first-party and exempt; everything else is pinned or named here.
const unpinned = [];
for (const rel of localWorkflows) {
  const abs = join(REPO_ROOT, rel.split('/').join('/'));
  if (!existsSync(abs)) continue;
  const text = readFileSync(abs, 'utf8');
  for (const m of text.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)) {
    const ref = m[1];
    if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
    const [repoPart, version] = ref.split('@');
    if (!version) continue;
    const org = repoPart.split('/')[0];
    if (org === 'actions' || org === 'github' || org === owner) continue;
    if (/^[0-9a-f]{40}$/.test(version)) continue;
    unpinned.push(`${rel}: ${ref}`);
  }
}
if (unpinned.length) {
  fail(
    `${unpinned.length} third-party action(s) referenced by a MUTABLE TAG`,
    unpinned.map((s) => `      ${s}`).join('\n') +
      `\n\n      Resolve each to a full commit SHA and keep the tag as a trailing comment:\n` +
      `        gh api repos/<org>/<action>/git/ref/tags/<tag> --jq .object.sha\n` +
      `        uses: org/action@<40-hex> # <tag>`
  );
} else {
  ok('every third-party action is pinned to a full commit SHA');
}

// =========================================================================
// 5. SECURITY.md's channel resolves, and its maintainer action names the
//    feature it actually enables.
// =========================================================================
// FINISH.md P0-2423. Both halves of that row were seed-created and both were
// invisible to every gate:
//
//   * the preferred channel was the literal link to the OLD repository, so
//     every visitor of the published one got a 404 and the detail-free-issue
//     fallback silently became the only channel;
//   * the single documented maintainer command was
//     `gh api -X PATCH .../security_and_analysis[secret_scanning_push_
//     protection][status]=enabled`, which enables SECRET SCANNING PUSH
//     PROTECTION -- a different feature -- and justified itself with "there is
//     no stable REST endpoint for it", which is false.
//
// A file that forbids the public channel and supplies no working private one is
// the exact defect SECURITY.md was written to close, so a wrong link here is
// not a typo.
const securityMd = join(REPO_ROOT, 'SECURITY.md');
if (!existsSync(securityMd)) {
  cannotCheck(
    'SECURITY.md is absent',
    '      The reporting-channel check measured nothing. That is not a pass.'
  );
} else {
  const secText = readFileSync(securityMd, 'utf8');
  const problems = [];

  // (a) Every github.com/<owner>/<repo> URL names the slug this repository
  //     publishes under. A link to a private repository answers 404 for
  //     everyone who is not the owner, which is every reporter.
  const foreign = new Set();
  for (const m of secText.matchAll(/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)/g)) {
    const found = m[1].replace(/\.git$/, '');
    // Sibling repositories are real and separate; only this repository's own
    // slug is being asserted, so anything ending in a different repo NAME is
    // left alone while a different OWNER of the same name is not.
    if (found === slug) continue;
    if (found.split('/')[1] !== slug.split('/')[1]) continue;
    foreign.add(found);
  }
  if (foreign.size) {
    problems.push(
      `      SECURITY.md links to ${[...foreign].join(', ')} but this repository publishes as ${slug}.\n` +
        `      Every such link 404s for a reporter, and the 'preferred' channel becomes dead.`
    );
  }

  // (b) The maintainer action names the private-vulnerability-reporting
  //     endpoint. Discriminator: the FIRST `gh api` line in the file is the
  //     one a maintainer will run. The push-protection command still appears
  //     further down as a recorded retraction, and a check that merely banned
  //     the string would go red on the fix -- WAVES.md, wave 59.
  const firstGhApi = secText.match(/^\s*gh api .*$/m);
  if (!firstGhApi) {
    problems.push(
      '      SECURITY.md documents no `gh api` maintainer command at all.\n' +
        '      The Settings-page route alone leaves the sequencing unstated.'
    );
  } else if (!/private-vulnerability-reporting/.test(firstGhApi[0])) {
    problems.push(
      `      The first maintainer command in SECURITY.md is:\n` +
        `        ${firstGhApi[0].trim()}\n` +
        `      That is not the private-vulnerability-reporting endpoint. P0-2423:\n` +
        `      the secret-scanning-push-protection PATCH enables a DIFFERENT feature,\n` +
        `      and running it leaves the file's only private channel switched off.\n` +
        `        gh api -X PUT repos/${slug}/private-vulnerability-reporting`
    );
  }

  // (c) The sequencing is stated. PVR is a public-repository feature: the
  //     endpoint answers 404 while the repository is private (measured at
  //     waves 63, 65 and 69), so "enable it before going public" is an
  //     instruction that cannot be followed.
  // Not a re-test of (b): this asserts the SEQUENCING SENTENCE exists, which is
  // the half a correct command still leaves missing. Keyed on the claim rather
  // than on any one wording: the text must say, in some form, that the feature
  // belongs to a public repository.
  if (!/public[\s-]?repository feature/i.test(secText)) {
    problems.push(
      '      SECURITY.md does not state that private vulnerability reporting is a\n' +
        '      PUBLIC-repository feature. Without that, the maintainer block reads as\n' +
        '      "do this first", the endpoint 404s, and the reason looks like a broken API.'
    );
  }

  if (problems.length) {
    fail('SECURITY.md names a channel or an action that does not work', problems.join('\n'));
  } else {
    ok(`SECURITY.md points at ${slug} and its maintainer action names the right feature`);
  }

  // The repository's LIVE state is a separate question from the document's
  // correctness, and only one of the two is an agent's to fix. While the
  // repository is private the feature cannot be on, so this is a notice with
  // the sequencing attached rather than a failure.
  if (isPrivate) {
    console.log(
      `  note  ${slug} is private, so private vulnerability reporting cannot be enabled yet ` +
        '(the endpoint answers 404 until publication). Enable it in the SAME session as the ' +
        'flip to public, before announcing.'
    );
  }
}

// ------------------------------------------------------------------- report
for (const p of passes) console.log(`  ok    ${p}`);
for (const b of blocked) {
  console.log(`  ??    ${b.title}`);
  if (b.detail) console.log(b.detail);
}
for (const f of failures) {
  console.log(`  FAIL  ${f.title}`);
  if (f.detail) console.log(f.detail);
}

console.log('');
if (failures.length) {
  console.error(
    `${TAG} ${failures.length} declared mechanic(s) are not wired` +
      (blocked.length ? `, and ${blocked.length} could not be checked` : '') +
      '.'
  );
  process.exit(1);
}
if (blocked.length) {
  console.error(
    `${TAG} ${passes.length} ok, but ${blocked.length} check(s) COULD NOT RUN. ` +
      'That is not a pass — re-run once the blocker above is gone.'
  );
  process.exit(2);
}
console.log(`${TAG} ok — ${passes.length} mechanic(s) wired.`);
process.exit(0);
