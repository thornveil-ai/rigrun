// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-49 — the unearned-accreditation gate.
 *
 * WHY A GATE AND NOT A SEVENTH FIX. This claim class has now been corrected at
 * six sites across two waves: "IL5-compliant" in a mobile login, a desktop
 * login, desktop onboarding and the OpenAPI description; "FIPS 140-2 validated"
 * in a mobile dashboard and a desktop settings tab. Six independent
 * occurrences of one mistake is not six accidents. It is a sentence that is
 * pleasant to write, that nobody reviewing a UI diff reads as a legal
 * assertion, and that nothing in the build objects to.
 *
 * What makes it a defect rather than marketing: IL5 is a DISA provisional
 * authorization issued to a named cloud service offering, FIPS 140-2 validation
 * is a NIST certificate issued to a named cryptographic module, and RigRun
 * holds neither. docs/compliance/COMPLIANCE-NIST-800-53.md says so in as many words --
 * "rigrun is not third-party certified. No FedRAMP, no DoD ATO." A build that
 * ships a screen contradicting its own compliance document has a broken
 * process, and the fix for a broken process is a gate.
 *
 * WHAT IT CHECKS. Rules A and B run over user-facing strings only (string
 * literals, template literals and JSX text -- comments are stripped first, see
 * below). Rule C was added later, under P0-60, and is a different shape: it
 * reads docs/compliance/CLAIMS-EVIDENCE.md rather than source, and it checks that a claim
 * graded LIVE says how a reader could reproduce its evidence. Its reasoning is
 * at the rule itself, further down; the short version is that A and B catch
 * unearned accreditation VOCABULARY, and "Signed Windows installer" got graded
 * LIVE against an unsigned file while naming no authority at all.
 *
 *   A. COMPOSITE CLAIM. An accreditation authority or standard (IL5, FIPS
 *      140-2, NIST 800-53/171, FedRAMP, DISA, STIG, CMMC, ATO, ...) within
 *      CLAIM_WINDOW characters of an absolute claim word (compliant,
 *      validated, certified, accredited, authorized, approved, guaranteed,
 *      ...). "IL5-compliant" and "FIPS 140-2 validated modules" both match.
 *
 *   B. BARE BADGE. A user-facing string whose ENTIRE content is one of those
 *      claim words or a standard's name -- the green "Compliant" pill next to
 *      a Security row, which reads as a certificate to a user and carries no
 *      qualifying sentence of its own.
 *
 * WHY NOT "flag every occurrence of the six words". Because `authorized` alone
 * appears throughout the RBAC and auth error paths ("You are not authorized to
 * perform this action"), `approved` appears in "DoD-approved cipher suites"
 * which is a true statement about a cipher list rather than a claim about
 * RigRun, and a lint that fires on those is a lint somebody switches off inside
 * a week. Proximity to an accreditation NOUN is what separates "we hold this
 * accreditation" from ordinary English. The words alone are not the defect;
 * the words attached to an authority's name are.
 *
 * ESCAPE HATCH, deliberately shaped like the P0-48 pinning lint. A legitimate
 * use -- quoting a standard's name, or an ANTI-overclaim sentence that has to
 * contain the words in order to deny them ("the module itself is not FIPS 140-2
 * validated on this platform") -- carries an `ACCREDITATION-EXEMPT: <reason>`
 * comment within EXEMPT_LOOKBACK lines above it, AND is registered in
 * EXPECTED_EXEMPTIONS below. Two steps on purpose: a comment alone lets one
 * person silence the gate, and the registry means adding an exemption shows up
 * in a diff as an edit to the gate itself.
 *
 * WHY COMMENTS ARE STRIPPED. settings-dialog.tsx carries the comment
 * `Not "IL5-compliant". IL5 is a DISA provisional authorization ...` -- the
 * note explaining why the claim was removed. A scanner that matched raw text
 * would report the correction as the offence. Same reason the pinning lint
 * strips comments before looking for `Dio(`.
 *
 * ===========================================================================
 * WHAT THIS GATE DOES NOT CHECK
 * ===========================================================================
 *
 * P0-199 was not "the gate is broken". It was "the gate's stated scope is
 * narrower than the guarantee people read into it", and the fix for that is
 * half code and half this paragraph. Read it before citing a green run.
 *
 *  1. THREE SUBJECTS, NOT ONE TREE (P0-1772). The four rigrun-desktop scan
 *     roots -- src/, apps/desktop/src/, electron/, packages/ -- PLUS every
 *     non-test .go file under go-server/, PLUS the description field of every
 *     package.json and pubspec.yaml in the repository. Still NOT scanned:
 *     rigrun_mobile, docs/, README.md, go-server/docs/, the installer strings
 *     in electron-builder.yml, and .github/. A claim in any of THOSE is
 *     invisible here.
 *
 *     WHY ONE GATE AND NOT A SECOND ONE FOR GO. This repository has already
 *     drawn that line, and drawn it by DETECTION MECHANISM rather than by
 *     tree: public-claims-gate.mjs exists as a separate gate because
 *     capability overstatement needs a declared human mapping that no regex
 *     can infer, and it says so in its own header. Accreditation vocabulary is
 *     the opposite case -- it is a term of art, identical in Go, in TSX and in
 *     a YAML description, so it takes one AUTHORITIES list and one exemption
 *     registry. Two lists would drift, and this repo files that defect more
 *     than any other (P0-1012's fourteen duplicated contract types; P0-199's
 *     two gates that cancelled each other out). What differs between trees is
 *     the EXTRACTOR, not the vocabulary, so only the extractor is duplicated.
 *
 *     WHAT THE GO EXTRACTOR DOES DIFFERENTLY, AND WHY IT IS WEAKER ON PURPOSE.
 *     Rule A's strongest form -- "an authority is NAMED at all" -- is right for
 *     a rendered UI sentence, where naming DISA or IL5 is a decision about what
 *     a screen asserts. It is wrong for a Go string literal, which is as likely
 *     to be a validation error stating what the STANDARD requires, a map key, a
 *     remediation instruction or a failure label. Measured over the whole Go
 *     tree before this rule was written: 136 non-test string literals name an
 *     authority, of which 53 also carry a claim word, of which about 16 are
 *     verdicts about RigRun. Firing on all 136 is the "200 false positives"
 *     outcome the AUTHORITY_RE note below records, and a gate that cries wolf
 *     is a gate somebody deletes. So Go gets rule B (a bare badge) and RULE E
 *     (an authority ADJACENT to a claim word, in a string that does not also
 *     state a requirement, a denial, or the word "self-assessed").
 *
 *  2. ONLY THE EXTENSIONS IN SOURCE_EXT. As of P0-199 that includes locale
 *     JSON, which it did not before -- see the note there. It still does not
 *     include .css (content: strings), .md, .yml, .html, or .arb (the Flutter
 *     locale format). If a user-facing string moves into one of those, it
 *     leaves this gate's view silently and this gate still prints a tick.
 *
 *  3. ONLY THE VOCABULARY IN AUTHORITIES. ICD 503, CNSSI 1253, ISO 27001,
 *     PCI DSS and NIAP are all absent, so "ICD 503 accredited" passes. The
 *     list is what somebody wrote down, not the set of accreditations that
 *     exist.
 *
 *  4. LOCALE EXEMPTIONS ARE KEYED, NOT VALUED. LOCALE_EXEMPT_KEYS exempts an
 *     i18n KEY in every language. A translator who rewrites the sentence under
 *     an exempted key into a genuine claim is not caught. The registry entry
 *     records what the ENGLISH string said when it was read.
 *
 *  5. RULE C DOES NOT RUN ANYTHING. It checks that a LIVE row states a
 *     reproduce command; it never executes it and never judges whether the
 *     command demonstrates the control. Said again at the rule itself.
 *
 *  6. IT IS NOT A LEGAL REVIEW. It matches vocabulary. A screen that implies
 *     an accreditation without naming one -- a DoD seal, a "government-grade"
 *     adjective, a green shield icon -- is exactly the defect and is not
 *     something a string scanner can see.
 *
 * EXIT CODES. 0 the tree is clean; 1 the tree contains an unearned claim or an
 * unregistered/stale exemption; 2 the gate could not read one of its inputs
 * (no locale bundle opened, or docs/compliance/CLAIMS-EVIDENCE.md missing) and therefore
 * checked nothing. 2 outranks 1.
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTextBounded, oversizeError } from './lib/file-census.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/**
 * Accreditation authorities and standards. Naming one of these is what turns a
 * claim word into an assertion about a certificate somebody would have had to
 * issue.
 */
export const AUTHORITIES = [
  'IL2', 'IL4', 'IL5', 'IL6', 'IL-4', 'IL-5', 'IL-6',
  'FIPS 140-2', 'FIPS 140-3', 'FIPS 140',
  'NIST 800-53', 'NIST 800-171', 'NIST SP 800-53', 'NIST SP 800-171',
  'FedRAMP', 'DISA', 'STIG', 'SRG', 'CMMC',
  'Common Criteria', 'SOC 2', 'SOC2', 'HIPAA', 'ITAR',
  'ATO', 'DoD ATO', 'P-ATO',
];

/**
 * Absolute claim words. Each asserts a status that an external body grants;
 * none of them is a property a build acquires by being written well.
 */
export const CLAIM_WORDS = [
  'compliant', 'compliance',
  'validated', 'validation',
  'certified', 'certification',
  'accredited', 'accreditation',
  'authorized', 'authorised', 'authorization',
  'approved',
  'guaranteed',
  'conformant', 'conforms',
];

/**
 * Strings that are an unearned claim all by themselves, with no authority
 * needed nearby -- a badge reading "Compliant" is read as a certificate.
 * Compared against the WHOLE trimmed string, so "not third-party certified"
 * does not match and the pill does.
 */
export const BARE_CLAIMS = [
  'compliant', 'certified', 'validated', 'accredited', 'authorized', 'authorised',
  'fips validated', 'fips 140-2 validated', 'il5 compliant', 'il5-compliant',
  'fully compliant', 'certified secure',
];

/** How far apart an authority and a claim word may be and still be one claim. */
export const CLAIM_WINDOW = 60;

/**
 * How many lines above a finding an ACCREDITATION-EXEMPT marker may sit.
 *
 * Generous, and for a specific reason: a comment CANNOT be placed inside a
 * template literal, because it would be rendered to the user as part of the
 * string. demo-data.ts holds a 60-line HTML artifact and a 12-line assistant
 * reply, so the only place a marker can go is above the enclosing declaration.
 * A tighter window would make legitimate exemptions impossible to express in
 * exactly the files most likely to need them, and the pressure would go into
 * deleting the gate rather than into writing the reason.
 */
export const EXEMPT_LOOKBACK = 60;

// ---------------------------------------------------------------------------
// The registered exemptions
// ---------------------------------------------------------------------------

/**
 * Files allowed to contain a string that matches, each with the reason AND the
 * number of matching strings that were signed off.
 *
 * Keyed by repo-relative path rather than path:line so it does not need
 * re-editing when a file above grows a line. Deliberately short: a long list
 * here would mean the gate had been talked out of its job.
 *
 * WHY THE COUNT. Without it this gate had a hole big enough to drive the
 * original defect back through. The first version exempted by FILE, and the
 * marker window has to be generous enough to clear a 60-line template literal
 * (see EXEMPT_LOOKBACK). Put those together and re-adding "RigRun is FIPS 140-2
 * validated and fully NIST 800-171 compliant" to settings-privacy-tab.tsx --
 * two lines below the marker that exempts the sentence DENYING exactly that --
 * passed silently. Verified by doing it. An exemption is permission for the
 * strings that were read and approved, not a permanent amnesty for the file
 * they live in, so the count is what makes adding one visible.
 */
export const EXPECTED_EXEMPTIONS = {
  'apps/desktop/src/features/sidebar/settings-privacy-tab.tsx': {
    expect: 1,
    reason:
      'The "How we protect your data" panel states the FIPS position by DENYING it '
      + '-- "the module itself is not FIPS 140-2 validated on this platform". An '
      + 'anti-overclaim sentence has to contain the words to be accurate about them.',
  },

  'apps/desktop/src/lib/demo-data.ts': {
    expect: 1,
    reason:
      'A fictional marketing page for a fictional company, used to demo HTML '
      + 'artifact rendering, whose SOC 2 line is that fictional company copy.',
  },

  // FINISH.md P3-114. This entry exempted the constant PBKDF2 salt
  // "rigrun-il5-secure-storage-v1", on the stated grounds that it "cannot be
  // renamed without invalidating every key already derived on a live install".
  // That reason was itself false: initSecureStorage() had zero callers, so no
  // key had ever been derived anywhere. The salt is generated per install now
  // and the constant is gone, so the exemption goes with it rather than
  // standing as a registry line pointing at nothing.

  'packages/shared/src/sanitize.ts': {
    expect: 1,
    reason:
      'A DETECTION vocabulary: the classification markers the template scanner '
      + 'looks FOR in user input. Listing ITAR there is the opposite of claiming it.',
  },

  // -------------------------------------------------------------------------
  // THE GO TREE (P0-1772). Keys are REPO-relative; see scanTargets().
  // Four entries, and the shortness is the point: 53 Go string literals paired
  // an authority with a claim word before this wave, and the remedy for 49 of
  // them was to make the sentence true, not to register it.
  // -------------------------------------------------------------------------

  'go-server/internal/cli/crypto_cmd.go': {
    expect: 1,
    reason:
      'The LABEL OF A FAILURE record -- "FIPS 140 cryptographic compliance" is '
      + 'passed to RecordFailure() inside `if !result.Compliant`, so it is only '
      + 'ever emitted when the check did not pass. It names the standard the '
      + 'check ran against and asserts the opposite of holding it.',
  },

  'go-server/internal/security/vulnscan.go': {
    expect: 1,
    reason:
      'Remediation advice naming the standard\'s own approved-algorithm list -- '
      + '"Use FIPS 140-2 approved algorithms (AES-256, SHA-256)". This is the '
      + '"DoD-approved cipher suites" shape the CLAIM_WORDS note above already '
      + 'names as legitimate: a true statement about an external list.',
  },

  'go-server/internal/security/crypto.go': {
    expect: 1,
    reason:
      'A map KEY, not a user-facing string. jsonStringValues() can tell a key '
      + 'from a value because JSON syntax marks them; Go syntax does not, so a '
      + 'Go map key reads to the extractor exactly like a rendered string. The '
      + 'distinction is registered here rather than inferred.',
  },

  'go-server/internal/cli/styles.go': {
    expect: 1,
    reason:
      'Internal status TOKENS in a switch that maps a status word to a colour. '
      + 'Nothing here is printed; these are the values compared against.',
  },
};

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

/** Directories whose strings reach a user. Relative to ROOT (rigrun-desktop). */
const SCAN_ROOTS = ['src', 'apps/desktop/src', 'electron', 'packages'];

// ---------------------------------------------------------------------------
// THE SECOND AND THIRD SUBJECTS (FINISH.md P0-1772)
// ---------------------------------------------------------------------------

/** The repository root. ROOT is rigrun-desktop; the Go tree is its sibling. */
const REPO = path.resolve(ROOT, '..');

/** Trees scanned with the Go extractor, relative to REPO. */
const GO_ROOTS = ['go-server'];

/**
 * Package manifests whose `description` is PUBLISHED METADATA.
 *
 * packages/rigrun_api_client/pubspec.yaml:3 read "RigRun API client for
 * Flutter - DoD IL5-compliant AI chat assistant". A pubspec description is not
 * a comment: it is what a package registry, an IDE and every dependent's lock
 * file display. One line, and larger than its size suggests, which is why the
 * manifest rule exists separately from the Go one and applies rules A and B in
 * full -- a manifest description is a one-sentence self-description of the
 * product, which is exactly the shape rule A was built for.
 */
const MANIFEST_BASENAMES = new Set(['package.json', 'pubspec.yaml']);

/** Directories the manifest walk refuses to descend into. */
const HEAVY_DIRS = new Set([
  'node_modules', 'dist', 'dist-electron', 'build', 'release', 'out',
  'coverage', '.next', '.dart_tool', 'vendor', 'testdata', 'resources',
  '_private_docs', 'audit', 'qa-reports',
]);

/**
 * RULE E's silencer: the string states a REQUIREMENT or a DENIAL rather than a
 * status.
 *
 * Derived from the measured corpus, not guessed. "must be at least 900 seconds
 * per IL5 AC-12 compliance" is a validation error quoting what the standard
 * asks for; "WARNING: Disabling egress filtering may not be compliant with
 * IL5" is a denial; "Use FIPS 140-2 approved algorithms" is remediation advice
 * about an external list, which the note on CLAIM_WORDS above already names as
 * legitimate. None of the three asserts that RigRun HOLDS anything, and all
 * three have to contain the vocabulary in order to be accurate.
 *
 * `cannot` earned its place the same way, and it is worth recording HOW: the
 * first run of rule E fired on "session timeout cannot exceed 1800 seconds per
 * IL5 AC-12 compliance" while staying silent on the line twenty lines above it,
 * "session timeout must be at least 900 seconds per IL5 AC-12 compliance". One
 * matched pair, one requirement, two verdicts -- which is a gap in the
 * discriminator and not a defect in the product, and wave 59's rule is to fix
 * the discriminator rather than reword a correct diagnostic.
 *
 * `self-assessed` is separate and is the owner's own label, settled 2026-08-25
 * (WAVES.md:276): "Label the posture self-assessed wherever it appears. No
 * accreditation verb." A string carrying it has already made the disclosure
 * this gate exists to force, so the gate has nothing left to say about it.
 *
 * THE LIMIT, STATED: `enable`/`disable` are in this list because every measured
 * occurrence was remediation ("Enable audit logging for IL5 compliance"), and
 * they would also silence a future "IL5 compliance enabled". That trade was
 * made knowingly; it is in the coverage note so it is visible on every pass.
 */
const REQUIREMENT_OR_DENIAL_RE =
  /\b(?:non-compliant|cannot|not|must|should|requires?|required|requirement|violat\w*|restore|warning|enabled?|disabl\w*)\b/i;

/** The owner's label. A string that carries it has already disclosed. */
const SELF_ASSESSED_RE = /self-assessed/i;

/**
 * Blanks Go comment bodies, preserving offsets.
 *
 * A separate function from blankComments() rather than a reuse, for one
 * measured reason: blankComments() treats a backslash inside a backtick run as
 * an escape, which is right for a JS template literal and WRONG for a Go raw
 * string, where a backslash is an ordinary character. A Windows path in a raw
 * string would eat the closing backtick and carry the scanner off the end of
 * the file -- the same failure the REGEX_PRECEDERS note above records, from
 * the other direction. Go also has no regex literals, so none of that
 * machinery is wanted here.
 */
export function goBlankComments(source) {
  const out = source.split('');
  let i = 0;
  let quote = null;
  let inLine = false;
  let inBlock = false;
  const blank = (at) => { if (out[at] !== '\n') out[at] = ' '; };

  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1] ?? '';
    if (inLine) {
      if (c === '\n') inLine = false; else blank(i);
      i += 1;
      continue;
    }
    if (inBlock) {
      if (c === '*' && next === '/') { blank(i); blank(i + 1); inBlock = false; i += 2; continue; }
      blank(i);
      i += 1;
      continue;
    }
    if (quote) {
      // Only an interpreted string literal has escapes. A raw string does not.
      if (quote !== '`' && c === '\\') { i += 2; continue; }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') { blank(i); blank(i + 1); inLine = true; i += 2; continue; }
    if (c === '/' && next === '*') { blank(i); blank(i + 1); inBlock = true; i += 2; continue; }
    if (c === '"' || c === '`') { quote = c; i += 1; continue; }
    i += 1;
  }
  return out.join('');
}

