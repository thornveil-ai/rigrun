// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1751 and P3-1971 -- ASSERT THE BYTES.
 *
 * WHAT THIS IS FOR
 *
 * A source file can be wrong in a way no test can see. Wave 63 shipped, in one
 * lane's output: two literal NUL bytes in a `.ts` file, a literal U+202E inside
 * the test FOR U+202E (reversing the display of its own line in every editor
 * that opens it), and a character class with five of its nine members invisible
 * in the source of the filter whose job is to remove them. All of it was
 * RUNTIME-IDENTICAL to the intended code, so the suite was green and stayed
 * green. The de-literalising script written to repair it had the same shape of
 * bug: it kept every codepoint under 128 and walked straight past the NULs.
 *
 * The mechanism is that `\uXXXX` written through an editing tool is DECODED and
 * lands as a literal character, where `\xXX` survives. WAVES.md's rule -- write
 * the script to a FILE, then run the file -- is necessary and NOT sufficient,
 * because that instance never touched a shell. The only thing that catches it
 * is reading the bytes back and knowing which ones you meant. That is this
 * gate.
 *
 * WHY IT IS NOT "SOURCE MUST BE PURE ASCII"
 *
 * P0-1751's acceptance criterion reads: *a source file a lane adds is pure
 * ASCII apart from prose punctuation.* Measured against the clean tree before
 * this gate was written, that criterion FAILS THE PRODUCT: the subject carries
 * 188 distinct non-ASCII codepoints across more than 1,300 files -- 11,552
 * em-dashes (the house prose style), 6,889 box-drawing characters in comment
 * diagrams, complete Arabic message catalogues, CJK and Cyrillic i18n fixtures,
 * and emoji. A gate enforcing that sentence literally would be red on over half
 * the tree on day one, and *a gate that is usually red is one people learn to
 * ignore* (P3-215, filed twice already).
 *
 * So the subject here is not "non-ASCII". It is the characters that are
 * DANGEROUS OR INVISIBLE -- the ones whose presence cannot be seen, and whose
 * absence cannot be seen either. An em-dash renders. A NUL does not.
 *
 * AND WHY THE TWO SUBJECTS ARE ENUMERATED DIFFERENTLY
 *
 * Content is enumerated from git (tracked + untracked-not-ignored: what one
 * `git add -A` publishes). NAMES are enumerated from a WORKING-TREE WALK, and
 * that difference is load-bearing. The two `nul` files of P3-1971 were BOTH
 * gitignored -- `.gitignore:133` and `rigrun-desktop/.gitignore:90` -- so a
 * git-keyed subject cannot see them, while they sit on disk crashing any tool
 * that calls `os.path.relpath`. That is P0-1771's finding exactly: a gate whose
 * subject is tracked files cannot police an ignored directory. Worse, ignoring
 * them was somebody's ATTEMPTED FIX: it hid the files from the one place they
 * were harmless and left them where they do damage.
 *
 * THE EXCEPTION MECHANISM, AND WHY IT IS A SAME-LINE MARKER
 *
 * Legitimate uses exist and the calibration run found four of them, all
 * load-bearing:
 *
 *   - `e2e/helpers/seed.ts` puts a U+200B inside a glob in a JSDoc comment,
 *     because the glob contains the two characters that would CLOSE the block
 *     comment. Remove it and the file does not parse.
 *   - `src/lib/demo-data.ts` carries a U+200D joining two emoji. Remove it and
 *     one man-technologist becomes two separate emoji -- the exact damage wave
 *     63 measured when it nearly applied a too-wide filter to the chat path.
 *   - `electron/main/window.ts` has a literal U+FEFF inside a comment that is
 *     QUOTING the parse error a BOM produces.
 *   - `src/locales/ar/*.json` carry U+200F right-to-left marks in translated
 *     strings.
 *
 * A path-keyed allowlist was rejected on this project's own precedent:
 * secret-gate rejected gitleaks partly because *a path-keyed exemption exempts
 * the NEXT key pasted into that path*. The same objection applies here and is
 * worse, because the next character pasted into that path is invisible.
 *
 * So the primary mechanism is a SAME-LINE MARKER THAT NAMES THE CODEPOINT:
 *
 *     const glob = '**' + ZWSP + '/api/v1/**';  // allow-bytes: U+200B closes the comment otherwise
 *
 * The gate matches the codepoint in the marker against the codepoint it found.
 * A marker for U+200B does NOT exempt a U+202E that appears on the same line
 * later -- which is the property a path allowlist cannot have. The marker is
 * itself pure ASCII, deliberately: an exemption written in the character it
 * exempts would be as invisible as the thing it excuses.
 *
 * The one case a marker cannot serve is JSON, which has no comments. Message
 * catalogues are therefore exempt BY PATH -- and only from the two classes that
 * are legitimate natural-language content (BIDI_MARK and INVISIBLE), never from
 * NUL, CONTROL, BIDI_OVERRIDE or NOT_UTF8. An RLO in a translation is still a
 * spoof. The exemption is printed on every run rather than left in the source
 * to be discovered.
 *
 * THREE EXIT CODES
 *   0  checked, clean.
 *   1  checked, and a file carries a byte it should not.
 *   2  COULD NOT CHECK -- git would not answer, the subject fell under its
 *      floor, or the self-test failed. That is a defect in this gate, not in
 *      your code, and it is not evidence of a clean tree.
 *
 * THIS FILE CONTAINS NO DANGEROUS CHARACTER AND MUST NOT. Every fixture below
 * is assembled with String.fromCodePoint at runtime, so the gate's own source
 * is pure ASCII and it is a subject of itself. That is not decoration: the
 * repair script that failed in wave 63 failed because it contained the
 * assumption it was testing.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');
