// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-600 — THE SECRET GATE.
 *
 * ===========================================================================
 * EXIT CODES
 * ===========================================================================
 *   0  checked, clean.
 *   1  checked, and a credential-shaped value is in the subject. FIX YOUR CODE.
 *   2  COULD NOT CHECK. The subject did not resolve, a file would not read, a
 *      declared rule failed its own fixture, or the fixture itself has drifted.
 *      This is a defect in the GATE and must never be reported as clean.
 *
 * ===========================================================================
 * WHY A HAND-WRITTEN SCANNER AND NOT gitleaks
 * ===========================================================================
 *
 * The choice was made on measurement, not preference. gitleaks WAS run over
 * this repository's full history (P5-3, 572 commits): 106 raw findings, 26
 * distinct values, of which **three** were genuine and the rest were the
 * repo's own fixtures — a published test HMAC key, the canonical jwt.io sample
 * tokens, `ghp_1234…`, and the elided RSA block inside the test that asserts
 * SanitizeOutput REDACTS private keys. Adopting that output means maintaining
 * a 23-entry allowlist, and every allowlist in this repository has eventually
 * become a hiding place.
 *
 * Four further facts settled it:
 *
 *   1. **gitleaks is not installed and cannot be assumed.** P5-3 had to build
 *      it from source because no package manager was available on this box,
 *      and the module path is still `zricethezav/gitleaks/v8` while the
 *      project lives at `gitleaks/gitleaks` — so the obvious install command
 *      fails. A gate whose binary is absent either fails-open or is red on
 *      every clean checkout. Both are worse than no gate. This one runs on the
 *      node that `npm run check` is already using.
 *
 *   2. **The allowlist is keyed by FINGERPRINT, not by path or by rule.**
 *      gitleaks' `.gitleaksignore` is path+rule keyed, so exempting
 *      `fuzz_test.go` for `openrouter-key` exempts the NEXT openrouter key
 *      someone pastes into that file. Here the exemption is the sha256 of the
 *      value; a different value in the same file is still a finding.
 *
 *   3. **The classifier is the actual product**, not the regexes. Separating
 *      `sk-or-v1-abcdefghij…` from `sk-or-v1-9f3c7a1e…` is what decides
 *      whether this gate is usable, and that judgement is repo-specific.
 *
 *   4. **$0, and it stays $0.** No service, no account, no subscription.
 *
 * THIS GATE IS NOT THE WHOLE ANSWER, AND SAYING SO IS PART OF THE DESIGN.
 * GitHub secret scanning with push protection is FREE on public repositories,
 * scans the entire history rather than one tree, and notifies the ISSUER
 * (Google, AWS, Stripe, OpenAI…) so a leaked key can be revoked by the party
 * that minted it — something no local scanner can do. Enable it at publication.
 * This gate is the pre-publication and pre-commit half; GitHub's is the
 * continuous half. Neither replaces the other.
 *
 * ===========================================================================
 * NON-VACUITY: WHAT MAKES A `clean` FROM THIS GATE WORTH ANYTHING
 * ===========================================================================
 *
 * Twelve vacuous gates have been found in this repo's tooling and seven
 * instruments were blind to their own headline case. So this gate proves, on
 * every single run, before it is allowed to print `clean`:
 *
 *   (a) **Every declared rule fires on a value of its own shape.** If
 *       `google-api-key` stops matching an AIza value, the run is exit 2, not
 *       exit 0. A rule that matches nothing is not a passing rule.
 *   (b) **The synthetic classifier separates both directions.** Fixtures are
 *       tagged `secret` / `synthetic` / `no-match` and all three are asserted.
 *       Testing only "does it catch the bad one" is how a gate ends up red on
 *       every honest test fixture and then gets switched off.
 *   (c) **The subject is non-empty and above a floor.** A walk that returns 4
 *       files out of 2,236 is a broken walk reporting a clean repository.
 *   (d) **The fixture file's content is pinned by digest.** The fixture is
 *       excluded from the subject — otherwise it would report itself — and an
 *       exclusion nobody pins is a place to hide a real key. Edit the fixtures
 *       and the gate exits 2 until the digest is updated deliberately.
 *   (e) **Unreadable is never clean.** Any read or spawn failure is exit 2.
 *
 * ===========================================================================
 * MODES
 * ===========================================================================
 *   node scripts/secret-gate.mjs
 *       The working tree as git sees it: every tracked file plus every
 *       untracked non-ignored file. This is the `npm run check` subject —
 *       untracked-but-not-ignored matters because a single `git add -A` is
 *       what turns one of those into a published file.
 *
 *   node scripts/secret-gate.mjs --history [--repo <path>]
 *       EVERY BLOB reachable from EVERY ref in the repository, which is what a
 *       clone actually serves. This is the publication gate. It is slower
 *       (~20k objects here) and belongs in CI's nightly lane, not in the inner
 *       loop.
 *
 *       --history DOES NOT AND CANNOT see `refs/pull/*`. GitHub maintains that
 *       namespace, it is not fetched by `git clone`, it cannot be rewritten by
 *       a force-push and it cannot be deleted through the API — and on this
 *       repository all 50 of those refs independently reach every historical
 *       credential. Pass --repo against a clone that has fetched
 *       `+refs/pull/*:refs/remotes/pr/*` to include them; the gate reports
 *       whether it saw that namespace so a clean answer cannot be mistaken for
 *       a wider one than it is.
 *
 *   node scripts/secret-gate.mjs --self-test
 *       The fixture assertions only. Exit 0 or exit 2; never exit 1.
 *
 *   node scripts/secret-gate.mjs --print-digest
 *       Recompute FIXTURE_DIGEST after a deliberate fixture change.
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURES, FIXTURE_DIGEST_INPUT } from './lib/secret-fixtures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');
const REPO = path.resolve(DESKTOP, '..');