/**
 * Go string literals, SPLIT ON NEWLINES.
 *
 * The split is the load-bearing part. cli.go's usage text is one 120-line raw
 * string containing both "NIST 800-53 compliance features" and, sixty lines
 * further down, "WARNING: non-compliant with IL5". Judged as one run, the
 * denial at the bottom silences the claim at the top -- which is exactly the
 * defect WAVES.md records from wave 59: "Do not exempt the SENTENCE; remove
 * the PHRASE and re-judge the residue." Each line is judged on its own, and
 * the reported offset is that line's, so a finding points at the real line.
 */
export function goStringRuns(source) {
  const code = goBlankComments(source);
  const runs = [];
  const literal = /"((?:\\.|[^"\\\n])*)"|`([^`]*)`/gs;
  for (let m = literal.exec(code); m !== null; m = literal.exec(code)) {
    const body = m[1] !== undefined ? m[1] : m[2];
    if (!body || !body.trim()) continue;
    const start = m.index + 1;
    let at = 0;
    for (const line of body.split('\n')) {
      if (line.trim()) runs.push({ text: line, index: start + at });
      at += line.length + 1;
    }
  }
  return runs;
}

/**
 * The `description` value of a package manifest, and nothing else.
 *
 * Deliberately one field. A package.json holds scripts, dependency names and
 * file globs; reading all of it would put npm package names into a gate about
 * accreditation vocabulary. The description is the field a registry renders.
 */
