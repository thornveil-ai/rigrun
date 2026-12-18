#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LICENCE GATE — one outbound licence, stated identically everywhere a machine
// or a human is going to read it.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P5-1: "1,820 source files carry LicenseRef-Proprietary")
// ---------------------------------------------------------------------------
// On 2026-08-24, before this gate existed, the repository said three different
// things about its own licence depending on where you looked:
//
//   LICENSE                          "All rights reserved. PROPRIETARY SOFTWARE LICENSE"
//   LICENSE-COMMERCIAL.md            a commercial price list beside it
//   1,482 tracked source files       a proprietary SPDX identifier in the header
//   rigrun-desktop/package.json      "license": "SEE LICENSE IN LICENSE"
//   README.md                        a proprietary badge and a commercial-contact section
//
// and tag v1.0.4, four months earlier, had said `AGPL-3.0-or-later`. The
// project has now flipped its licence twice. `_private_docs/P5-19-licence-and-
// cla-decision.md` records the current decision: AGPL-3.0-or-later, one licence,
// no commercial offering. This gate is what stops the next flip from being a
// partial one.
//
// A partial flip is the failure mode that matters, and it is quiet. A single
// file left on the old identifier is not a broken build, not a failing test and
// not a visible defect — it is a contradiction between the LICENSE at the root
// and the header on the file someone actually copied. That contradiction is
// resolved by lawyers, years later, at the worst possible moment. It is exactly
// the class of defect that only a gate finds, because nothing else looks.
//
// ---------------------------------------------------------------------------
// RULE 3 is the one that is easiest to get subtly, expensively wrong.
// ---------------------------------------------------------------------------
// The AGPL text in LICENSE must be VERBATIM. Not summarised, not trimmed, not
// "the AGPL plus one clarifying sentence in the middle" — a modified GPL-family
// licence is not the GPL, and it creates precisely the ambiguity the conversion
// was meant to remove. So this gate does not grep for the word "Affero"; it
// takes a sha256 of the licence body and compares it to the published FSF text:
//
//   https://www.gnu.org/licenses/agpl-3.0.txt   661 lines
//   sha256 0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0
//
// This also catches the previous attempt's actual defect. Tag v1.0.4's LICENSE
// was 37 lines: a summary, a link to gnu.org, and a dual-licensing blurb. AGPLv3
// section 4 requires that you "give all recipients a copy of this License along
// with the Program." A link is not a copy. That LICENSE would pass any keyword
// check ever written and still fail the licence's own terms.
//
// ---------------------------------------------------------------------------
// RULE 4 exists because LICENSE is a EULA, not just a repository file.
// ---------------------------------------------------------------------------
// rigrun-desktop/electron-builder.yml sets `nsis.license: LICENSE`, and
// electron-builder resolves that RELATIVE TO THE PROJECT DIRECTORY. The
// dist:win / dist:mac / dist:linux scripts live in rigrun-desktop/package.json,
// so packaging runs from rigrun-desktop/ and the file the Windows installer
// puts in front of every installing user is `rigrun-desktop/LICENSE` — NOT the
// root one. Fixing only the root file would have shipped a proprietary
// "All Rights Reserved" click-through on top of an AGPL repository.
//
// Both files are also required to be pure ASCII. That is deliberate, not
// incidental: NSIS renders its licence page through the installer's character
// encoding, and a non-ASCII byte in a non-Unicode installer shows as mojibake on
// the one screen every Windows user is guaranteed to read. The AGPL text
// contains no non-ASCII characters; the preamble above it was written to keep it
// that way (no em-dashes, no typographic quotes). Keep it that way.
//
// ---------------------------------------------------------------------------
// What this gate deliberately does NOT do
// ---------------------------------------------------------------------------
// It does not require every source file to HAVE a header. 1,711 tracked
// .go/.dart/.ts/.tsx files currently carry no SPDX identifier at all, and mass-
// inserting headers into files other lanes are editing is a merge disaster for
// no legal gain — a file with no header is covered by LICENSE either way. The
// rule here is the narrower and strictly true one: a header that EXISTS must not
// contradict LICENSE. If someone later wants headers everywhere, add a RULE 7
// and do the insertion in its own commit.
//
// It also does not police `_private_docs/`, which is internal history and is
// allowed to quote the old identifier when recording what changed.
//
// Usage: node .github/scripts/check-licence.mjs
//   Exits non-zero on the first category of failure, printing every violation.