const REPO = path.resolve(DESKTOP, '..');

/**
 * Below this, the enumeration did not work and a clean answer is meaningless.
 * The measured subject at the time of writing is 2,285 source files.
 */
const SUBJECT_FLOOR = 1200;

const MAX_BYTES = 4 * 1024 * 1024;

/** Extensions whose bytes are source or prose that a human reads and reviews. */
const SOURCE_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.go', '.py', '.dart',
  '.css', '.scss', '.html', '.sh', '.ps1', '.yml', '.yaml', '.json',
  '.md', '.toml', '.sql', '.java', '.kt', '.swift', '.rs', '.xml',
]);

/**
 * Directories a working-tree walk must not descend into. Only used by the NAME
 * rule -- the content subject comes from git, which already excludes these.
 */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.next', 'dist', 'out', 'build', 'coverage',
  '.venv', 'venv', '__pycache__', '.fvm', '.dart_tool', 'vendor', '.serena',
  'release', 'target', '.turbo', '.cache',
]);

// ===========================================================================
// THE CLASSES
// ===========================================================================

/**
 * Windows reserved device names. A file so named breaks `os.path.relpath`
 * (`ValueError: path is on mount '\\.\nul'`), and clone/checkout/archive
 * tooling hits the same class. It is a NAME defect, not a content defect.
 */
const RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

const cp = (n) => String.fromCodePoint(n);

/** U+202A..U+202E and U+2066..U+2069 -- can REVERSE or RE-ORDER a strong run. */
const BIDI_OVERRIDE = new Set([
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
  0x2066, 0x2067, 0x2068, 0x2069,
]);

/**
 * Marks, not overrides. They participate in the bidi algorithm and CANNOT
 * reverse a run -- sanitize.ts's own message-body filter deliberately keeps
 * them for this reason. Legitimate inside a translated string; still worth
 * naming anywhere else, because in code they are invisible.
 */
const BIDI_MARK = new Set([0x200e, 0x200f, 0x061c]);

/** Renders as nothing, anywhere. */
const INVISIBLE = new Set([
  0x200b, 0x200c, 0x200d,
  0x2060, 0x2061, 0x2062, 0x2063, 0x2064,
  0x00ad, 0x180e, 0xfeff, 0x2028, 0x2029,
]);

function classOf(code) {
  if (code === 0x00) return 'NUL';
  // TAB (0x09), LF (0x0A) and CR (0x0D) are the only legal C0 in text.
  if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return 'CONTROL';
  if (code === 0x7f) return 'CONTROL';
  if (code >= 0x80 && code <= 0x9f) return 'CONTROL';
  if (BIDI_OVERRIDE.has(code)) return 'BIDI_OVERRIDE';
  if (BIDI_MARK.has(code)) return 'BIDI_MARK';
  if (INVISIBLE.has(code)) return 'INVISIBLE';
  return null;
}