export function manifestRuns(rel, source) {
  const runs = [];
  if (rel.endsWith('.json')) {
    const re = /"description"\s*:\s*"((?:\\.|[^"\\])*)"/g;
    for (let m = re.exec(source); m !== null; m = re.exec(source)) {
      if (m[1].trim()) runs.push({ text: m[1], index: m.index + m[0].indexOf(m[1]) });
    }
    return runs;
  }
  const lines = source.split('\n');
  let at = 0;
  for (const line of lines) {
    const m = /^description:\s*(.+?)\s*$/.exec(line);
    if (m && m[1].trim()) runs.push({ text: m[1], index: at + line.indexOf(m[1]) });
    at += line.length + 1;
  }
  return runs;
}

/**
 * Extensions the walker will open.
 *
 * P0-199. `.json` is on this list, and the reason is the whole finding.
 *
 * Until this wave the set was source only -- .ts/.tsx/.js/.jsx/.mjs -- while
 * the i18n gate's entire purpose is moving user-facing strings OUT of those
 * files and INTO apps/desktop/src/locales/<lang>/<ns>.json. So a compliance
 * claim left this gate's view permanently the moment it was translated, and
 * the more successful the i18n work got, the less this gate could see. Both
 * gates reported green while the guarantee transferred out of scope.
 *
 * It was latent rather than live: at the time it was found, a sweep of all
 * twelve locale files turned up two real strings -- "How does NIST 800-171
 * compliance work?" (an example PROMPT a user might send) and "Handle per
 * NIST 800-171." (a handling instruction about the USER's data) -- and no
 * claim about RigRun at all. Both are registered in LOCALE_EXEMPT_KEYS below
 * rather than being invisible.
 *
 * `.cjs`, `.mts` and `.cts` are here for the same reason one rung down: they
 * are ordinary TypeScript/JavaScript that the walker declined to open because
 * nobody listed them. Today every .cjs under a scan root is an Electron test
 * harness that isExcluded() drops anyway, so adding them changes no count --
 * which is exactly when a scope hole is cheap to close.
 */
