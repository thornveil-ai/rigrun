#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-692 — every label an issue template names exists on the
 * repository.
 *
 * WHY THIS IS A GATE AND NOT A ONE-TIME FIX
 * -----------------------------------------
 * GitHub applies the labels in a template's `labels:` list that exist, and
 * SILENTLY DROPS the ones that do not. There is no warning in the template
 * editor, no error when the issue opens, and nothing in the opened issue to
 * say a label was requested and refused. The only visible symptom is an issue
 * with fewer labels than the template asked for — which looks exactly like a
 * template that asked for fewer labels.
 *
 * Measured on 2026-09-15, at 5783a47d, against the live label list:
 *
 *     feature_request.md   labels: ["feature", "needs-triage"]
 *     repository has:      enhancement, type: feat, status: triage, ...
 *
 * NEITHER name existed. Every feature request opened from that template since
 * the template was written arrived with NO labels, and never entered the
 * triage queue that `status: triage` is the entry point for. The template had
 * been correct-looking and inert for its entire life.
 *
 * This is the same defect family as a Playwright config no workflow runs or a
 * gate script nothing invokes: a declaration that reads as coverage and
 * performs none. The repository is about to be public, where the issue
 * templates are the first mechanism a stranger touches.
 *
 * THREE EXIT CODES
 * ----------------
 *   0  checked, every named label exists.
 *   1  checked, and a template names a label the repository does not have.
 *   2  COULD NOT CHECK — no `gh`, not authenticated, no origin remote, the
 *      API refused, or a template's front matter did not parse. This is a
 *      defect in the gate or its environment, NOT a verdict about the
 *      templates, and it must never be reported as a pass. There is no
 *      hardcoded label list to fall back to on purpose: a fallback list would
 *      be a second copy of the repository's labels, diverging from the moment
 *      it was written, and this gate would then be checking the templates
 *      against itself.
 *
 * Run:
 *     node .github/scripts/check-issue-template-labels.mjs
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const TEMPLATE_DIR = join(REPO_ROOT, '.github', 'ISSUE_TEMPLATE');

const TAG = '[check:issue-template-labels]';

function cannotCheck(why, detail) {
  console.error(`${TAG} COULD NOT CHECK: ${why}`);
  if (detail) console.error(`${TAG}   ${String(detail).trim().split('\n')[0]}`);
  console.error(
    `${TAG} exit 2 — this says nothing about the templates. It says this gate did not run.`
  );
  process.exit(2);
}

// ---------------------------------------------------------------- templates
if (!existsSync(TEMPLATE_DIR)) {
  cannotCheck(`no ${TEMPLATE_DIR} — the directory this gate reads does not exist`);
}

const files = readdirSync(TEMPLATE_DIR).filter((f) => /\.(md|ya?ml)$/i.test(f) && f !== 'config.yml');

if (files.length === 0) {
  cannotCheck(`${TEMPLATE_DIR} holds no issue templates — nothing to check, which is not a pass`);
}

/**
 * Pull the `labels:` value out of a template.
 *
 * Markdown templates carry YAML front matter between `---` fences. YAML issue
 * forms carry `labels:` at the top level of the document itself. Both spell the
 * value either as a flow sequence (["a", "b"]), a block sequence (- a), or a
 * bare comma-separated scalar (a, b) — GitHub accepts all three, so all three
 * are parsed here rather than assuming the one this repository happens to use.
 */