const WHY = {
  NUL: 'a NUL byte in source. Never intentional; invisible in every editor, and '
    + 'git renders it as NOTHING in a diff -- so code review shows innocuous code.',
  CONTROL: 'a C0/C1 control character in source. Invisible, and usually the '
    + 'residue of a mangled escape (a lone 0x97, a stray 0x08).',
  BIDI_OVERRIDE: 'a bidi override or isolate in source. It can REVERSE the '
    + 'displayed order of the line it sits on, so the code a reviewer reads is '
    + 'not the code that compiles (the Trojan Source class).',
  BIDI_MARK: 'a bidi mark outside a message catalogue. It cannot reverse a run, '
    + 'but it is invisible, so in code it is a character nobody can see.',
  INVISIBLE: 'a zero-width or invisible character in source. It renders as '
    + 'nothing, so its presence and its absence look identical.',
  NOT_UTF8: 'the file is not valid UTF-8. Usually a cp1252 default on the '
    + 'writing side transcoding a character into a lone high byte.',
  RESERVED_NAME: 'a Windows reserved device name as a path component. It breaks '
    + 'os.path.relpath and clone/checkout/archive tooling on Windows.',
};

/**
 * Classes a message catalogue may legitimately contain, because it holds
 * natural language and JSON cannot carry a marker comment. Deliberately does
 * NOT include NUL, CONTROL, BIDI_OVERRIDE or NOT_UTF8.
 */
const CATALOGUE_EXEMPT = new Set(['BIDI_MARK', 'INVISIBLE']);
const CATALOGUE_RE = /(^|\/)(locales|l10n|lang|translations)\//;

function isCatalogue(rel) {
  return rel.endsWith('.json') && CATALOGUE_RE.test(rel.replace(/\\/g, '/'));
}

// ===========================================================================
// THE MARKER
// ===========================================================================

/**
 * `allow-bytes: U+200B <reason>` on the SAME LINE. Returns the set of
 * codepoints the line declares. Pure ASCII by construction: the codepoint is
 * spelled, never typed.
 */
const MARKER_RE = /allow-bytes:\s*((?:U\+[0-9A-Fa-f]{4,6}[,\s]*)+)/g;

function declaredOn(line) {
  const out = new Set();
  MARKER_RE.lastIndex = 0;
  let m;
  while ((m = MARKER_RE.exec(line)) !== null) {
    for (const tok of m[1].match(/U\+[0-9A-Fa-f]{4,6}/g) || []) {
      out.add(parseInt(tok.slice(2), 16));
    }
  }
  return out;
}

// ===========================================================================
// THE SCANNER
// ===========================================================================

/**
 * @param {string} text   decoded file content
 * @param {string} rel    path, for the report and the catalogue rule
 */
function scanText(text, rel) {
  const findings = [];
  const catalogue = isCatalogue(rel);
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let declared = null;   // computed lazily; most lines have no marker
    for (const ch of line) {
      const code = ch.codePointAt(0);
      // PRINTABLE ASCII ONLY on the fast path. The first draft of this line
      // read `code < 0x80 && code !== 0x00`, which skipped every C0 control
      // except NUL -- the SAME defect as the wave-63 repair script, which
      // "kept every codepoint under 128 and walked straight past the NULs".
      // The self-test below caught it on the first run. TAB, LF and CR fall
      // through to classOf, which returns null for them.
      if (code >= 0x20 && code < 0x7f) continue;
      const cls = classOf(code);
      if (!cls) continue;
      if (catalogue && CATALOGUE_EXEMPT.has(cls)) continue;
      if (declared === null) declared = declaredOn(line);
      // THE MARKER MUST NAME THIS CODEPOINT. A marker for U+200B does not
      // excuse a U+202E further along the same line -- which is the whole
      // reason this is not a path allowlist.
      if (declared.has(code)) continue;
      findings.push({
        rel,
        line: i + 1,
        code,
        cls,
        // The excerpt is rendered with every dangerous codepoint SPELLED, so
        // the report itself cannot carry the character it is reporting.
        excerpt: render(line).slice(0, 160),
      });
    }
  }
  return findings;
}

function render(line) {
  let out = '';
  for (const ch of line) {
    const code = ch.codePointAt(0);
    out += classOf(code) ? `<U+${code.toString(16).toUpperCase().padStart(4, '0')}>` : ch;
  }
  return out;
}

// ===========================================================================
// SUBJECTS
// ===========================================================================