const SOURCE_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts',
  '.json',
]);

/**
 * Extensions read as DATA rather than as code: no comments to blank, no JSX,
 * and -- the part that matters -- object KEYS are not user-facing strings.
 *
 * Without that distinction rule B would fire on a key literally named
 * "compliant" while the sentence under it went unread, which is the wrong way
 * round.
 */
const DATA_EXT = new Set(['.json']);

/** Locale bundles: the files the i18n gate moves user-facing prose into. */
function isLocaleFile(rel) {
  return /(^|\/)locales\//.test(rel);
}

/**
 * Locale strings that legitimately name an accreditation authority, keyed by
 * the i18n key rather than by file.
 *
 * WHY A SECOND REGISTRY INSTEAD OF THE MARKER MECHANISM. JSON has no comments.
 * The `ACCREDITATION-EXEMPT:` marker cannot exist in a locale bundle, so the
 * two-step "marker AND registry" rule has no first step available here. The
 * registry is the step worth keeping -- it is the one that makes an exemption
 * show up in a diff as an edit to the gate itself -- so for locale JSON it is
 * the only step, and it is keyed by the i18n key so one entry covers the same
 * sentence in every language it is translated into.
 *
 * Registered keys are checked for staleness exactly like EXPECTED_EXEMPTIONS:
 * a key here that matches nothing fails the gate, so this list cannot quietly
 * outlive the strings it describes.
 */
/** @type {Record<string, { reason: string }>} */
export const LOCALE_EXEMPT_KEYS = {};

/**
 * Test and fixture files are not shipped UI.
 *
 * This is also what keeps the hallucination-check fixtures out of the report:
 * confidence-check.test.tsx asserts on "Who invented the telephone?" and
 * "Thomas Edison invented it in 1876", which a previous sweep correctly left
 * alone. A gate over user-facing strings has no business reading them.
 */
function isExcluded(rel) {
  return (
    rel.includes('/__tests__/')
    || rel.includes('/__mocks__/')
    || /\.(test|spec)\.[jt]sx?$/.test(rel)
    || /_test\.go$/.test(rel)
    || rel.includes('/testdata/')
    || rel.includes('/generated/')
    || rel.includes('node_modules/')
  );
}

/**
 * Replaces comment bodies with spaces, preserving offsets and line structure,
 * while respecting quotes so a `//` inside a URL literal is not a comment.
 *
 * Offsets are preserved rather than the text rewritten so that a match index
 * still maps to the right line and to the right raw text in the report.
 */
/**
 * Characters that, as the previous significant token, mean a following `/`
 * opens a REGULAR EXPRESSION rather than being division.
 *
 * This is not pedantry. `packages/shared/src/sanitize.ts` contains
 * `.replace(/"/g, '&quot;')` -- a regex literal holding a double quote. Without
 * this, the scanner opened a string at that quote and stayed "inside a string"
 * for the remaining 100 lines of the file, so every comment below it survived
 * comment-blanking and every reported line number was wrong. A gate whose
 * output points at the wrong line is a gate nobody trusts twice.
 */
const REGEX_PRECEDERS = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*',
  '%', '~', '^', '<', '>', '\n',
]);

export function blankComments(source) {
  const out = source.split('');
  let i = 0;
  let quote = null;
  let inLine = false;
  let inBlock = false;
  let prevSignificant = '\n';

  const blank = (at) => {
    if (out[at] !== '\n') out[at] = ' ';
  };

  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1] ?? '';

    if (inLine) {
      if (c === '\n') inLine = false;
      else blank(i);
      i += 1;
      continue;
    }
    if (inBlock) {
      if (c === '*' && next === '/') {
        blank(i);
        blank(i + 1);
        inBlock = false;
        i += 2;
        continue;
      }
      blank(i);
      i += 1;
      continue;
    }
    if (quote) {
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    // A regex literal: skip it whole, so quotes and slashes inside it cannot
    // be mistaken for a string or a comment.
    if (c === '/' && next !== '/' && next !== '*' && REGEX_PRECEDERS.has(prevSignificant)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < source.length) {
        const rc = source[j];
        if (rc === '\\') { j += 2; continue; }
        if (rc === '\n') break; // unterminated: it was division after all
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) { closed = true; break; }
        j += 1;
      }
      if (closed) {
        prevSignificant = '/';
        i = j + 1;
        continue;
      }
    }
    if (c === '/' && next === '/') {
      blank(i);
      blank(i + 1);
      inLine = true;
      i += 2;
      continue;
    }
    if (c === '/' && next === '*') {
      blank(i);
      blank(i + 1);
      inBlock = true;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      prevSignificant = c;
      i += 1;
      continue;
    }
    if (!/\s/.test(c) || c === '\n') prevSignificant = c;
    i += 1;
  }
  return out.join('');
}

/**
 * Pulls out the runs of text a user can actually read: the insides of string
 * and template literals, and JSX text between tags.
 *
 * Returns `{ text, index }` pairs against the ORIGINAL offsets so findings can
 * be reported at their real line.
 */