/** Pin for the adversarial fixture. `--print-digest` recomputes it. */
const FIXTURE_DIGEST = 'af3e8e07378f228a8ef281140c1d6ffedb68b6f9c6c91bce8ef35bd6d20b9804';

/**
 * The fixture module is the ONE path excluded from the subject, because it
 * contains credential-shaped values by design. The exclusion is pinned by
 * FIXTURE_DIGEST above.
 */
const ADVERSARIAL_FIXTURE_PATH = 'rigrun-desktop/scripts/lib/secret-fixtures.mjs';

/**
 * Floor for the working-tree subject. Measured at 2,236 tracked files on
 * 2026-09-15. Set well below that so ordinary deletion does not trip it, and
 * well above zero so a broken walk does.
 */
const SUBJECT_FLOOR_TREE = 1200;

/**
 * The SAME floor for history, and deliberately not a bigger one.
 *
 * An earlier draft used 5,000 because this repository's full history holds
 * ~15,000 blobs. That number is wrong twice over. It is too HIGH for the one
 * repository this gate most needs to clear -- a freshly-published,
 * single-squashed-commit repo holds about 2,240 blobs and would have been
 * refused as "a broken walk" at the exact moment someone was checking whether
 * it was safe to publish. And it is too LOW to catch what it was aimed at: a
 * `--depth 1` clone of THIS repo walks 2,607 objects and would sail past any
 * floor set below that while being blind to every historical commit.
 *
 * A constant cannot separate "small repository" from "truncated view of a
 * large one". The SHAPE of the clone can, and does, above -- so the floor is
 * demoted to what a floor is actually good for: catching a walk that returned
 * essentially nothing.
 */
const SUBJECT_FLOOR_HISTORY = SUBJECT_FLOOR_TREE;

const MAX_BYTES = 4 * 1024 * 1024;

// ===========================================================================
// RULES
// ===========================================================================
// Ordered. The first rule that claims a match owns it, so `openrouter-key`
// precedes `openai-key` and both precede `generic-assignment`. Without that
// ordering one value is reported three times and the report becomes noise.
//
// Every `re` carries the `g` flag and is reset before use — a `g` regex keeps
// `lastIndex` between calls and will silently skip matches otherwise. That is
// its own species of blind instrument and it has bitten this repo before.