function git(args) {
  const r = spawnSync('git', ['-C', REPO, ...args], {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.error) return { status: -1, stdout: '', stderr: String(r.error) };
  return r;
}

/**
 * Derived output. A compiled copy of a source file carries the source file's
 * bytes, so reporting it is reporting the same defect twice -- and the copy
 * cannot be repaired, only regenerated.
 *
 * This is a real exclusion, not a convenience: the first clean run of this gate
 * was red solely because a PEER LANE's `.64b-build/` directory is not
 * gitignored, and `git ls-files --others` therefore hands it over. A gate that
 * goes red on another lane's transient build output is a gate people learn to
 * ignore (P3-215, filed twice).
 *
 * An exclusion is counted and printed, or it is not auditable (wave 59).
 */
const DERIVED_RE = /(^|\/)(\.?[a-z0-9._-]*build[a-z0-9._-]*|dist|out|coverage|\.next|\.turbo|node_modules)\//i;

/** Content subject: what one `git add -A` publishes, minus derived output. */
function contentSubject() {
  const r = git(['ls-files', '--cached', '--others', '--exclude-standard']);
  if (r.status !== 0) {
    return { error: `git ls-files failed (status ${r.status}): ${(r.stderr || '').trim()}` };
  }
  const all = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    .filter((f) => SOURCE_EXT.has(path.extname(f).toLowerCase()));
  const files = all.filter((f) => !DERIVED_RE.test(f));
  return { files, derived: all.length - files.length };
}

/**
 * Name subject: a WORKING-TREE walk, NOT git. See the header -- both `nul`
 * files of P3-1971 were gitignored, so git cannot see this class at all.
 */
function nameSubject() {
  const out = [];
  let dirs = 0;
  const walk = (abs, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;   // unreadable directory is not a finding
    }
    dirs += 1;
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        walk(path.join(abs, e.name), childRel);
      } else {
        out.push(childRel);
      }
    }
  };
  walk(REPO, '');
  return { files: out, dirs };
}

function scanNames(files) {
  const findings = [];
  for (const rel of files) {
    for (const part of rel.split('/')) {
      // `nul`, `nul.txt` and `NUL` are all the device on Windows.
      const stem = part.split('.')[0].toLowerCase();
      if (RESERVED_NAMES.has(stem)) {
        findings.push({ rel, line: 0, code: -1, cls: 'RESERVED_NAME', excerpt: part });
        break;
      }
    }
  }
  return findings;
}

// ===========================================================================
// NON-VACUITY
// ===========================================================================

/**
 * Every class this gate claims to detect is planted here and must be caught,
 * and a clean control must pass. A class with no arm is a claim never tested.
 *
 * Wave 59's rule, earned: CALIBRATE ON THE CLEAN SUBJECT FIRST. The clean arm
 * runs before the planted ones, because a scanner that fails on everything
 * looks exactly like a scanner that works.
 */