export function userFacingStrings(source) {
  const code = blankComments(source);
  const runs = [];

  const literal = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/gs;
  for (let m = literal.exec(code); m !== null; m = literal.exec(code)) {
    if (m[2].trim()) runs.push({ text: m[2], index: m.index + 1 });
  }

  // JSX text: `>` ... `<` with no braces or angle brackets between. Crude on
  // purpose -- it only has to find prose, and prose does not contain `{`.
  const jsxText = />([^<>{}]+)</g;
  for (let m = jsxText.exec(code); m !== null; m = jsxText.exec(code)) {
    if (m[1].trim()) runs.push({ text: m[1], index: m.index + 1 });
  }

  return runs;
}

/**
 * Pulls the string VALUES out of a JSON document, with the key path each one
 * sits under and its offset in the original text.
 *
 * Keys are deliberately skipped. A locale bundle's keys are identifiers the
 * user never sees -- `compliance.cui`, `empty.suggestion.learn.2` -- and rule
 * B compares a WHOLE string against the bare-claim list, so a key named
 * "compliant" would be reported while the sentence it labels went unread.
 *
 * Written by hand rather than with JSON.parse because a finding has to point
 * at a LINE. JSON.parse returns values with no offsets, and a gate whose
 * report points at the wrong line is a gate nobody trusts twice -- the same
 * reason blankComments() preserves offsets instead of rewriting text.
 *
 * Arrays contribute their enclosing key path with no index. Every locale
 * bundle in the tree is a flat object, so this has no effect today; it is
 * stated because a path that silently drops a level would make an exemption
 * key ambiguous later.
 */
export function jsonStringValues(source) {
  const out = [];
  const opened = []; // the key that opened each container, or null
  let pendingKey = null;
  let i = 0;

  const pathTo = (leaf) => {
    const parts = opened.filter((k) => k !== null);
    if (leaf) parts.push(leaf);
    return parts.join('.');
  };

  while (i < source.length) {
    const c = source[i];
    if (c === '{' || c === '[') {
      opened.push(pendingKey);
      pendingKey = null;
      i += 1;
      continue;
    }
    if (c === '}' || c === ']') {
      opened.pop();
      pendingKey = null;
      i += 1;
      continue;
    }
    if (c !== '"') {
      i += 1;
      continue;
    }

    let j = i + 1;
    while (j < source.length) {
      if (source[j] === String.fromCharCode(92)) { j += 2; continue; }
      if (source[j] === '"') break;
      j += 1;
    }
    const text = source.slice(i + 1, j);

    let k = j + 1;
    while (k < source.length && /\s/.test(source[k])) k += 1;

    if (source[k] === ':') pendingKey = text;
    else if (text.trim()) out.push({ text, index: i + 1, key: pathTo(pendingKey) });

    i = j + 1;
  }

  return out;
}

// Word-boundary anchored, and that is not a detail.
//
// Without \b the first run of this gate reported 200+ findings, essentially all
// of them the letters of an acronym inside an ordinary word: DISA inside
// "disabled", ATO inside "generator", SRG inside a Tailwind class. A gate that
// cries wolf 200 times is a gate somebody deletes, so the boundaries are what
// make the remaining findings worth reading.
const AUTHORITY_RE = new RegExp(
  `\\b(${AUTHORITIES.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[ -]?')).join('|')})\\b`,
  'gi',
);
const CLAIM_RE = new RegExp(`\\b(${CLAIM_WORDS.join('|')})\\b`, 'gi');

function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

/**
 * Finds the accreditation claims in one file's source.
 *
 * Exported so the gate's own tests can drive it with fixtures rather than
 * with the repository, which is the only way to demonstrate that it still
 * catches the defect after the defect has been fixed everywhere.
 */
export function findClaims(rel, source) {
  const normalised = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalised.split('\n');
  const findings = [];

  // Data files are read as data: VALUES only, keys skipped, no comment
  // blanking (JSON has none) and no JSX. See jsonStringValues.
  //
  // P0-1772. Three subjects now, and the order matters: package.json is a
  // manifest AND a .json, and the manifest reading is the narrower one.
  const isGo = path.extname(rel) === '.go';
  const isManifest = MANIFEST_BASENAMES.has(path.basename(rel));
  const isData = !isManifest && DATA_EXT.has(path.extname(rel));
  let runs;
  if (isGo) runs = goStringRuns(normalised);
  else if (isManifest) runs = manifestRuns(rel, normalised);
  else if (isData) runs = jsonStringValues(normalised);
  else runs = userFacingStrings(normalised);

  for (const run of runs) {
    const { text } = run;
    const key = run.key ?? null;

    // Rule B: the whole string is a claim word.
    const whole = text.trim().toLowerCase().replace(/[.!]$/, '');
    if (BARE_CLAIMS.includes(whole)) {
      findings.push({ rel, key, index: run.index, text: text.trim(), rule: 'bare-claim' });
      continue;
    }

    // Rule A: an accreditation authority is named at all.
    //
    // Stricter than "authority NEAR a claim word", and deliberately so. The
    // P0-49 string was "In IL5 deployments, telemetry is disabled by
    // default..." -- which contains no claim word, and which a
    // proximity-only rule sails straight past while still asserting that
    // RigRun HAS IL5 deployments. After six corrections the honest rule is
    // that naming DISA, NIST or FIPS in a shipped screen is a decision, not
    // a turn of phrase; the claim word only changes how the finding reads.
    AUTHORITY_RE.lastIndex = 0;
    const authorities = [];
    for (let m = AUTHORITY_RE.exec(text); m !== null; m = AUTHORITY_RE.exec(text)) {
      authorities.push({ at: m.index, len: m[0].length, word: m[0] });
    }
    if (authorities.length === 0) continue;

    // Report the strongest form found: an authority sitting next to a claim
    // word is the six-times-repeated defect and is named as such.
    let rule = `names ${authorities[0].word}`;
    let index = run.index + authorities[0].at;
    let composite = false;

    CLAIM_RE.lastIndex = 0;
    for (let m = CLAIM_RE.exec(text); m !== null; m = CLAIM_RE.exec(text)) {
      const claimAt = m.index;
      const near = authorities.find((a) => {
        const gap = claimAt >= a.at ? claimAt - (a.at + a.len) : a.at - (claimAt + m[0].length);
        return gap <= CLAIM_WINDOW;
      });
      if (near) {
        rule = `${near.word} + ${m[0]}`;
        index = run.index + claimAt;
        composite = true;
        break;
      }
    }

    // RULE E (P0-1772) -- the Go tree only. See the header: a Go string
    // literal is as likely to state what the STANDARD requires as to claim a
    // status, so naming an authority is not by itself a finding there. An
    // adjacent claim word is, unless the string also states a requirement, a
    // denial, or the owner's "self-assessed" label.
    if (isGo) {
      if (!composite) continue;
      if (SELF_ASSESSED_RE.test(text) || REQUIREMENT_OR_DENIAL_RE.test(text)) continue;
    }

    findings.push({ rel, key, index, text: text.trim().slice(0, 200), rule });
  }

  // A file-level marker, for content files where every string is demo or
  // fixture material and a per-site marker would mean twenty of them.
  // Deliberately a DIFFERENT keyword from the per-site one, so exempting a
  // whole file cannot be done by accident, and still has to be registered.
  const fileMarker = /ACCREDITATION-EXEMPT-FILE:\s*(.*)$/.exec(
    rawLines.slice(0, 40).join('\n'),
  );

  // Attach line numbers and exemption markers.
  return findings.map((f) => {
    const line = lineOf(normalised, f.index);

    // Report the RAW line, not the extracted string run. String extraction is
    // approximate -- a run can legitimately span a 2000-character template --
    // and an approximate quotation is what makes a report unreadable. The line
    // is exact because the match offset is an offset into the real source.
    const evidence = (rawLines[line - 1] ?? f.text).trim().slice(0, 200);

    // A locale bundle cannot carry a marker -- JSON has no comments -- so its
    // exemptions come from LOCALE_EXEMPT_KEYS, keyed by the i18n key. A
    // NON-locale JSON file has no exemption mechanism at all, deliberately:
    // there is nothing user-facing in a tsconfig, so a finding in one is a
    // finding, not a candidate for a registry entry.
    let exemptReason = null;
    if (isData) {
      const entry = isLocaleFile(rel) && f.key ? LOCALE_EXEMPT_KEYS[f.key] : null;
      return { ...f, line, text: evidence, exemptReason: entry ? entry.reason : null };
    }

    exemptReason = fileMarker ? trimMarker(fileMarker[1]) : null;
    for (let j = line - 1; !exemptReason && j >= 0 && j >= line - 1 - EXEMPT_LOOKBACK; j -= 1) {
      const marker = /ACCREDITATION-EXEMPT:\s*(.*)$/.exec(rawLines[j] ?? '');
      if (marker) {
        exemptReason = trimMarker(marker[1]);
        break;
      }
    }
    return { ...f, line, text: evidence, exemptReason };
  })
    // One string can be seen twice -- a JSX template literal is both a literal
    // and JSX text -- and a finding reported twice makes the signed-off count
    // meaningless. Identity is the line plus the rule that fired.
    .filter((f, i, all) => all.findIndex(
      (g) => g.line === f.line && g.rule === f.rule,
    ) === i);
}