function labelsIn(text, file) {
  const fm = text.startsWith('---') ? text.slice(3).split(/\n---\s*(\n|$)/)[0] : text;

  const lines = fm.split('\n');
  const idx = lines.findIndex((l) => /^labels\s*:/.test(l));
  if (idx === -1) return []; // a template may legitimately request no labels

  const head = lines[idx].replace(/^labels\s*:\s*/, '').trim();

  // Flow sequence on one line: labels: ["a", "b"]  /  labels: [a, b]
  if (head.startsWith('[')) {
    const close = head.indexOf(']');
    if (close === -1) {
      cannotCheck(`${file}: labels: opens a flow sequence that does not close on the same line`);
    }
    return head
      .slice(1, close)
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);
  }

  // Block sequence: labels:\n  - a\n  - b
  if (head === '') {
    const out = [];
    for (let i = idx + 1; i < lines.length; i++) {
      const m = lines[i].match(/^\s*-\s*(.+?)\s*$/);
      if (!m) {
        if (/^\s*(#.*)?$/.test(lines[i])) continue;
        break;
      }
      out.push(m[1].replace(/^["']|["']$/g, ''));
    }
    return out;
  }

  // Bare scalar: labels: bug, needs-triage
  return head
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

const requested = new Map(); // label -> [files]
for (const f of files) {
  let text;
  try {
    text = readFileSync(join(TEMPLATE_DIR, f), 'utf8');
  } catch (err) {
    cannotCheck(`${f} could not be read`, err.message);
  }
  for (const label of labelsIn(text, f)) {
    if (!requested.has(label)) requested.set(label, []);
    requested.get(label).push(f);
  }
}

if (requested.size === 0) {
  console.log(`${TAG} ok — ${files.length} template(s), none request a label.`);
  process.exit(0);
}

// -------------------------------------------------------------- the live set
// owner/repo is DERIVED, never hardcoded:
//   1. RIGRUN_PUBLICATION_REPO env override (when explicitly directed)
//   2. `origin` remote when it points at github.com (preserves fork checks)
//   3. rigrun-desktop/electron-builder.yml's `publish:` block (same single
//      source of truth as check-publication-readiness.mjs, so local path
//      clones, worktrees, and git-archive exports still resolve the real repo).
const PUBLISH_CONFIG = join(REPO_ROOT, 'rigrun-desktop', 'electron-builder.yml');

function publishBlockSlug() {
  if (!existsSync(PUBLISH_CONFIG)) return null;
  let rawYaml;
  try {
    rawYaml = readFileSync(PUBLISH_CONFIG, 'utf8');
  } catch {
    return null;
  }
  const lines = rawYaml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^publish:\s*(#.*)?$/.test(l));
  if (start === -1) return null;
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i])) break;
    body.push(lines[i]);
  }
  const block = body.join('\n');
  const pubOwner = block.match(/^\s{2}owner:\s*([^\s#]+)/m)?.[1]?.replace(/^["']|["']$/g, '');
  const pubRepo = block.match(/^\s{2}repo:\s*([^\s#]+)/m)?.[1]?.replace(/^["']|["']$/g, '');
  if (!pubOwner || !pubRepo) return null;
  return `${pubOwner}/${pubRepo}`;
}

function resolveSlug() {
  const override = (process.env.RIGRUN_PUBLICATION_REPO || '').trim();
  if (override) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(override)) {
      cannotCheck(`RIGRUN_PUBLICATION_REPO is not an owner/name slug: ${override}`);
    }
    return override;
  }

  let remote = '';
  try {
    remote = execFileSync('git', ['-C', REPO_ROOT, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    remote = '';
  }

  const fromOrigin = remote.match(/github\.com[:/]+([^/]+\/[^/]+?)(?:\.git)?$/i)?.[1];
  if (fromOrigin) return fromOrigin;

  const fromPublish = publishBlockSlug();
  if (fromPublish) return fromPublish;

  if (!remote) {
    cannotCheck('no `origin` remote and no `publish:` block in electron-builder.yml — cannot tell which repository to ask');
  }
  cannotCheck(`origin is not a github.com remote and no publish block found: ${remote}`);
}

async function fetchLiveLabelsViaHTTP(repoSlug) {
  const token = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'rigrun-check-issue-template-labels',
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const names = [];
  let url = `https://api.github.com/repos/${repoSlug}/labels?per_page=100`;
  while (url) {
    const resp = await fetch(url, { headers });
    if (!resp.ok) {
      throw new Error(`GitHub REST API HTTP ${resp.status} for ${url}`);
    }
    const items = await resp.json();
    if (!Array.isArray(items)) {
      throw new Error(`GitHub REST API returned non-array payload for ${url}`);
    }
    for (const item of items) {
      if (item && typeof item.name === 'string' && item.name.trim()) {
        names.push(item.name.trim());
      }
    }
    const link = resp.headers.get('link') || '';
    const nextMatch = link.match(/<([^>]+)>;\s*rel="next"/i);
    url = nextMatch ? nextMatch[1] : null;
  }
  return names;
}

const slug = resolveSlug();

let liveNames;
try {
  const raw = execFileSync('gh', ['api', `repos/${slug}/labels`, '--paginate', '--jq', '.[].name'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  liveNames = raw
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
} catch (ghErr) {
  try {
    liveNames = await fetchLiveLabelsViaHTTP(slug);
  } catch (httpErr) {
    cannotCheck(
      `could not query labels for ${slug} via \`gh api\` or GitHub REST API — gh/token missing or no network`,
      `${String(ghErr.stderr || ghErr.message).trim().split('\n')[0]} | ${httpErr.message}`
    );
  }
}

const live = new Set(liveNames);

if (live.size === 0) {
  cannotCheck(`${slug} reported zero labels — every repository has some, so this is not an answer`);
}

// ------------------------------------------------------------------- verdict
const missing = [...requested.entries()].filter(([label]) => !live.has(label));

if (missing.length === 0) {
  console.log(
    `${TAG} ok — ${requested.size} label(s) across ${files.length} template(s), all present on ${slug}.`
  );
  process.exit(0);
}

console.error(`${TAG} FAIL — an issue template names a label ${slug} does not have.\n`);
for (const [label, where] of missing) {
  const near = [...live].filter(
    (l) => l.includes(label) || label.includes(l) || l.split(': ').pop() === label
  );
  console.error(`  "${label}"  requested by ${where.join(', ')}`);
  if (near.length) console.error(`      did you mean: ${near.map((n) => `"${n}"`).join(', ')}`);
}
console.error(
  `\n  GitHub drops a label it cannot find WITHOUT reporting it, so an issue opened\n` +
    `  from these templates arrives with fewer labels than the template asked for and\n` +
    `  nothing anywhere says why. Fix the template to name a label that exists, or\n` +
    `  create the label on ${slug}.\n`
);
process.exit(1);