import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const SPDX = 'AGPL-3.0-or-later';
const OLD_SPDX = 'LicenseRef-Proprietary';
const DEAD_FILE = 'LICENSE-COMMERCIAL.md';

// The first line of the FSF's published agpl-3.0.txt. Everything from here to
// end-of-file is the licence body and must hash to AGPL_SHA256.
const AGPL_FIRST_LINE = '                    GNU AFFERO GENERAL PUBLIC LICENSE';
const AGPL_SHA256 = '0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0';

// Both copies of the licence. rigrun-desktop/LICENSE is the installer EULA (see
// RULE 4 above) and must be byte-identical to the root file.
const LICENCE_FILES = ['LICENSE', 'rigrun-desktop/LICENSE'];

// Paths exempt from the SPDX rules. THIRD-PARTY CODE GOES HERE — vendored
// sources keep their own licence and must not be swept. As of 2026-08-24 this
// repository vendors nothing: `git ls-files` returns zero paths under any
// vendor/ third_party/ node_modules/ directory, and a scan of every tracked
// .go/.dart/.ts/.tsx/.js/.mjs/.py/.sh/.css/.c/.h/.kt/.java/.swift file for a
// copyright line naming anyone other than Jesse Morgan returns
// nothing. Hence: empty. An entry added here MUST say which upstream it is and
// under what licence, or it is just an exemption with no reason.
const THIRD_PARTY = new Map([
  // ['path/to/vendored/file.c', 'upstream <name> <version>, <SPDX-id>'],
]);

// Paths allowed to contain the FORBIDDEN STRINGS as data rather than as a
// declaration. This is a narrow exemption from RULE 1 and RULE 6's reference
// scan ONLY — RULE 2 still applies, so this file's own SPDX header is checked
// like any other.
//
// Only one entry, and it is this script: a gate that greps for a string has to
// contain that string, so without this it fails on itself the moment it is
// committed. That is not hypothetical — it is what the first run of this gate
// did. The alternative (splitting the constant, 'LicenseRef-' + 'Prop...') hides
// the rule from anyone reading the source, which is worse.
//
// Do NOT grow this list. The repository's history files — FINISH.md, WAVES.md
// and _private_docs/ — legitimately quote the old identifier when recording what
// changed, and they need no entry here because all three are gitignored and
// `git ls-files` never returns them. If a TRACKED file ever needs to quote the
// old string, rephrase the file instead: an exempted gate stops being a gate.
const SELF = '.github/scripts/check-licence.mjs';
const TOKEN_SCAN_EXEMPT = new Set([SELF]);

// Belt and braces: _private_docs/ is gitignored, so it is already invisible to
// `git ls-files`. Listed anyway so that un-ignoring it does not silently turn
// the decision memo into a build failure.
const HISTORY_PREFIXES = ['_private_docs/'];

// Binary-ish extensions we never scan for text tokens.
const SKIP_EXT =
  /\.(png|jpe?g|gif|ico|icns|webp|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|7z|jar|aar|so|dll|dylib|exe|bin|wasm|mp[34]|wav|mov|db|sqlite3?|keystore|jks|p12|pfx)$/i;

const failures = [];
const fail = (rule, msg) => failures.push({ rule, msg });

// ------------------------------------------------------------------ file list
// `git ls-files` rather than a directory walk: the rule is about what is
// PUBLISHED, and a walk would drag in node_modules/, build output and every
// untracked scratch file, none of which we license and all of which would make
// this gate noisy enough to be ignored.
let tracked;
try {
  tracked = execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    maxBuffer: 64 * 1024 * 1024,
  })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
} catch (e) {
  console.error(
    '[check:licence] FATAL: could not run `git ls-files`.\n' +
      '  This gate asserts things about TRACKED files, so it cannot fall back to a\n' +
      '  directory walk without silently checking a different set. Run it inside a\n' +
      `  git checkout. (${e.message})`
  );
  process.exit(1);
}

const isHistory = (p) => HISTORY_PREFIXES.some((h) => p.startsWith(h));
const scannable = tracked.filter(
  (p) => !SKIP_EXT.test(p) && !isHistory(p) && existsSync(join(repoRoot, p))
);