/** Strips the comment terminator a marker inherits from its enclosing syntax. */
function trimMarker(raw) {
  return raw.replace(/\s*(\*\/\}?|-->)\s*$/, '').trim();
}

function walk(dir, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      walk(full, acc);
      continue;
    }
    if (!SOURCE_EXT.has(path.extname(e.name))) continue;
    const rel = path.relative(ROOT, full).split(path.sep).join('/');
    if (isExcluded(rel)) continue;
    acc.push(rel);
  }
  return acc;
}

/** Every desktop file the walker will open, ROOT-relative and forward-slashed. */
export function scannedFiles() {
  const files = [];
  for (const root of SCAN_ROOTS) walk(path.join(ROOT, root), files);
  return files;
}

/** Walks for a fixed extension set, returning paths relative to `base`. */
function walkFor(dir, base, accept, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (HEAVY_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      walkFor(full, base, accept, acc);
      continue;
    }
    if (!accept(e.name)) continue;
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (isExcluded(rel)) continue;
    acc.push(rel);
  }
  return acc;
}

/** Non-test Go sources under GO_ROOTS, REPO-relative. */
export function goFiles() {
  const files = [];
  for (const root of GO_ROOTS) {
    walkFor(path.join(REPO, root), REPO, (n) => n.endsWith('.go'), files);
  }
  return files;
}

/** Package manifests anywhere in the repository, REPO-relative. */
export function manifestFiles() {
  return walkFor(REPO, REPO, (n) => MANIFEST_BASENAMES.has(n), []);
}

/**
 * Everything this gate reads, as {rel, abs} pairs.
 *
 * Two bases, and the gate ASSERTS they cannot collide rather than assuming it.
 * Desktop paths are ROOT-relative ("packages/shared/src/x.ts"); Go and
 * manifest paths are REPO-relative ("packages/rigrun_api_client/pubspec.yaml").
 * Those namespaces overlap by one directory name, and today no path exists in
 * both -- REPO/packages holds only rigrun_api_client and ROOT/packages holds
 * six others. One new directory changes that, and a registry key that could
 * mean two files is a registry that exempts the wrong one, so the collision is
 * checked on every run and is exit 2, not exit 1: it is the gate being unable
 * to say which file it read.
 */
export function scanTargets() {
  const seen = new Map();
  const targets = [];
  const add = (rel, abs) => {
    const prior = seen.get(rel);
    if (prior && prior !== abs) {
      targets.collision = { rel, a: prior, b: abs };
      return;
    }
    seen.set(rel, abs);
    targets.push({ rel, abs });
  };
  for (const rel of scannedFiles()) add(rel, path.join(ROOT, rel));
  for (const rel of goFiles()) add(rel, path.join(REPO, rel));
  for (const rel of manifestFiles()) add(rel, path.join(REPO, rel));
  return targets;
}

export function scanRepo() {
  const targets = scanTargets();
  if (targets.collision) {
    console.error(
      `\nclaims: two different files claim the same report path "${targets.collision.rel}":\n`
      + `  ${targets.collision.a}\n  ${targets.collision.b}\n\n`
      + 'The desktop roots are resolved against rigrun-desktop and the Go and\n'
      + 'manifest roots against the repository, so one directory name existing in\n'
      + 'both makes an EXPECTED_EXEMPTIONS key ambiguous. Give one of them a\n'
      + 'distinct path, or key the registry by absolute path.',
    );
    process.exit(2);
  }

  // FINISH.md P3-362 — bound what is read, and NAME what is refused.
  //
  // This gate opened every file the walker returned. When a peer's in-flight
  // write left one source file at 1.37 GB, it aborted with `RangeError:
  // Invalid string length` — an error carrying no filename, indistinguishable
  // from the gate itself being broken. Over the bound, the file is named and
  // the caller is told the gate COULD NOT CHECK, which is a different verdict
  // from a clean tree and from a dirty one.
  const oversized = [];
  const findings = [];
  for (const { rel, abs } of targets) {
    const { text, bytes } = readTextBounded(abs);
    if (text === null) {
      oversized.push({ rel, bytes });
      continue;
    }
    findings.push(...findClaims(rel, text));
  }
  if (oversized.length) {
    const err = oversizeError('claims-gate', oversized);
    console.error(err);
    process.exit(2);
  }
  findings.sort((a, b) => (a.rel === b.rel ? a.line - b.line : a.rel.localeCompare(b.rel)));
  return findings;
}