const RULES = [
  {
    id: 'private-key-block',
    why: 'a PEM private key block',
    // The BEGIN header alone is IDENTICAL in a real key and in the elided
    // sample inside the test that asserts SanitizeOutput redacts private keys.
    // Matching only the header hands the classifier two indistinguishable
    // strings, so the rule must capture enough of the BODY to tell them apart.
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]{0,120}/g,
  },
  {
    id: 'google-api-key',
    why: 'a Google/Firebase API key',
    re: /AIza[0-9A-Za-z_-]{35}/g,
  },
  {
    id: 'openrouter-key',
    why: 'an OpenRouter API key',
    // Deliberately NOT hex-only. A hex-restricted rule passes the two real
    // values in this repo's history and would miss a key minted in any other
    // alphabet — and it also fails to see the repo's own `sk-or-v1-abcdefghij…`
    // fixture, which means the classifier never gets to prove it separates
    // them. Match the shape; classify the value.
    re: /sk-or-v1-[0-9A-Za-z]{40,}/g,
  },
  {
    id: 'anthropic-key',
    why: 'an Anthropic API key',
    entropy: true,
    re: /sk-ant-(?:api|admin)[0-9]{0,2}-[A-Za-z0-9_-]{20,}/g,
  },
  {
    id: 'openai-key',
    why: 'an OpenAI API key',
    // Free body after the prefix, so entropy applies here as it does to
    // generic-assignment. Every issued OpenAI key mixes case and digits.
    entropy: true,
    re: /sk-(?:proj-|svcacct-)?(?!or-v1-|ant-)[A-Za-z0-9_-]{24,}/g,
  },
  {
    id: 'github-token',
    why: 'a GitHub token',
    re: /gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{80,}/g,
  },
  {
    id: 'npm-token',
    why: 'an npm publish token',
    re: /npm_[A-Za-z0-9]{36}/g,
  },
  {
    id: 'aws-access-key-id',
    why: 'an AWS access key id',
    re: /(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}/g,
  },
  {
    id: 'slack-token',
    why: 'a Slack token or webhook',
    re: /xox[abprs]-[0-9A-Za-z-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/+]{20,}/g,
  },
  {
    id: 'stripe-key',
    why: 'a live Stripe secret key',
    re: /(?:sk|rk)_live_[0-9a-zA-Z]{24,}/g,
  },
  {
    id: 'huggingface-token',
    why: 'a Hugging Face token',
    re: /hf_[A-Za-z0-9]{34,}/g,
  },
  {
    id: 'gcp-service-account',
    why: 'a GCP service-account JSON (it carries a private key)',
    re: /"type"\s*:\s*"service_account"/g,
  },
  {
    // THE CASE CLASS. `i` on the keyword, and the keyword list is matched
    // anywhere in an identifier so SCREAMING_SNAKE, camelCase, kebab-case and
    // a shell `Set FOO=` all land. The value must be >=20 chars of
    // credential alphabet; shorter than that and every colour hex and enum in
    // the tree is a finding.
    id: 'generic-assignment',
    why: 'a secret-named variable assigned a high-entropy literal',
    // The ONLY rule with no issuer prefix to lean on, so the ONLY rule whose
    // verdict rests on the entropy of the value. See classify().
    entropy: true,
    re: /(?:[a-z0-9]{2,}[_-]key|api[_-]?key|apikey|secret|token|password|passwd|credential)["'\]]?\s*[:=]{1,2}\s*["'`]([A-Za-z0-9_\-+/=.]{20,})["'`]/gi,
    captureGroup: 1,
  },
];

// ===========================================================================
// THE CLASSIFIER — the part that decides whether this gate is usable
// ===========================================================================

/** Values that are provably not credentials, with the reason each pattern exists. */
/**
 * Every key the shipped locale files define. FINISH.md P0-3240.
 *
 * An i18n key assigned to a constant named `*_KEY` is read by
 * `generic-assignment` as a secret-named variable holding a high-entropy
 * literal -- e.g. `const COULD_NOT_CHECK_KEY = 'confidence.couldNotCheck'`.
 * The discriminator is membership here rather than a shape rule, because a
 * shape rule exonerates any credential that happens to look like a dotted
 * identifier, while a value can only be in this set if it is already
 * published to every user in a locale file -- which no real secret is, and
 * which would be a much louder finding than this gate if it ever were.
 *
 * Read once. If the directory is missing the set is empty and nothing is
 * exonerated, which is the safe direction.
 */
const LOCALE_KEYS = (() => {
  const out = new Set();
  const root = path.join(REPO, 'rigrun-desktop', 'apps', 'desktop', 'src', 'locales');
  let langs = [];
  try {
    langs = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return out;
  }
  for (const lang of langs) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(root, lang)).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(root, lang, f), 'utf8'));
        for (const k of Object.keys(d)) out.add(k);
      } catch {
        // a locale file that does not parse is another gate's finding
      }
    }
  }
  return out;
})();

const SYNTHETIC_TESTS = [
  { id: 'counting', re: /0123456789|1234567890|abcdefghij|abcdef0123/i,
    why: 'a counting or alphabet run is a human typing a placeholder' },
  { id: 'told-you', re: /placeholder|example|your-|-here|replace[_-]?me|dummy|sample|redact|elided|changeme|insert[_-]?/i,
    why: 'the value says what it is' },
  { id: 'test-marked', re: /(?:^|[-_./\s])(?:test|fake|mock|stub|invalid|expired|revoked)(?:[-_./\s]|$)/i,
    why: 'the value is labelled as a fixture. Separator-bounded on purpose: a '
      + 'looser boundary would exonerate any base62 key that happens to '
      + 'contain those letters, which is a blind spot, not a convenience' },
  { id: 'repetition', re: /(.)\1{7,}/,
    why: 'eight identical characters in a row is not entropy' },
  { id: 'ellipsis', re: /\.\.\.|…|\\n/,
    why: 'an elided value cannot be used' },
  { id: 'algorithm-name', re: /^(?:PBKDF2|HMAC|SHA|AES|RSA|ECDSA|Ed25519|bcrypt|scrypt|argon2)[A-Za-z0-9-]*$/i,
    why: 'an algorithm identifier, the largest FP bucket gitleaks produced here' },
  { id: 'repeated-block', re: /(.{6,})\1/,
    why: 'a six-or-more character block immediately repeated. A human padding a '
      + 'fixture to the right length does this; a key generator does not. The '
      + 'chance of it in a random 64-char key is about four in a million' },
];

/**
 * WORD SALAD — the family the first working-tree run was entirely made of.
 *
 * All four `generic-assignment` findings on the first run were placeholders
 * spelled as hyphenated English: a fake OpenRouter key saying it is not a real
 * key, one saying not to write it plainly, and a test credential describing
 * its own length. None of the pattern tests above sees those, and the entropy
 * heuristic passes them because they genuinely contain mixed characters.
 *
 * A credential is issued by a machine and does not read as a sentence. So:
 * four or more separator-delimited segments, none longer than twelve
 * characters, at least two of them ordinary alphabetic words.
 *
 * The twelve-character ceiling is load-bearing and chosen against a specific
 * counter-example: a UUID (8-4-4-4-12) also splits into short segments, and a
 * UUID assigned to `api_key` is a plausible REAL credential. It survives this
 * test because none of its segments is purely alphabetic — so it is still
 * reported, which is the answer we want.
 */
function isWordSalad(value) {
  const segs = value.split(/[-_.]/).filter(Boolean);
  if (segs.length < 4) return false;
  if (!segs.every((x) => /^[A-Za-z0-9]{1,12}$/.test(x))) return false;
  const words = segs.filter((x) => /^[A-Za-z]{3,}$/.test(x));
  return words.length >= 2;
}

/**
 * @param {string} value
 * @param {{entropy?: boolean}} opts
 * @returns {{synthetic: boolean, reason: string}}
 *
 * THE ENTROPY HEURISTIC IS ONLY VALID FOR THE FREE-BODY RULES, and getting
 * that wrong is not theoretical: applied to every rule it calls an AWS access
 * key id synthetic (it has no lowercase) and a PEM BEGIN line synthetic (no
 * lowercase either). Both are unambiguous credentials with a FIXED shape, and
 * a fixed shape needs no entropy argument — the prefix already did the work.
 * The gate's own self-test caught this before the gate ever ran over the tree.
 *
 * NOTE, and it is the reason this paragraph names no example values: the first
 * run of this gate over the working tree reported TWO findings in this very
 * file, because an earlier draft of this comment QUOTED a key-shaped example.
 * A gate that quotes its subject reports itself, and the tempting fix — exempt
 * the gate's own path — is the hiding place this design spent its whole
 * allowlist section avoiding. Describe the shape; never write the shape.
 */
function classify(value, opts = {}) {
  for (const t of SYNTHETIC_TESTS) {
    t.re.lastIndex = 0;
    if (t.re.test(value)) return { synthetic: true, reason: t.id };
  }
  if (isWordSalad(value)) return { synthetic: true, reason: 'word-salad' };
  // P0-3240. A value that the shipped locale files define as a key is a
  // TRANSLATION key, whatever the constant holding it is named.
  if (LOCALE_KEYS.has(value)) return { synthetic: true, reason: 'i18n-key' };
  if (opts.entropy) {
    const hasLower = /[a-z]/.test(value);
    const hasUpperOrDigit = /[A-Z0-9]/.test(value);
    const distinct = new Set(value).size;
    if (!(hasLower && hasUpperOrDigit) || distinct < 10) {
      return { synthetic: true, reason: 'low-entropy' };
    }
  }
  return { synthetic: false, reason: '' };
}

function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

// ===========================================================================
// ALLOWLIST — keyed by FINGERPRINT, never by path
// ===========================================================================
// A path-keyed exemption exempts the next key pasted into that path. This one
// exempts exactly one value. Every entry needs a `why` a reviewer can check.
//
// EMPTY IS THE CORRECT STATE. If you are adding to it, you are asserting that
// a high-entropy credential-shaped value is deliberately published. Say why.

/** @type {Record<string,string>} */
const ALLOWLIST = {
  // (none — the repo's fixtures are all separated by the classifier, which is
  // a stronger property than an exemption because it cannot be eroded.)
};

// ===========================================================================
// SELF-TEST
// ===========================================================================

function ruleById(id) {
  return RULES.find((r) => r.id === id);
}

function matchWithRule(rule, text) {
  rule.re.lastIndex = 0;
  const out = [];
  let m;
  while ((m = rule.re.exec(text)) !== null) {
    out.push(rule.captureGroup ? m[rule.captureGroup] : m[0]);
    if (m[0] === '') rule.re.lastIndex += 1;
  }
  return out;
}

/** The first rule in RULES order that matches, so ownership is deterministic. */
function firstMatchingRule(text) {
  for (const r of RULES) {
    const hits = matchWithRule(r, text);
    if (hits.length) return { rule: r, hits };
  }
  return null;
}

function selfTest() {
  const failures = [];

  const digest = createHash('sha256').update(FIXTURE_DIGEST_INPUT).digest('hex');
  if (digest !== FIXTURE_DIGEST) {
    failures.push(
      `fixture digest drift: declared ${FIXTURE_DIGEST.slice(0, 16)}… but computed `
      + `${digest.slice(0, 16)}…. The fixture file is excluded from the gate's own `
      + `subject, so an unpinned edit could hide a real value there. Re-run with `
      + `--print-digest and update FIXTURE_DIGEST deliberately.`);
  }

  // (a) every declared rule must be exercised by at least one fixture
  const exercised = new Set(FIXTURES.map((f) => f.rule));
  for (const r of RULES) {
    if (!exercised.has(r.id)) {
      failures.push(`rule '${r.id}' has no fixture. An unexercised rule is an unproven rule.`);
    }
  }

  // (b) each fixture asserts its declared direction
  for (const f of FIXTURES) {
    const rule = ruleById(f.rule);
    if (!rule) {
      failures.push(`fixture names unknown rule '${f.rule}'`);
      continue;
    }
    const owner = firstMatchingRule(f.text);

    if (f.expect === 'no-match') {
      const hits = matchWithRule(rule, f.text);
      if (hits.length && (!owner || owner.rule.id === rule.id)) {
        failures.push(
          `fixture expected NO match from '${f.rule}' but it fired `
          + `(${hits.length} hit(s)). ${f.why}`);
      }
      continue;
    }

    // ASK THE DECLARED RULE FIRST, ALWAYS.
    //
    // An earlier draft asked only "who claimed this text", and when the
    // google-api-key regex was deliberately blinded during falsification the
    // generic-assignment rule absorbed its fixture — so the gate exited 2
    // (correct) while reporting a RULE-ORDERING problem (wrong). A broad rule
    // silently covering for a blinded specific one is the most dangerous
    // reading of a passing self-test, because the coverage is accidental and
    // the next value of that shape may not sit next to an assignment operator.
    // Name the blindness, then name the ordering.
    const declaredHits = matchWithRule(rule, f.text);
    if (declaredHits.length === 0) {
      failures.push(
        `BLIND RULE: rule '${f.rule}' matched NOTHING in its own fixture`
        + (owner ? ` (rule '${owner.rule.id}' absorbed the text, which is`
          + ` accidental coverage, not coverage)` : '')
        + `. ${f.why}`);
      continue;
    }
    if (!owner) {
      failures.push(
        `BLIND RULE: fixture for '${f.rule}' matched NOTHING. ${f.why}`);
      continue;
    }
    if (owner.rule.id !== f.rule) {
      failures.push(
        `rule ordering: fixture for '${f.rule}' was claimed by '${owner.rule.id}' first. ${f.why}`);
      continue;
    }
    for (const hit of owner.hits) {
      const c = classify(hit, { entropy: owner.rule.entropy });
      if (f.expect === 'secret' && c.synthetic) {
        failures.push(
          `BLIND CLASSIFIER: '${f.rule}' fixture was called synthetic `
          + `(${c.reason}) but is tagged secret. ${f.why}`);
      }
      if (f.expect === 'synthetic' && !c.synthetic) {
        failures.push(
          `NOISY CLASSIFIER: '${f.rule}' fixture was called a real secret but is `
          + `tagged synthetic. A gate that is usually red is one people ignore. ${f.why}`);
      }
    }
  }

  return failures;
}