const readText = (p) => {
  try {
    return readFileSync(join(repoRoot, p), 'utf8');
  } catch {
    return null;
  }
};

// =================================== RULE 1: no file still says "proprietary"
//
// FINISH.md P0-123 — RULE 1 USED TO MATCH THE SPDX TOKEN AND NOTHING ELSE, and
// three tracked files declared the opposite licence in plain English while this
// gate printed `zero "LicenseRef-Proprietary"` and exited 0:
//
//   .github/CODEOWNERS:2                 "Proprietary, private."
//   go-server/DEVREF.md:4                "**License:** Proprietary (Thornveil LLC)"
//   go-server/docs/PKI_CAC_INTEGRATION.md:2
//                                        "Copyright (c) … Thornveil LLC. Proprietary."
//
// All three were tracked, so all three shipped to anyone who cloned the
// repository, and docs/compliance/CLAIMS-EVIDENCE.md graded this gate LIVE on the strength
// of the sentence "no doc in it claims a proprietary or dual licence".
//
// The token scan was never wrong; it was NARROW, and its narrowness was
// invisible because the thing it could not see reads identically to a person.
// PROSE_CLAIM below is deliberately not "the word proprietary anywhere": that
// word appears legitimately in CLA.md (which grants Thornveil the right to
// relicense), in the CUI marking tables (`PROPIN — Proprietary Information`),
// and in ordinary marketing prose about a user's own proprietary code. What is
// forbidden is the word standing where a LICENCE DECLARATION stands — beside
// "License:", inside a copyright line, or as the leading assertion of a header
// comment.
//
// WAVE 36 RE-AUDIT (P3-195 asked whether the widening moved the blind spot; it
// had). Two holes, both reproduced against this gate before they were closed:
//
//   1. A TRACKED FILE SAYING "License: Proprietary (Thornveil LLC)" PASSED.
//      Verbatim, one tracked markdown file, whole content:
//
//        License: Proprietary (Thornveil LLC) -- this component is no longer shipped.
//        All rights reserved.
//
//      → `RULE 1  ok  …zero prose licence claims`, `[check:licence] OK`, exit 0.
//
//      Cause: the corrective-prose skip below. It fired on "no longer", which
//      sits AFTER the claim on that line, and it ran BEFORE the OLD_SPDX check —
//      so the widening that was meant to catch prose had also punched a hole in
//      the original token scan, which had been sound since P5-1. `no longer`,
//      `retired` and `was wrong` are ordinary English; the phrase does not have
//      to be there on purpose. Two changes: the skip now only exempts a line
//      where the marker comes BEFORE the claim (a claim followed by an excuse is
//      still a claim), and it never exempts an SPDX token at all.
//
//   2. THE WORD "PROPRIETARY" IS NOT REQUIRED TO DECLARE A PROPRIETARY LICENCE.
//      All three patterns above keyed on it, and this file passed clean:
//
//        Copyright (c) 2026 Thornveil LLC. All rights reserved.
//        Unauthorized copying of this file, via any medium, is strictly prohibited.
//        This software is confidential and proprietary.
//        Available under a commercial license from sales@example.com.
//
//      That is not a hypothetical wording — "All rights reserved. PROPRIETARY
//      SOFTWARE LICENSE" is what THIS repository's own LICENSE said before the
//      flip, and the commercial line is what LICENSE-COMMERCIAL.md said. The
//      four patterns added below cover it. Each was run across all 1,775
//      tracked text files first and each matched ZERO of them, so none of them
//      is a rule the repository is already quietly breaking.
const PROSE_CLAIM = [
  // "License: Proprietary", "Licence:  proprietary (…)" — a declaration field.
  /\bLicen[sc]e\s*:?\**\s*:?\s*\**\s*Proprietary\b/i,
  // "Copyright (c) … <holder>. Proprietary." — a licence assertion riding on a
  // copyright line, which is exactly where a reader looks for one.
  /\bCopyright\b[^\n]{0,120}?\.\s*Proprietary\b/i,
  // A header line that OPENS with the claim: "# Proprietary, private."
  /^[\s#/*<!-]*Proprietary\s*[,.]/im,
  // "Copyright (c) 2026 <holder>. All rights reserved." — the commonest
  // proprietary declaration in existence, and it never says "proprietary".
  // Anchored on the copyright line so that the phrase appearing inside a quoted
  // list (go-server/internal/cli/intel_cmd.go:937 scans documents FOR it) is
  // not a claim by this repository.
  /\bCopyright\b[^\n]{0,120}?[.,]\s*All Rights Reserved\b/i,
  // The same assertion standing alone on its own line in a header block.
  /^[\s#/*<!-]*All Rights Reserved\s*[.,]?\s*$/im,
  // "Available under a commercial license" — the dual-licence half. P5-19
  // settled AGPL-only and RULE 6 deletes the file that used to say this; this
  // catches the sentence coming back somewhere else.
  /\b(available|licen[sc]ed|offered)\s+under\s+(a\s+)?commercial\s+licen[sc]e\b/i,
  // "This software is confidential and proprietary" — the phrase clears all
  // three original patterns: no "License:" field, no copyright line, not at the
  // start of a line.
  /\bconfidential\s+and\s+proprietary\b/i,
  // "Unauthorized copying of this file … is strictly prohibited" — the standard
  // proprietary header, which asserts the opposite of AGPL section 2 without
  // using either word.
  /\bunauthori[sz]ed\s+(copying|reproduction|use|distribution)\b/i,
  // WAVE 36 SECOND RE-AUDIT — THE WIDENING HAD MOVED THE BLIND SPOT AGAIN, and
  // the file it was hiding is the one a first-time contributor reads.
  //
  //   .github/workflows/cla.yml:70, tracked, verbatim:
  //     "RigRun is dual-licensed (AGPL-3.0 plus a commercial licence), which
  //      only works if one party can license every line."
  //
  // That is a dual-licence declaration in plain English, posted as a bot comment
  // on every unsigned pull request, and this gate printed `zero prose licence
  // claims` and exit 0 over it. P5-19 settled AGPL-ONLY; WAVES.md records that
  // dual-licensing and free SignPath signing are mutually exclusive, so the
  // sentence is not a wording nit — it contradicts a decision the launch rests
  // on. And docs/compliance/CLAIMS-EVIDENCE.md:46 graded this gate LIVE on "no doc in it
  // claims a proprietary or dual licence" while that line was tracked.
  //
  // Cause, and it is the same one as the first re-audit: every pattern above
  // keys on a licence being GRANTED ("License: X", "Copyright … All rights
  // reserved", "available under a commercial licence"). None of them sees a
  // licence being DESCRIBED, and "RigRun is dual-licensed" is a description.
  //
  // Both patterns below were measured across all 1,774 tracked text files before
  // being added. The first matched ONE line — cla.yml:70, now corrected — and
  // the second matched none outside this file, so neither is a rule the
  // repository is already quietly breaking. Two near-misses were checked and
  // deliberately NOT forbidden, because both are legitimate:
  //   * CLA.md:97 grants Thornveil the right to use "a proprietary or commercial
  //     licence" in FUTURE. A grant of a future right is not a claim about today,
  //     and forbidding it would forbid the CLA from saying what it does.
  //   * go-server/docs/POAM.md:183 says "one licence, no dual-licensing
  //     offering" — the negation. So `dual-licensING` is deliberately NOT
  //     matched; only `dual-licensED`, which is the assertive form.
  //
  // STILL NOT COVERED, measured rather than assumed: a bare "all rights
  // reserved" with no copyright line and not alone on its line — e.g. "Thornveil
  // LLC, all rights reserved worldwide." A bare pattern was tried and produces
  // exactly one false positive (go-server/internal/cli/intel_cmd.go:937, which
  // scans documents FOR the phrase), so the anchored forms above are kept and
  // this residual is written down instead of hidden.
  /\bdual[-\s]licen[sc]ed\b/i,
  // "licensed under the RigRun Commercial License" — the commercial-licence
  // pattern above requires "commercial" and "licence" to be adjacent, so a
  // product name standing between them cleared it.
  /\bunder\s+(the|a|our)\s+[\w .-]{0,40}commercial\s+licen[sc]e\b/i,
];

/**
 * Markers that turn a line from a CLAIM into a REPORT of a removed claim.
 *
 * Deliberately checked positionally: see the re-audit note above. A marker
 * after the claim it is meant to excuse does not excuse it.
 */
const CORRECTIVE =
  /\b(used to|previously|until \d{4}-\d{2}-\d{2}|this line read|no longer|retired|was wrong)\b/i;

let rule1Scanned = 0;
for (const p of scannable) {
  const text = readText(p);
  if (text === null) continue;
  rule1Scanned++;
  if (TOKEN_SCAN_EXEMPT.has(p)) continue;

  const lines = text.split(/\r?\n/);
  const hits = [];
  lines.forEach((l, i) => {
    // THE SPDX TOKEN IS NEVER EXCUSED. It is a machine-readable declaration,
    // not prose, and a file that carries one is declaring that licence
    // regardless of what the rest of the line says about it. RULE 2 would catch
    // it anyway, and a rule that holds in two places is worth the redundancy.
    if (l.includes(OLD_SPDX)) {
      hits.push(`${p}:${i + 1}: ${l.trim()}`);
      return;
    }
    // A line that REPORTS a removed claim is not making one. The corrections in
    // this repository quote the old wording verbatim so the change is legible,
    // and a gate that forbade that would push the history out of the files.
    //
    // POSITIONAL: the marker has to come BEFORE the claim. "This line read
    // 'License: Proprietary' until 2026-08-26" is a report; "License:
    // Proprietary — no longer shipped" is a declaration with a footnote, and
    // reading the second as the first is how a file saying "License:
    // Proprietary (Thornveil LLC)" passed this gate clean.
    const corrective = CORRECTIVE.exec(l);
    for (const re of PROSE_CLAIM) {
      const m = re.exec(l);
      if (!m) continue;
      if (corrective && corrective.index < m.index) continue;
      hits.push(`${p}:${i + 1}: ${l.trim()}`);
      break;
    }
  });
  if (!hits.length) continue;

  fail(
    1,
    `${p} declares a licence other than ${SPDX}.\n` +
      hits.map((h) => `        ${h}`).join('\n') +
      `\n      LICENSE says ${SPDX}. This file says otherwise, and a header is\n` +
      `      what gets copied when someone reuses one file rather than the repository.\n` +
      `      Fix:  say ${SPDX}, or delete the declaration. If the line is quoting a\n` +
      `      removed claim in order to record it, say so on the same line ("this line\n` +
      `      read …", "until <date>") — the scan skips corrective prose, not claims.`
  );
}
if (!failures.some((f) => f.rule === 1)) {
  console.log(
    `  RULE 1  ok   ${rule1Scanned} tracked text file(s), zero "${OLD_SPDX}" `
    + 'and zero prose licence claims'
  );
}

// ================== RULE 2: every SPDX identifier that exists agrees with LICENSE
// The character class ends the identifier at a quote, a comment marker or a
// bracket. WAVE 36 added the BACKSLASH: a generator that emits its own header
// as `'// SPDX-License-Identifier: AGPL-3.0-or-later\n'` was read as declaring
// the licence `AGPL-3.0-or-later\n`, which is not a licence this project uses,
// and this gate went red on a file whose header is correct. No SPDX identifier
// contains a backslash, so excluding it can hide nothing.
const SPDX_RE = /SPDX-License-Identifier:\s*([^\s*/#"'`,;)\]}\\]+)/g;

// An SPDX licence expression always begins with a letter or a digit (MIT,
// Apache-2.0, AGPL-3.0-or-later, LicenseRef-Foo, 0BSD). Anything else the
// scanner picked up is not a declaration — it is the tail of a regex, an escape
// sequence, or a template placeholder, and reporting it would be a false
// positive. This is a general rule, not a carve-out: the case that forced it was
// this script matching its own SPDX_RE source and reporting `\s` as a licence.
const looksLikeSpdxId = (s) => /^[A-Za-z0-9]/.test(s);

let rule2Files = 0;
let rule2Ids = 0;
for (const p of scannable) {
  if (THIRD_PARTY.has(p)) continue;
  const text = readText(p);
  if (text === null || !text.includes('SPDX-License-Identifier')) continue;
  rule2Files++;
  const lines = text.split(/\r?\n/);
  const wrong = [];
  lines.forEach((l, i) => {
    SPDX_RE.lastIndex = 0;
    let m;
    while ((m = SPDX_RE.exec(l)) !== null) {
      if (!looksLikeSpdxId(m[1])) continue;
      rule2Ids++;
      if (m[1] !== SPDX) wrong.push(`${p}:${i + 1}: declares "${m[1]}"`);
    }
  });
  if (wrong.length) {
    fail(
      2,
      `${p} declares an SPDX identifier that is not "${SPDX}".\n` +
        wrong.map((w) => `        ${w}`).join('\n') +
        `\n      RigRun is a single-licence project. If this file is genuinely third-party\n` +
        `      code that must keep its own licence, add it to THIRD_PARTY in this script\n` +
        `      WITH the upstream name, version and licence. Do not add a bare exemption.`
    );
  }
}
if (!failures.some((f) => f.rule === 2)) {
  console.log(
    `  RULE 2  ok   ${rule2Ids} SPDX identifier(s) across ${rule2Files} file(s), all "${SPDX}"` +
      (THIRD_PARTY.size ? `, ${THIRD_PARTY.size} third-party exemption(s)` : ', zero third-party exemptions')
  );
}

// ======================= RULE 3: LICENSE carries the verbatim AGPL-3.0 text
for (const rel of LICENCE_FILES) {
  const abs = join(repoRoot, rel);
  if (!existsSync(abs)) {
    fail(3, `${rel} does not exist. AGPLv3 section 4 requires shipping a COPY of the licence.`);
    continue;
  }
  const raw = readFileSync(abs);
  const text = raw.toString('utf8').replace(/\r\n/g, '\n');

  const nonAscii = raw.findIndex((b) => b > 0x7e || (b < 0x09 && b !== 0x0a));
  if (nonAscii >= 0) {
    fail(
      3,
      `${rel} contains a non-ASCII byte at offset ${nonAscii} (0x${raw[nonAscii]
        .toString(16)
        .padStart(2, '0')}).\n` +
        `      This file is rendered as the NSIS installer licence page, where a non-ASCII\n` +
        `      byte shows as mojibake on the one screen every Windows user must read.\n` +
        `      Keep it ASCII: no em-dashes, no typographic quotes.`
    );
  }

  const idx = text.indexOf(AGPL_FIRST_LINE);
  if (idx < 0) {
    fail(
      3,
      `${rel} does not contain the AGPL-3.0 text.\n` +
        `      Looked for the licence's own first line and did not find it:\n` +
        `        "${AGPL_FIRST_LINE.trim()}"\n` +
        `      A summary, or a link to gnu.org, is NOT a copy — AGPLv3 section 4 requires\n` +
        `      that you "give all recipients a copy of this License along with the Program."\n` +
        `      Tag v1.0.4 shipped a 37-line LICENSE that was a link. Do not repeat it.\n` +
        `      Fetch: https://www.gnu.org/licenses/agpl-3.0.txt`
    );
    continue;
  }

  const body = text.slice(idx);
  const got = createHash('sha256').update(body, 'utf8').digest('hex');
  if (got !== AGPL_SHA256) {
    fail(
      3,
      `${rel} contains AGPL-like text that is NOT the published licence.\n` +
        `        expected sha256 ${AGPL_SHA256}\n` +
        `        got      sha256 ${got}   (${body.split('\n').length} lines)\n` +
        `      The licence body must be byte-identical to https://www.gnu.org/licenses/agpl-3.0.txt\n` +
        `      A modified GPL-family licence is not the GPL. If you need to say something\n` +
        `      additional, say it in the preamble ABOVE the separator rule, or in NOTICE.\n` +
        `      Never inside the licence body.`
    );
  } else {
    console.log(`  RULE 3  ok   ${rel} — verbatim AGPL-3.0 (${body.split('\n').length} lines), pure ASCII`);
  }
}

// ============ RULE 4: the installer EULA is identical to the repository licence
if (LICENCE_FILES.every((f) => existsSync(join(repoRoot, f)))) {
  const [a, b] = LICENCE_FILES.map((f) => readFileSync(join(repoRoot, f)));
  if (!a.equals(b)) {
    fail(
      4,
      `${LICENCE_FILES[0]} and ${LICENCE_FILES[1]} differ (${a.length} vs ${b.length} bytes).\n` +
        `      rigrun-desktop/electron-builder.yml sets nsis.license: LICENSE, and\n` +
        `      electron-builder resolves that relative to rigrun-desktop/ — so the second\n` +
        `      file, not the first, is the EULA every installing Windows user is asked to\n` +
        `      accept. They must say the same thing.`
    );
  } else {
    console.log(`  RULE 4  ok   installer EULA (${LICENCE_FILES[1]}) is byte-identical to ${LICENCE_FILES[0]}`);
  }
}

// ===================== RULE 5: every package.json declares the SPDX expression
const manifests = tracked.filter(
  (p) => /(^|\/)package\.json$/.test(p) && existsSync(join(repoRoot, p))
);
let rule5ok = 0;
for (const p of manifests) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(repoRoot, p), 'utf8'));
  } catch (e) {
    fail(5, `${p} is not parseable JSON (${e.message}).`);
    continue;
  }
  if (pkg.license === SPDX) {
    rule5ok++;
    continue;
  }
  fail(
    5,
    `${p} declares "license": ${JSON.stringify(pkg.license ?? null)}, expected "${SPDX}".\n` +
      `      "SEE LICENSE IN LICENSE" is not wrong, but it is not machine-readable either:\n` +
      `      npm, GitHub's licence detector and every corporate open-source scanner read the\n` +
      `      SPDX expression and nothing else. A scanner that cannot identify the licence\n` +
      `      reports "unknown", which is worse for adoption than reporting "AGPL".`
  );
}
if (!failures.some((f) => f.rule === 5)) {
  console.log(`  RULE 5  ok   ${rule5ok} package.json manifest(s) declare "${SPDX}"`);
}

