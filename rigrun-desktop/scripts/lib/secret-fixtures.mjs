// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-600 — THE ADVERSARIAL FIXTURE FOR `secret-gate.mjs`.
 *
 * ===========================================================================
 * WHY THIS FILE EXISTS AND WHY IT IS DATA, NOT A TEST
 * ===========================================================================
 *
 * Seven instruments in this repository have been caught blind to their own
 * headline case. The most recent matched only a lowercase `set` and therefore
 * missed `"Set RIGRUN_X"` — the exact string the row that commissioned it was
 * about. A gate that reports clean while blind to its subject is worse than no
 * gate, because it converts an unknown into a false assurance.
 *
 * So `secret-gate.mjs` refuses to report clean until it has re-proved, on this
 * run, that every rule it declares still fires on a value of that rule's
 * shape, AND that its synthetic-value classifier still separates the two
 * classes. If either self-test fails the gate exits **2 — could not check**,
 * never 0.
 *
 * ===========================================================================
 * NOTHING HERE IS A REAL CREDENTIAL
 * ===========================================================================
 *
 * Every `secret`-tagged value below is shaped like a real credential of its
 * type and is high-entropy on purpose — that is what makes it a real test —
 * but none of them resolves to an account anywhere. They were composed, not
 * copied. **Do not paste a real value into this file**, not even a revoked
 * one: this file is deliberately EXCLUDED from the gate's own subject (see
 * ADVERSARIAL_FIXTURE_PATH in secret-gate.mjs), so a real value placed here is
 * a value the gate will never report.
 *
 * That exclusion is pinned. `secret-gate.mjs` hashes this module's declared
 * entries and compares against FIXTURE_DIGEST; editing the entries without
 * updating the digest exits 2. The exclusion therefore cannot be quietly
 * widened into a hiding place — which is the failure mode every path-based
 * allowlist in this repo has eventually produced.
 *
 * ===========================================================================
 * THE TWO DIRECTIONS EACH ENTRY TESTS
 * ===========================================================================
 *
 *   expect: 'secret'     the rule MUST fire and the classifier MUST NOT call
 *                        it synthetic. A miss here is a blind gate.
 *
 *   expect: 'synthetic'  the rule fires (the shape is right) and the
 *                        classifier MUST call it synthetic. A miss here is a
 *                        gate that goes red on the repository's own test
 *                        fixtures — and a gate that is usually red is one
 *                        people learn to ignore (P3-215).
 *
 *   expect: 'no-match'   the rule must NOT fire at all. These are the
 *                        near-misses that a sloppier regex would swallow:
 *                        an algorithm name, a content hash, a CSS class.
 *
 * CASE IS A FIRST-CLASS CASE. The `generic-assignment` entries below spell the
 * keyword in five different casings, including `Set RIGRUN_API_KEY=` with a
 * capital S, because that is the precise bug this repo shipped last.
 */

/** @typedef {{ rule: string, expect: 'secret'|'synthetic'|'no-match', text: string, why: string }} Fixture */