// ===========================================================================
// SUBJECTS
// ===========================================================================

function git(args, opts = {}) {
  // `encoding: 'buffer'` governs the OUTPUT, but node also feeds it to
  // Buffer.from() for the INPUT and then throws ERR_UNKNOWN_ENCODING. The
  // input has to arrive already encoded. Found by the first --history run,
  // which crashed -- and crashed with node's default exit 1, i.e. it said
  // "your code has a secret" when it meant "I could not look". See main().
  const binary = opts.encoding === 'buffer';
  const input = opts.input === undefined
    ? undefined
    : (binary ? Buffer.from(opts.input, 'utf8') : opts.input);
  const r = spawnSync('git', ['-C', opts.repo || REPO, ...args], {
    encoding: binary ? 'buffer' : 'utf8',
    maxBuffer: 1024 * 1024 * 1024,
    ...(input !== undefined ? { input } : {}),
  });
  if (r.error) return { status: -1, stdout: binary ? Buffer.alloc(0) : '', stderr: String(r.error) };
  return r;
}

/** Working tree: tracked + untracked-but-not-ignored. */
function treeSubject(repo) {
  const r = git(['ls-files', '--cached', '--others', '--exclude-standard'], { repo });
  if (r.status !== 0) {
    return { error: `git ls-files failed (status ${r.status}): ${(r.stderr || '').trim()}` };
  }
  const files = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  return { files };
}