// ========== RULE 6: the deleted commercial licence stays deleted, and unreferenced
if (existsSync(join(repoRoot, DEAD_FILE))) {
  fail(
    6,
    `${DEAD_FILE} exists.\n` +
      // This line used to cite the maintainers' internal licence brief by path.
      // That brief is gitignored, so the message sent a contributor to a document
      // they cannot obtain (FINISH.md P0-153). The reasoning it carried is short
      // enough to state here, which is the better fix anyway.
      `      It was deleted deliberately, and the reasoning is the two sentences below.\n` +
      `      RigRun has one outbound licence and no advertised commercial offering. Selling\n` +
      `      an exception to a specific counterparty is a private contract, not a file in\n` +
      `      the repository — the CLA preserves that option without advertising it.`
  );
}
const danglers = [];
for (const p of scannable) {
  if (TOKEN_SCAN_EXEMPT.has(p)) continue;
  const text = readText(p);
  if (text === null || !text.includes(DEAD_FILE)) continue;
  const lines = text.split(/\r?\n/);
  lines.forEach((l, i) => {
    if (l.includes(DEAD_FILE)) danglers.push(`${p}:${i + 1}: ${l.trim()}`);
  });
}
if (danglers.length) {
  fail(
    6,
    `${danglers.length} reference(s) to the deleted ${DEAD_FILE}:\n` +
      danglers.map((d) => `        ${d}`).join('\n') +
      `\n      A dangling link to a commercial price list is worse than the price list: it\n` +
      `      advertises an offering that does not exist and 404s the reader.`
  );
}
if (!failures.some((f) => f.rule === 6)) {
  console.log(`  RULE 6  ok   ${DEAD_FILE} absent and unreferenced`);
}

// ------------------------------------------------------------------- verdict
if (failures.length) {
  console.error(`\n[check:licence] FAILED — ${failures.length} violation(s)\n`);
  for (const f of failures) {
    console.error(`  RULE ${f.rule}: ${f.msg}\n`);
  }
  console.error(
    '  Rules:\n' +
      `    1. no tracked file carries "${OLD_SPDX}" (FINISH.md P5-1)\n` +
      `    2. every SPDX identifier that exists says "${SPDX}"\n` +
      '    3. LICENSE carries the verbatim, unmodified AGPL-3.0 text, in ASCII\n' +
      '    4. rigrun-desktop/LICENSE (the NSIS installer EULA) matches it byte for byte\n' +
      `    5. every package.json declares "license": "${SPDX}"\n` +
      `    6. ${DEAD_FILE} stays deleted, and nothing links to it\n`
  );
  process.exit(1);
}

console.log(
  `\n[check:licence] OK — ${SPDX} everywhere: ${rule1Scanned} tracked file(s) scanned, ` +
    `${rule2Ids} SPDX identifier(s), ${LICENCE_FILES.length} verbatim licence cop${
      LICENCE_FILES.length === 1 ? 'y' : 'ies'
    }, ${rule5ok} manifest(s).`
);