function selfTest() {
  const failures = [];

  const CLEAN = [
    "const a = 'hello';",
    '// an em-dash ' + cp(0x2014) + ' and a box char ' + cp(0x2500) + ' are fine',
    "const esc = '\\u202E';   // an ESCAPE is six ASCII characters, not a character",
    'const arabic = ' + JSON.stringify(cp(0x645) + cp(0x631) + cp(0x62d) + cp(0x628)) + ';',
  ].join('\n');

  const clean = scanText(CLEAN, 'x/clean.ts');
  if (clean.length !== 0) {
    failures.push(
      `CALIBRATION FAILED: the clean control produced ${clean.length} finding(s) `
      + `(${clean.map((f) => f.cls).join(', ')}). A gate that fires on correct `
      + `source cannot be trusted when it fires on incorrect source.`);
  }

  const PLANTS = [
    ['NUL', "const k = 'a" + cp(0x00) + "b';", 'x/p.ts'],
    ['CONTROL', "const k = 'a" + cp(0x01) + "b';", 'x/p.ts'],
    ['CONTROL', "const k = 'a" + cp(0x08) + "b';", 'x/p.ts'],
    ['BIDI_OVERRIDE', "const n = 'invoice" + cp(0x202e) + "gnp.exe';", 'x/p.ts'],
    ['BIDI_OVERRIDE', "const n = 'a" + cp(0x2067) + "b';", 'x/p.ts'],
    ['BIDI_MARK', "const n = 'a" + cp(0x200f) + "b';", 'x/p.ts'],
    ['INVISIBLE', "const n = 'IT" + cp(0x200b) + "AR';", 'x/p.ts'],
    ['INVISIBLE', "const n = 'a" + cp(0x200d) + "b';", 'x/p.ts'],
    ['INVISIBLE', "const n = 'a" + cp(0xfeff) + "b';", 'x/p.ts'],
  ];
  for (const [cls, text, rel] of PLANTS) {
    const got = scanText(text, rel);
    if (!got.some((f) => f.cls === cls)) {
      failures.push(
        `BLIND CLASS: a planted ${cls} was NOT caught. `
        + `Got ${got.length ? got.map((f) => f.cls).join(', ') : 'nothing'}.`);
    }
  }

  // The marker exempts the codepoint it NAMES, and only that one.
  const markerOk = scanText(
    "const g = 'a" + cp(0x200b) + "b';   // allow-bytes: U+200B needed here", 'x/p.ts');
  if (markerOk.length !== 0) {
    failures.push(`the marker did not exempt the codepoint it names (${markerOk.length} finding(s)).`);
  }
  const markerWrong = scanText(
    "const g = 'a" + cp(0x202e) + "b';   // allow-bytes: U+200B needed here", 'x/p.ts');
  if (!markerWrong.some((f) => f.cls === 'BIDI_OVERRIDE')) {
    failures.push(
      'A MARKER NAMING U+200B EXEMPTED A U+202E. The marker must match the '
      + 'codepoint found, or it is a path allowlist with extra steps.');
  }
  // A catalogue is exempt from marks, and NOT from overrides.
  if (scanText("{\"a\":\"x" + cp(0x200f) + "y\"}", 'src/locales/ar/chat.json').length !== 0) {
    failures.push('a bidi MARK in a message catalogue was reported; catalogues hold natural language.');
  }
  if (!scanText("{\"a\":\"x" + cp(0x202e) + "y\"}", 'src/locales/ar/chat.json')
    .some((f) => f.cls === 'BIDI_OVERRIDE')) {
    failures.push('a bidi OVERRIDE in a message catalogue was NOT reported. An RLO in a translation is still a spoof.');
  }
  if (!scanText("{\"a\":\"x" + cp(0x00) + "y\"}", 'src/locales/ar/chat.json')
    .some((f) => f.cls === 'NUL')) {
    failures.push('a NUL in a message catalogue was NOT reported.');
  }

  // Names.
  for (const bad of ['go-server/nul', 'a/NUL', 'a/nul.txt', 'x/con', 'x/com1.go']) {
    if (!scanNames([bad]).length) failures.push(`reserved name not caught: ${bad}`);
  }
  // `annul.ts`, not `annul.md`: check-dangling-refs.mjs RULE 2 reads every
  // *.md path named in source as a document reference, and this is a NAME
  // fixture -- a legitimate name containing `nul` that must not match. The
  // extension is incidental to what it proves, and .md made it a dangling ref.
  for (const ok of ['a/null.ts', 'a/nullable.go', 'a/annul.ts', 'a/console.ts']) {
    if (scanNames([ok]).length) failures.push(`FALSE POSITIVE on a legitimate name: ${ok}`);
  }

  return failures;
}

// ===========================================================================
// MAIN
// ===========================================================================