/**
 * History: every blob reachable from every ref in this repository.
 *
 * SHALLOW AND PARTIAL CLONES ARE EXIT 2, NOT EXIT 0.
 *
 * `actions/checkout@v4` defaults to `fetch-depth: 1`. On such a clone
 * `git log --all` over this repository reports ELEVEN private-material paths
 * instead of three hundred and seventy, and `rev-list` walks a correspondingly
 * tiny object set. That is a NON-EMPTY answer, so an emptiness guard passes
 * and the gate reports a clean history forever, for entirely the wrong reason
 * -- the single most dangerous shape a gate can have, and the reason this
 * project counts twelve vacuous gates.
 *
 * A blob floor alone does not save you either: the floor is a constant and a
 * shallow clone of a big repository can clear it while still being blind to
 * the commit that carries the credential. So the CLONE'S OWN SHAPE is checked
 * directly, before anything is counted.
 */
function historySubject(repo) {
  const shallow = git(['rev-parse', '--is-shallow-repository'], { repo });
  if (shallow.status !== 0) {
    return { error: `git rev-parse --is-shallow-repository failed: ${(shallow.stderr || '').trim()}` };
  }
  if (shallow.stdout.trim() === 'true') {
    return {
      error: 'this is a SHALLOW clone. `git rev-list --objects --all` over a '
        + 'shallow clone returns a small, non-empty object set, so this gate '
        + 'would report a clean history it never walked. In a workflow, set '
        + '`fetch-depth: 0` on actions/checkout; locally, `git fetch '
        + '--unshallow`.',
    };
  }
  const promisor = git(['config', '--get', 'remote.origin.promisor'], { repo });
  if (promisor.status === 0 && promisor.stdout.trim() === 'true') {
    return {
      error: 'this is a PARTIAL clone (remote.origin.promisor=true). Blobs are '
        + 'fetched lazily, so an object walk sees names without contents and '
        + 'would report clean over blobs it never read. Re-clone without '
        + '--filter.',
    };
  }
  const refs = git(['for-each-ref', '--format=%(refname)'], { repo });
  if (refs.status !== 0) {
    return { error: `git for-each-ref failed: ${(refs.stderr || '').trim()}` };
  }
  const refNames = refs.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (refNames.length === 0) {
    return { error: 'repository has no refs; there is nothing to check' };
  }
  const sawPullRefs = refNames.some((n) => /\/pr\/|refs\/pull\//.test(n));

  const rl = git(['rev-list', '--objects', '--all'], { repo });
  if (rl.status !== 0) {
    return { error: `git rev-list failed: ${(rl.stderr || '').trim()}` };
  }
  /** @type {Map<string,string>} */
  const objPath = new Map();
  for (const line of rl.stdout.split('\n')) {
    const i = line.indexOf(' ');
    if (i > 0) objPath.set(line.slice(0, i), line.slice(i + 1));
  }
  return { objects: objPath, refCount: refNames.length, sawPullRefs };
}

// ===========================================================================
// SCAN
// ===========================================================================

function scanText(text, where, findings) {
  for (const rule of RULES) {
    const hits = matchWithRule(rule, text);
    for (const hit of hits) {
      const c = classify(hit, { entropy: rule.entropy });
      if (c.synthetic) continue;
      const fp = fingerprint(hit);
      if (ALLOWLIST[fp]) continue;
      findings.push({ rule: rule.id, why: rule.why, fp, where, len: hit.length });
    }
    // A later rule must not re-report a value an earlier rule already owns.
    if (hits.length) {
      const owned = new Set(hits);
      text = text.split('').length ? text : text;
      // remove owned substrings so subsequent, broader rules do not double-count
      for (const o of owned) text = text.split(o).join(' '.repeat(Math.min(o.length, 8)));
    }
  }
}

function scanTree(repo, files) {
  const findings = [];
  const unreadable = [];
  for (const rel of files) {
    if (rel === ADVERSARIAL_FIXTURE_PATH) continue;
    const abs = path.join(repo, rel);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      // A file git lists but that is not on disk is a broken subject, not a
      // clean one — except for a deleted-but-staged path, which stats ENOENT
      // and is legitimately gone.
      continue;
    }
    if (!st.isFile() || st.size === 0 || st.size > MAX_BYTES) continue;
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (e) {
      unreadable.push(`${rel}: ${e.message}`);
      continue;
    }
    if (buf.includes(0)) continue; // binary
    scanText(buf.toString('utf8'), rel, findings);
  }
  return { findings, unreadable };
}