// ---------------------------------------------------------------------------
// RULE C -- the reproduce obligation on LIVE grades (P0-60)
// ---------------------------------------------------------------------------
//
// WHY A THIRD RULE. Rules A and B catch unearned ACCREDITATION vocabulary: a
// claim word next to an authority's name. On 2026-08-25 a claim slipped past
// everything by being a different shape. docs/compliance/CLAIMS-EVIDENCE.md graded
// "Signed Windows installer" as LIVE -- its strongest grade, defined as
// "exercised end-to-end against a running build with the artifact noted" --
// citing RigRun-0.2.0-win-x64.exe and "signtool sha256". Get-AuthenticodeSignature
// on that exact file returns NotSigned. Every .exe in the tree is unsigned.
//
// Rule A could never have fired: "signed installer" names no accreditation
// authority. check-evidence.mjs could never have fired either: it verifies that
// a cited PATH exists and a cited SYMBOL is in it, and the paths in that row
// were real. Both gates check that a claim is well-FORMED. Neither checks that
// anybody RAN anything.
//
// The specific hole was that a LIVE grade could cite an artifact without ever
// naming a command that reproduces the evidence -- and in this case the cited
// artifact lived under rigrun-desktop/release/, which is gitignored, so no
// reader could have obtained it to check. The claim was unfalsifiable by clone.
//
// WHAT THIS RULE CHECKS, AND WHAT IT DELIBERATELY DOES NOT. Every row graded
// LIVE must carry either "**Reproduce:**" followed by a command, or
// "**No repro command:**" followed by a reason. That is all. It does NOT run
// the command, and it does NOT judge whether the command demonstrates the
// control -- that is a human judgement, and a gate that pretended to make it
// would be committing the same error one level up: asserting a verification it
// did not perform. What it removes is the ability to grade something LIVE
// without stating how anyone else could see it.
//
// The escape hatch is the "No repro command:" form rather than a registry,
// because unlike an accreditation claim there is nothing to under-state: two
// rows in the file legitimately have no single command (Rolling Memory needs a
// running Ollama; the streaming-chat row was exercised by hand), and saying so
// in the cell is the honest answer. Inventing a command for those would be the
// defect, not the fix.

const CLAIMS_DOC = path.join(ROOT, '..', 'docs', 'compliance', 'CLAIMS-EVIDENCE.md');

/** Splits a markdown table row on unescaped pipes only. */
export function tableCells(line) {
  const out = [];
  let cur = '';
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\' && line[i + 1] === '|') { cur += '\\|'; i += 1; continue; }
    if (line[i] === '|') { out.push(cur); cur = ''; continue; }
    cur += line[i];
  }
  out.push(cur);
  return out;
}

/**
 * Returns the LIVE-graded rows of CLAIMS-EVIDENCE.md that state no way to
 * reproduce their evidence.
 */
export function findUnreproducibleLiveClaims(docText) {
  const offenders = [];
  docText.split(/\r?\n/).forEach((line, i) => {
    if (!line.startsWith('|')) return;
    const cells = tableCells(line);
    // | claim | grade | evidence |  ->  ['', claim, grade, evidence, '']
    if (cells.length !== 5) return;
    const [, claim, grade, evidence] = cells;
    if (!/\bLIVE\b/.test(grade)) return;
    if (/\*\*Reproduce:\*\*|\*\*No repro command:\*\*/.test(evidence)) return;
    offenders.push({ line: i + 1, claim: claim.trim().slice(0, 90) });
  });
  return offenders;
}

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