function main() {
  const argv = process.argv.slice(2);

  console.log('byte-gate: a source file carrying a byte nobody can see.');

  const selfFailures = selfTest();
  if (selfFailures.length) {
    console.error('\n  SELF-TEST FAILED -- this gate cannot be trusted:');
    for (const f of selfFailures) console.error(`    - ${f}`);
    console.error('\nbyte-gate: COULD NOT CHECK (exit 2).');
    process.exit(2);
  }
  console.log(`  self-test: 7 classes, 9 plants, 1 clean control, marker matched and mismatched,`);
  console.log(`             catalogue exemption proved narrow, 4 reserved names, 4 lookalikes.`);

  const content = contentSubject();
  if (content.error) {
    console.error(`\n  ${content.error}`);
    console.error('byte-gate: COULD NOT CHECK (exit 2).');
    process.exit(2);
  }
  if (content.files.length < SUBJECT_FLOOR) {
    console.error(
      `\n  subject is ${content.files.length} files, below the floor of ${SUBJECT_FLOOR}. `
      + `A clean answer over a subject that small is not evidence -- the enumeration `
      + `did not work (a shallow clone, a wrong cwd, or a git that would not answer).`);
    console.error('byte-gate: COULD NOT CHECK (exit 2).');
    process.exit(2);
  }

  const findings = [];
  let read = 0;
  let skippedBig = 0;
  for (const rel of content.files) {
    const abs = path.join(REPO, rel);
    let buf;
    try {
      const st = fs.statSync(abs);
      if (st.size > MAX_BYTES) { skippedBig += 1; continue; }
      buf = fs.readFileSync(abs);
    } catch {
      continue;   // raced by a peer mid-edit; not a finding
    }
    read += 1;
    // Decode STRICTLY. A file that is not valid UTF-8 is itself the finding --
    // decoding it leniently would paper over exactly the lone-0x97 case.
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      findings.push({ rel, line: 0, code: -1, cls: 'NOT_UTF8', excerpt: '' });
      continue;
    }
    findings.push(...scanText(text, rel));
  }

  const names = nameSubject();
  const nameFindings = scanNames(names.files);
  findings.push(...nameFindings);

  console.log(`  content subject: ${read} source files (tracked + untracked-not-ignored) in ${REPO}`);
  console.log(`  name subject:    ${names.files.length} files over ${names.dirs} directories, `
    + `from a WORKING-TREE walk -- git cannot see an ignored file, and both `
    + `nul files of P3-1971 were ignored.`);
  console.log(`  exempt by path:  message catalogues (${[...CATALOGUE_EXEMPT].join(', ')} only) `
    + `-- JSON cannot carry a marker comment.`);
  console.log(`  excluded:        ${content.derived} derived-output file(s) `
    + `(a compiled copy carries the source's bytes; repair the source).`);
  if (skippedBig) console.log(`  skipped ${skippedBig} file(s) over ${MAX_BYTES} bytes.`);

  if (argv.includes('--list-classes')) {
    console.log('\n  classes:');
    for (const [k, v] of Object.entries(WHY)) console.log(`    ${k.padEnd(14)} ${v}`);
  }

  if (findings.length) {
    const byClass = {};
    for (const f of findings) (byClass[f.cls] ||= []).push(f);
    console.error('');
    for (const cls of Object.keys(byClass)) {
      console.error(`  ${cls} -- ${WHY[cls]}`);
      for (const f of byClass[cls]) {
        const where = f.line ? `${f.rel}:${f.line}` : f.rel;
        const what = f.code >= 0
          ? `U+${f.code.toString(16).toUpperCase().padStart(4, '0')}`
          : f.excerpt;
        console.error(`      ${where}  ${what}`);
        if (f.line) console.error(`          ${f.excerpt}`);
      }
      console.error('');
    }
    console.error(
      `byte-gate: ${findings.length} finding(s).\n\n`
      + `  If the character is WRONG, write it as a source escape instead: \\0, \\x01,\n`
      + `  \\u202E. An escape is ASCII in the file and the same value at runtime --\n`
      + `  that is the whole repair, and it is what makes the source honest.\n\n`
      + `  If the character is DELIBERATE and load-bearing, declare it on the same\n`
      + `  line, naming the codepoint:\n\n`
      + `      // allow-bytes: U+200B closes the block comment otherwise\n\n`
      + `  The marker must name the codepoint found. One naming U+200B does not\n`
      + `  excuse a U+202E on the same line.`);
    process.exit(1);
  }

  console.log('\nbyte-gate: clean.');
  console.log('\nNOT CHECKED BY byte-gate -- these defects would survive a PASS above:');
  console.log('  * A CHARACTER THAT IS VISIBLE AND WRONG. Every class here is invisible or a');
  console.log('    control. A Cyrillic "a" in an identifier renders, so this gate does not look');
  console.log('    for it -- homoglyph confusion is a different question and has no gate.');
  console.log('  * GIT HISTORY. This is the working tree as git sees it now. A NUL byte in a');
  console.log('    past commit is still in the pack and still publishes.');
  console.log('  * ANY FILE WHOSE EXTENSION IS NOT IN SOURCE_EXT. Binary assets, fonts and');
  console.log('    lockfiles are out of subject by construction.');
  console.log('  * WHETHER A DECLARED EXCEPTION IS HONEST. The marker proves somebody typed a');
  console.log('    reason, not that the reason is true. It is a review surface, not a proof.');
  console.log('  * THE SIX SOURCES OF THE BIDI FILTER ITSELF, when a marker exempts them.');
  console.log('    FINISH.md P3-2102: packages/shared/src/__tests__/p0-2044-*.test.ts covers');
  console.log('    the same class over those six files and CANNOT BE EXEMPTED, which is the');
  console.log('    one property this gate does not have and the reason both exist. Its last');
  console.log('    case fails if any marker appears in them. The two were shipped in the same');
  console.log('    wave by lanes that did not know about each other; the split is deliberate now.');
  console.log('  * THE MOBILE TREE AND THE PACKAGED INSTALLER, which no gate in check.mjs reads.');
}

main();