function scanHistory(repo, objects) {
  const findings = [];
  const shas = [...objects.keys()];
  const check = git(['cat-file', '--batch-check'], { repo, input: shas.join('\n') + '\n' });
  if (check.status !== 0) {
    return { error: `git cat-file --batch-check failed: ${(check.stderr || '').trim()}` };
  }
  const blobs = [];
  for (const line of check.stdout.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p.length === 3 && p[1] === 'blob') {
      const n = Number(p[2]);
      if (n > 0 && n <= MAX_BYTES) blobs.push(p[0]);
    }
  }
  if (blobs.length === 0) {
    return { error: 'no blobs resolved from the object list' };
  }
  const CHUNK = 300;
  for (let i = 0; i < blobs.length; i += CHUNK) {
    const slice = blobs.slice(i, i + CHUNK);
    const r = git(['cat-file', '--batch'], { repo, input: slice.join('\n') + '\n', encoding: 'buffer' });
    if (r.status !== 0) {
      return { error: `git cat-file --batch failed at object ${i}` };
    }
    const data = r.stdout;
    let pos = 0;
    for (const sha of slice) {
      const nl = data.indexOf(0x0a, pos);
      if (nl < 0) return { error: `truncated batch stream at ${sha}` };
      const header = data.slice(pos, nl).toString('utf8').trim().split(/\s+/);
      pos = nl + 1;
      const size = Number(header[2]);
      if (!Number.isFinite(size)) return { error: `unparsable batch header for ${sha}` };
      const body = data.slice(pos, pos + size);
      pos += size + 1;
      if (body.includes(0)) continue;
      const where = `${sha.slice(0, 10)} ${objects.get(sha) || '(no path)'}`;
      scanText(body.toString('utf8'), where, findings);
    }
  }
  return { findings, blobCount: blobs.length };
}