function main() {
  const findings = scanRepo();
  const unexempt = findings.filter((f) => !f.exemptReason);

  // Locale findings are governed by LOCALE_EXEMPT_KEYS, not by the per-file
  // marker registry, so they must not be fed to the marker bookkeeping below.
  // Without this split a registered locale KEY would be reported as an
  // unregistered exempt FILE -- a green gate turned red by its own fix.
  const isLocaleFinding = (f) => DATA_EXT.has(path.extname(f.rel)) && isLocaleFile(f.rel);
  const markerFindings = findings.filter((f) => !isLocaleFinding(f));
  const localeFindings = findings.filter(isLocaleFinding);

  const exemptFiles = new Set(markerFindings.filter((f) => f.exemptReason).map((f) => f.rel));
  const registered = new Set(Object.keys(EXPECTED_EXEMPTIONS));

  let failed = false;
  // Exit 2, not 1: "the gate could not look" is a different answer from "the
  // gate looked and the code is wrong", and collapsing the two is how a
  // scanner that reads nothing comes to look like a clean tree.
  let unreadable = false;

  // POSITIVE CONTROL for the P0-199 fix. The locale bundles are where the i18n
  // gate MOVES user-facing prose to. If the walker opens none of them, this run
  // proved nothing about translated strings, and it must not print a tick.
  const localeBundles = scannedFiles().filter(isLocaleFile);
  if (localeBundles.length === 0) {
    unreadable = true;
    console.error(
      '\nclaims: no locale bundle was opened under '
      + `${SCAN_ROOTS.join(', ')}.\n\n`
      + 'Every user-facing string in this app is being moved into\n'
      + 'apps/desktop/src/locales/<lang>/<ns>.json by the i18n gate. A run that read\n'
      + 'none of them checked the half of the UI that still lives in source and\n'
      + 'called it the whole thing (P0-199). Check SOURCE_EXT and SCAN_ROOTS.',
    );
  }

  if (unexempt.length > 0) {
    failed = true;
    console.error(
      `\nclaims: ${unexempt.length} user-facing string(s) assert an accreditation RigRun does not hold:\n`,
    );
    for (const f of unexempt) {
      console.error(`  ${f.rel}:${f.line}  [${f.rule}]`);
      console.error(`      ${f.text}`);
    }
    console.error(
      '\nIL5 is a DISA provisional authorization for a named cloud service offering.\n'
      + 'FIPS 140-2 validation is a NIST certificate issued to a named cryptographic\n'
      + 'module. RigRun holds neither, and docs/compliance/COMPLIANCE-NIST-800-53.md says so:\n'
      + '"rigrun is not third-party certified. No FedRAMP, no DoD ATO."\n\n'
      + 'State the design intent instead of the certificate -- "designed against 44\n'
      + 'NIST 800-53 controls", "encrypted with FIPS-approved algorithms (AES-256-GCM)".\n'
      + 'If the string is legitimate -- quoting a standard by name, or an anti-overclaim\n'
      + 'sentence that must contain the words to deny them -- add an\n'
      + '"ACCREDITATION-EXEMPT: <reason>" comment above it AND register the file in\n'
      + 'EXPECTED_EXEMPTIONS in scripts/claims-gate.mjs. Both, so that an exemption is\n'
      + 'a decision somebody typed out rather than a comment one person added.',
    );
  }

  const unregistered = [...exemptFiles].filter((f) => !registered.has(f));
  const stale = [...registered].filter((f) => !exemptFiles.has(f));

  // The count check. See the note on EXPECTED_EXEMPTIONS: without it, a file
  // that legitimately needs one exemption becomes the one place the defect can
  // be re-added invisibly, which was demonstrated rather than theorised.
  for (const [rel, entry] of Object.entries(EXPECTED_EXEMPTIONS)) {
    if (!exemptFiles.has(rel)) continue; // reported as stale below
    const inFile = markerFindings.filter((f) => f.rel === rel && f.exemptReason);
    if (inFile.length === entry.expect) continue;

    failed = true;
    console.error(
      `\nclaims: ${rel} was signed off with ${entry.expect} exempt string(s) and now has ${inFile.length}:\n`,
    );
    for (const f of inFile) {
      console.error(`  ${rel}:${f.line}  [${f.rule}]`);
      console.error(`      ${f.text}`);
    }
    console.error(
      '\nAn exemption is permission for the strings that were read and approved, not\n'
      + 'a permanent amnesty for the file they live in. Read the list above: if every\n'
      + 'one is still a legitimate use, update `expect` and the reason in\n'
      + 'scripts/claims-gate.mjs. If one of them is a new claim, it is the defect this\n'
      + 'gate exists for.',
    );
  }

  if (unregistered.length > 0) {
    failed = true;
    console.error(
      `\nclaims: ${unregistered.length} file(s) carry an ACCREDITATION-EXEMPT marker that is not registered:\n  `
      + `${unregistered.join('\n  ')}\n\n`
      + 'Add them to EXPECTED_EXEMPTIONS in scripts/claims-gate.mjs with the reason.\n'
      + 'A marker alone lets one person switch the gate off in a diff nobody reads as\n'
      + 'a compliance change.',
    );
  }

  if (stale.length > 0) {
    failed = true;
    console.error(
      `\nclaims: ${stale.length} registered exemption(s) no longer match anything:\n  ${stale.join('\n  ')}\n\n`
      + 'Delete them. The registry is the written-down list of places RigRun still\n'
      + 'prints these words on purpose; a stale entry overstates it and hides the next\n'
      + 'real one.',
    );
  }

  // P0-199. The locale-key registry gets the same staleness treatment the
  // file registry gets, for the same reason: a registered key that matches
  // nothing is a written-down permission for a string that no longer exists,
  // and it hides the next real one. The locale files are also asserted to be
  // READ at all -- a walker that stopped opening .json would look exactly like
  // a tree with no locale claims in it, which is the whole defect this rule
  // was added for.
  const localeKeysSeen = new Set(localeFindings.map((f) => f.key));
  const staleLocaleKeys = Object.keys(LOCALE_EXEMPT_KEYS).filter((k) => !localeKeysSeen.has(k));
  if (staleLocaleKeys.length > 0) {
    failed = true;
    console.error(
      `\nclaims: ${staleLocaleKeys.length} registered locale key(s) match nothing:\n  `
      + `${staleLocaleKeys.join('\n  ')}\n\n`
      + 'Either the string was reworded (good -- delete the entry) or the scanner has\n'
      + 'stopped reading apps/desktop/src/locales/**.json, in which case every\n'
      + 'translated compliance claim is now invisible to this gate. Check SOURCE_EXT\n'
      + 'and SCAN_ROOTS before deleting anything.',
    );
  }

  // RULE C -- LIVE grades must say how to reproduce their evidence.
  let liveRows = 0;
  let unreproducible = [];
  let claimsDocRead = false;
  try {
    const doc = fs.readFileSync(CLAIMS_DOC, 'utf8');
    claimsDocRead = true;
    liveRows = doc.split(/\r?\n/).filter(
      (l) => l.startsWith('|') && tableCells(l).length === 5 && /\bLIVE\b/.test(tableCells(l)[2]),
    ).length;
    unreproducible = findUnreproducibleLiveClaims(doc);
  } catch (err) {
    // Fail closed. A missing claims document is not a passing gate: the whole
    // point of P0-60 is that an unchecked claim reads as a verified one.
    // Exit 2, because this is "could not check", not "the code is wrong".
    unreadable = true;
    console.error(
      `\nclaims: cannot read ${path.relative(ROOT, CLAIMS_DOC)} (${err.code ?? err.message}).\n\n`
      + 'Rule C grades this a failure rather than skipping it. If the document\n'
      + 'moved, update CLAIMS_DOC in scripts/claims-gate.mjs.',
    );
  }

  if (unreproducible.length > 0) {
    failed = true;
    console.error(
      `\nclaims: ${unreproducible.length} row(s) graded LIVE state no way to reproduce their evidence:\n  `
      + unreproducible.map((o) => `CLAIMS-EVIDENCE.md:${o.line}  ${o.claim}`).join('\n  ')
      + '\n\nLIVE is the strongest grade in that file -- "exercised end-to-end against a\n'
      + 'running build with the artifact noted". Add to the evidence cell either:\n\n'
      + '  **Reproduce:** `<a command a reader can run>`\n'
      + '  **No repro command:** <why no single command demonstrates this>\n\n'
      + 'Both are acceptable; silence is not. This rule exists because "Signed Windows\n'
      + 'installer" was graded LIVE against a file that Get-AuthenticodeSignature\n'
      + 'reports as NotSigned, and nothing in the build objected. The gate does not run\n'
      + 'the command and does not judge whether it proves the claim -- it only removes\n'
      + 'the option of grading something LIVE without saying how anyone could check it.',
    );
  }

  // 2 outranks 1: if the gate could not read one of its inputs, the most
  // honest thing it can say is "I did not check", even when it also found
  // something. A caller that only distinguishes zero from non-zero is
  // unaffected; one that reads the code is not told a proof it never got.
  if (unreadable) process.exit(2);
  if (failed) process.exit(1);

  console.log(
    `claims: no unearned accreditation claims in user-facing strings `
    + `(${findings.length} matched string(s), all ${exemptFiles.size} exempt file(s) registered); `
    + `${localeFindings.length} locale string(s) matched across ${localeBundles.length} bundle(s), `
    + `all ${localeKeysSeen.size} key(s) registered; `
    + `${liveRows} LIVE claim(s) all state a reproduce command or why there is none.`,
  );
  if (!claimsDocRead) throw new Error('unreachable: claims doc unread but gate passed');
printCoverageNote('claims-gate', [
  'THE MOBILE TREE, docs/, go-server/docs/, README.md, SECURITY.md, the electron-builder.yml\n'
    + 'installer strings and .github are NOT scanned. An unearned accreditation claim in any of\n'
    + 'them passes. go-server source and package manifests ARE scanned as of P0-1772.',
  'UNTRACKED FILES ARE NOT A SUBJECT AT ALL. .cursorrules and .claude/agents/*.md carried\n'
    + '"RigRun is an IL5-compliant AI chat application" and are gitignored, so they never reach\n'
    + 'a reader of the published repository -- and would not be caught here if they did.',
  'ONLY SOURCE_EXT, .go AND MANIFEST DESCRIPTIONS. .css, .md, .html and .arb are unread, and a\n'
    + 'package.json is read for its description field only.',
  'RULE E IS WEAKER THAN RULE A ON PURPOSE. A Go string that NAMES an authority with no claim\n'
    + 'word beside it is not a finding (136 such literals exist), and one that also states a\n'
    + 'requirement or a denial is silenced -- so "IL5 compliance enabled" would pass on the word\n'
    + '"enabled", which every measured occurrence earned and a future one might not.',
  'ONLY THE AUTHORITIES VOCABULARY. A claim naming an authority not in that list is not a finding.',
  'RULE C NEVER RUNS THE COMMAND. It checks that a LIVE row STATES a reproduce command, not that\n'
    + 'the command reproduces anything.',
  'THIS IS NOT A LEGAL REVIEW.',
]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