/** @type {Fixture[]} */
export const FIXTURES = [
  // ---------------------------------------------------------------- google
  {
    rule: 'google-api-key',
    expect: 'secret',
    text: 'apiKey: "AIzaQ7mVx2LpN4rTk9wYbZ3hGcJ8sD1fUeRtY6z"',
    why: 'P0-45 lives in a google-services.json exactly this shape.',
  },
  {
    rule: 'google-api-key',
    expect: 'synthetic',
    text: 'current_key: "AIza0123456789abcdef0123456789abcdef012"',
    why: 'A counting pattern is a placeholder, not a credential.',
  },
  {
    rule: 'google-api-key',
    expect: 'no-match',
    text: 'const AIzaLoader = 12;',
    why: 'The prefix alone is not a key; 35 more chars are required.',
  },

  // ------------------------------------------------------------ openrouter
  {
    rule: 'openrouter-key',
    expect: 'secret',
    text: 'OPENROUTER_API_KEY: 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',
    why: 'P0-55 / P5-11 are this shape, in a maestro YAML.',
  },
  {
    rule: 'openrouter-key',
    expect: 'synthetic',
    text: 'key := "sk-or-v1-abcdefghij1234567890abcdefghij1234567890abcdefghij1234567890abcd"',
    why: 'go-server/internal/security/fuzz_test.go ships this; it must stay green.',
  },

  // -------------------------------------------------------- openai/anthropic
  {
    rule: 'openai-key',
    expect: 'secret',
    text: 'OPENAI_API_KEY=sk-proj-Xq4Vn8Lt2Rz6Ha1Kc9Wm3Pf7Bd5Gj0Sy8Nu4Ev2Tr6Qi',
    why: 'The modern sk-proj- form; the older sk- form is covered by the rule too.',
  },
  {
    rule: 'openai-key',
    expect: 'no-match',
    text: 'placeholder: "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"',
    why: 'An OpenRouter key must be claimed by the openrouter rule, not double-reported.',
  },
  {
    rule: 'anthropic-key',
    expect: 'secret',
    text: 'ANTHROPIC_API_KEY=sk-ant-api03-Hn7Kv2Qs9Lp4Wd6Zt1Rc8Yb3Mg5Fx0Ju-AA',
    why: 'Anthropic keys carry their own prefix and would otherwise fall to the generic rule.',
  },

  // --------------------------------------------------------------- forges
  {
    rule: 'github-token',
    expect: 'secret',
    text: 'GH_TOKEN: ghp_Kq7Wm2Zn9Rt4Lc6Vb1Xd8Hy3Fj5Gs0Pu4Ab2',
    why: 'A release workflow token; this repo has seven workflows.',
  },
  {
    rule: 'github-token',
    expect: 'synthetic',
    text: 'token = "ghp_123456789012345678901234567890123456"',
    why: 'go-tui/internal/security/fuzz_test.go ships exactly this.',
  },
  {
    rule: 'npm-token',
    expect: 'secret',
    text: '//registry.npmjs.org/:_authToken=npm_Vd8Hy3Fj5Gs0Pu4AKq7Wm2Zn9Rt4Lc6Vb1Xz',
    why: 'An .npmrc committed by accident is the classic publish-day leak.',
  },

  // ------------------------------------------------------------------ aws
  {
    rule: 'aws-access-key-id',
    expect: 'secret',
    text: 'aws_access_key_id = AKIA2QW7ZX4NLKVB6TRD',
    why: 'Fixed-shape and unambiguous; no entropy heuristic needed.',
  },
  {
    rule: 'aws-access-key-id',
    expect: 'synthetic',
    text: 'Set AKIAAAAAAAAAAAAAAAAA as the example value',
    why: 'All-identical body is a doc placeholder. NOTE the capital S in Set — '
      + 'the last instrument in this repo went blind on exactly that.',
  },

  // ------------------------------------------------------------ key blocks
  {
    rule: 'private-key-block',
    expect: 'secret',
    text: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU\n-----END OPENSSH PRIVATE KEY-----',
    why: 'A signing key is the worst single thing this repo could publish.',
  },
  {
    rule: 'private-key-block',
    expect: 'synthetic',
    text: '"-----BEGIN RSA PRIVATE KEY-----\\nMIIEpAIBAAK...\\n-----END RSA PRIVATE KEY-----"',
    why: 'go-server/internal/sandbox/security_test.go asserts SanitizeOutput '
      + 'REDACTS this. The gate must not fail the test for the feature that '
      + 'prevents the leak — the predecessor homework gate failed exactly '
      + 'that way.',
  },

  // ------------------------------------------------------- the remaining rules
  // Every rule the gate DECLARES must be exercised, or the gate exits 2. An
  // unexercised rule is an unproven rule, and this repo has shipped seven of
  // those.
  {
    rule: 'slack-token',
    expect: 'secret',
    text: 'SLACK_BOT_TOKEN=xoxb-4821097365-2Qs9Lp4Wd6Zt1Rc8Yb3Mg5Fx',
    why: 'A workspace token is a lateral-movement credential, not just chat.',
  },
  {
    rule: 'stripe-key',
    expect: 'secret',
    text: 'stripe.setApiKey("sk_live_Hn7Kv2Qs9Lp4Wd6Zt1Rc8Yb3")',
    why: 'RigRun takes no payments today; the rule exists so that stays true.',
  },
  {
    rule: 'huggingface-token',
    expect: 'secret',
    text: 'HF_TOKEN: hf_QsLpWdZtRcYbMgFxJuHnKvVn8Lt2Rz6Ha1',
    why: 'Model downloads are a first-class RigRun workflow; a write-scoped '
      + 'HF token is the credential most likely to appear in a dev script.',
  },
  {
    rule: 'gcp-service-account',
    expect: 'secret',
    text: '{ "type": "service_account", "project_id": "rigrun-1" }',
    why: 'P0-45 is a Firebase CLIENT key, which is public by design. A SERVICE '
      + 'ACCOUNT json in the same tree would not be, and nothing distinguishes '
      + 'the two by filename.',
  },

  // ------------------------------------------------- the case-sensitivity class
  {
    rule: 'generic-assignment',
    expect: 'secret',
    text: 'Set RIGRUN_API_KEY="Zt1Rc8Yb3Mg5Fx0JuHn7Kv2Qs9Lp4Wd6"',
    why: 'THE HEADLINE CASE. Capital S in Set, screaming-snake variable name. '
      + 'A gate matching only lowercase `set` misses this, and one did.',
  },
  {
    rule: 'generic-assignment',
    expect: 'secret',
    text: 'Api_Key: "Wd6Zt1Rc8Yb3Mg5Fx0JuHn7Kv2Qs9Lp4"',
    why: 'Mixed case in the KEY name, not just the verb.',
  },
  {
    rule: 'generic-assignment',
    expect: 'secret',
    text: 'CLIENT_SECRET = \'Mg5Fx0JuHn7Kv2Qs9Lp4Wd6Zt1Rc8Yb3\'',
    why: 'Single quotes and spaces around = must not defeat it.',
  },
  {
    rule: 'generic-assignment',
    expect: 'synthetic',
    text: 'apiKey: "your-secret-api-key-here"',
    why: 'A README example. Red on this forever is how a gate gets ignored.',
  },
  {
    rule: 'generic-assignment',
    expect: 'synthetic',
    text: 'RIGRUN_AUDIT_HMAC_KEY = "0123456789abcdef0123456789abcdef"',
    why: 'The published test HMAC key, deliberately in this repo (P5-3).',
  },
  {
    rule: 'generic-assignment',
    expect: 'no-match',
    text: 'hashAlgorithm: "PBKDF2-SHA-256"',
    why: 'The single largest false-positive bucket gitleaks produced here (15 hits).',
  },
  {
    rule: 'generic-assignment',
    expect: 'no-match',
    text: '// Generated from tokens.json SHA256:5a058d02c9916 -- DO NOT EDIT',
    why: 'A content hash in a generated-file header is not a credential.',
  },
];

/**
 * sha256 over the declared entries, printed by `--print-digest`.
 * Pinning it is what stops the fixture exclusion becoming a hiding place.
 */
export const FIXTURE_DIGEST_INPUT = FIXTURES
  .map((f) => `${f.rule}\0${f.expect}\0${f.text}`)
  .join('\x01');