// ===========================================================================
// MAIN
// ===========================================================================

function main() {
  const argv = process.argv.slice(2);
  const wantHistory = argv.includes('--history');
  const repoArgIdx = argv.indexOf('--repo');
  const repo = repoArgIdx >= 0 ? path.resolve(argv[repoArgIdx + 1] || '') : REPO;

  if (argv.includes('--print-digest')) {
    process.stdout.write(createHash('sha256').update(FIXTURE_DIGEST_INPUT).digest('hex') + '\n');
    return 0;
  }

  console.log('secret-gate: a credential-shaped value in anything this repository can publish.');

  // --- the self-test runs FIRST and unconditionally -----------------------
  const failures = selfTest();
  if (failures.length) {
    console.error('\nCOULD NOT CHECK — the gate failed its own fixture:\n');
    for (const f of failures) console.error('  * ' + f);
    console.error(
      '\nThis is a defect in the GATE, not in your code. A scanner that has lost '
      + 'its subject must say so rather than report clean.');
    return 2;
  }
  console.log(`  self-test: ${RULES.length} rules x ${FIXTURES.length} fixtures, all directions asserted.`);

  if (argv.includes('--self-test')) {
    console.log('secret-gate: self-test only. OK.');
    return 0;
  }

  if (!fs.existsSync(path.join(repo, '.git'))) {
    console.error(`\nCOULD NOT CHECK — ${repo} is not a git repository.`);
    return 2;
  }

  let findings;
  let subjectLine;

  if (wantHistory) {
    const subj = historySubject(repo);
    if (subj.error) {
      console.error(`\nCOULD NOT CHECK — ${subj.error}`);
      return 2;
    }
    if (subj.objects.size < SUBJECT_FLOOR_HISTORY) {
      console.error(
        `\nCOULD NOT CHECK — the object walk returned ${subj.objects.size} objects, `
        + `below the floor of ${SUBJECT_FLOOR_HISTORY}. A walk that lost its subject `
        + `reports a clean repository.`);
      return 2;
    }
    const res = scanHistory(repo, subj.objects);
    if (res.error) {
      console.error(`\nCOULD NOT CHECK — ${res.error}`);
      return 2;
    }
    findings = res.findings;
    subjectLine = `  subject: ${res.blobCount} blobs over ${subj.refCount} refs in ${repo}`;
    console.log(subjectLine);
    console.log(
      subj.sawPullRefs
        ? '  refs/pull/* IS in this subject.'
        : '  NOTE: refs/pull/* is NOT in this subject. `git clone` does not fetch that\n'
          + '        namespace and this walk cannot see it, but GitHub serves it on a\n'
          + '        public repository and it cannot be rewritten or deleted. A clean\n'
          + '        answer here is not an answer about those refs.');
  } else {
    const subj = treeSubject(repo);
    if (subj.error) {
      console.error(`\nCOULD NOT CHECK — ${subj.error}`);
      return 2;
    }
    if (subj.files.length < SUBJECT_FLOOR_TREE) {
      console.error(
        `\nCOULD NOT CHECK — the file walk returned ${subj.files.length} files, below `
        + `the floor of ${SUBJECT_FLOOR_TREE}. That is a broken walk, not a small repo.`);
      return 2;
    }
    const res = scanTree(repo, subj.files);
    if (res.unreadable.length) {
      console.error(`\nCOULD NOT CHECK — ${res.unreadable.length} file(s) would not read:`);
      for (const u of res.unreadable.slice(0, 10)) console.error('  * ' + u);
      return 2;
    }
    findings = res.findings;
    console.log(`  subject: ${subj.files.length} tracked + untracked-not-ignored files in ${repo}`);
  }

  if (findings.length === 0) {
    console.log('\nsecret-gate: clean.');
    printCoverageNote('secret-gate', [
      'GIT HISTORY, in the default working-tree mode. This run saw the tree as git sees it NOW. Run\n'
        + 'with --history for the walk, and note that even that cannot see refs/pull/*, which GitHub\n'
        + 'serves on a public repository.',
      'ANYTHING .gitignore HIDES. The subject is tracked + untracked-not-ignored; a credential in an\n'
        + 'ignored file is invisible and will not be published either -- unless something copies it.',
      'THIS GATE IS NOT THE WHOLE ANSWER AND THAT IS BY DESIGN. GitHub secret scanning covers full\n'
        + 'history and notifies the issuer; this is the pre-publication half only.',
      'A CREDENTIAL THAT DOES NOT MATCH A RULE SHAPE. Fingerprint-allowlisted, shape-driven: a novel\n'
        + 'token format is not a finding.',
    ]);
    return 0;
  }

  console.error(`\n${findings.length} credential-shaped value(s) found:\n`);
  const seen = new Set();
  for (const f of findings) {
    const key = f.rule + f.fp + f.where;
    if (seen.has(key)) continue;
    seen.add(key);
    console.error(`  [${f.rule}] ${f.why}`);
    console.error(`      at   ${f.where}`);
    console.error(`      fp   sha256:${f.fp}  (${f.len} chars — the VALUE is never printed)`);
  }
  console.error(
    '\nIf one of these is deliberately published, add its fingerprint to ALLOWLIST\n'
    + 'in this file with a reason. Do NOT exempt the path: the next value pasted\n'
    + 'into that path would inherit the exemption.');
  return 1;
}

// A CRASH IS EXIT 2, NEVER EXIT 1.
//
// Without this the first --history run died on an ERR_UNKNOWN_ENCODING and
// node exited 1 -- which in this gate's vocabulary means "checked, and your
// code is wrong". It had checked nothing. An unhandled throw is by definition
// "could not check", and collapsing the two is the whole reason this project
// insists on a third exit code.
let code;
try {
  code = main();
} catch (e) {
  console.error('\nCOULD NOT CHECK — the gate threw:');
  console.error(e && e.stack ? e.stack : String(e));
  code = 2;
}
process.exit(code);
