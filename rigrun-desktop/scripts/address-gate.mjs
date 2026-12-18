// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-205 -- the class of defect where a GREEN PROBE is the failure
 * mode.
 *
 * WHY THIS EXISTS
 * ===============
 * The renderer derived the rolling-memory alias port by writing
 * `u.port = '8096'` instead of reading the `rolling_alias` field the server
 * reports. When something else on the machine holds 8096 the Go bind fails, the
 * server keeps running and reports `bound: false` -- and the client's probe of
 * the derived URL SUCCEEDS, against the stranger's listener. Status went 'ok',
 * no banner fired, and `getChatCompletionsBase()` POSTed the user's
 * conversation there.
 *
 * internal/server/server.go states the hazard at the bind site, verbatim:
 * "a client that probes it may reach a different backend". The server
 * documented it and the client did it anyway.
 *
 * P3-307 fixed two instances (lib/api.ts, use-backend-status.ts). P0-205 swept
 * the rest and found three more: a literal `http://localhost:8787/health` in
 * the status card's browser branch, an inverted environment ternary in
 * useSendMessage that handed every BROWSER the Electron default, and the last
 * surviving `parsed.port = '8096'` in the main process's CSP builder.
 *
 * WHY NO ORDINARY GATE CATCHES THIS
 * =================================
 * EVERY SIGNAL IS GREEN. A probe that succeeds against the wrong process
 * reports success; a CSP built for the wrong port fails closed into a console
 * nobody reads. There is no failing signal to assert on, so the assertion has
 * to be about the EXPRESSION rather than about an outcome.
 *
 * wiring-gate.mjs RULE 8 is the closest existing rule and its own header
 * describes this exact defect -- but it proves a bridge field is READ
 * SOMEWHERE, not that no arithmetic derivation remains. That is precisely how
 * `window.ts:194` survived P3-307: main-process code consumes no IPC field, so
 * RULE 8 is structurally blind to it.
 *
 * WHAT THIS GATE DELIBERATELY DOES NOT COVER
 * ==========================================
 * The coverage statement is worth more than the coverage.
 *
 *   - It does not prove a reported field is READ. `rolling_alias.port` could be
 *     read into a variable and then ignored and this gate would be happy.
 *     wiring-gate RULE 8 is the rule for that, and the two are complementary in
 *     the same way P3-307's gate and its render test were.
 *   - It does not understand indirection. A literal assembled from two halves,
 *     or read from a constant in another file, passes. It catches the SPELLING,
 *     which is how all five known instances were written.
 *   - It does not police non-loopback absolute URLs. `https://ollama.com/...`
 *     is a vendor address with no server-reported counterpart, and
 *     `https://rigrun.example.com:4443` is placeholder copy. Neither is the
 *     defect class.
 *   - It does not scan comments. Every one of these sites is documented in
 *     prose that necessarily spells the address out; a gate that flagged its
 *     own explanation would be turned off within a day.
 *   - It does not scan tests, e2e specs, or build/QA tooling. A test harness
 *     naming an explicit port is doing its job -- p0-161-packaged-smoke.mjs
 *     REFUSES to run on 8787, which required saying 8787.
 *   - It does not scan the Go server or the Dart client. Those are the
 *     reporting side and a separate tree respectively.
 *
 * RULES
 * =====
 *   RULE 1 (FAILS THE BUILD) -- no absolute loopback origin literal in shipped
 *     source. `http://localhost:8787`, `ws://127.0.0.1:8096` and friends.
 *     Template forms naming a resolved constant (`http://localhost:${PORT}`)
 *     are fine: they follow when the value moves.
 *
 *   RULE 2 (FAILS THE BUILD) -- no numeric-literal port assigned onto a parsed
 *     URL. `u.port = '8096'` is the signature expression of this whole ledger
 *     entry. `u.port = String(getRollingAliasPort())` is the fix.
 *
 *   RULE 3 (FAILS THE BUILD) -- the exemption registry may only SHRINK. A
 *     registered site whose text is no longer present is a stale exemption and
 *     fails, so the list cannot quietly accumulate.
 *
 * EXEMPTIONS
 * ==========
 * An exemption needs an entry in ALLOWED below with a stated reason. Silencing
 * this gate therefore shows up in a diff as an edit to the gate itself, which
 * is the point.
 *
 * EXIT CODES
 * ==========
 *   0  clean
 *   1  the code is wrong
 *   2  could not check (a scan root is missing, or a file could not be read)
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTextBounded, oversizeError } from './lib/file-census.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_ONLY = process.argv.includes('--report');

/**
 * Shipped source. Not scripts/, not tools/, not tests, not e2e -- see the
 * coverage statement above.
 */
const SCAN_ROOTS = [
  'src',
  'apps/desktop/src',
  'electron/main',
  'electron/preload',
  'packages/network/src',
  'packages/shared/src',
  'packages/auth/src',
  'packages/chat-engine/src',
];

const SKIP_DIR = /(^|[\\/])(node_modules|__tests__|__mocks__|e2e|generated|\.next|dist|out)([\\/]|$)/;
const SKIP_FILE = /\.(test|spec|stories)\.[tj]sx?$/;
const SCAN_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs']);

/**
 * The sites allowed to spell an address out, each with the reason.
 *
 * `text` must appear in the file after comment-stripping, or RULE 3 fails the
 * run: an exemption that no longer describes anything is a licence nobody is
 * using and it must not stay.
 */
const ALLOWED = [
  {
    file: 'apps/desktop/src/lib/api.ts',
    text: "export const DEFAULT_BACKEND_URL = 'http://localhost:8787'",
    why:
      'THE one literal. P3-316(3) exported it precisely so every other renderer ' +
      'site reads it instead of respelling it, and P0-61 gates it to Electron, ' +
      'where this process spawned the backend. Every other renderer site is ' +
      'expected to import this, which is why it is the only renderer entry here.',
  },
  {
    file: 'src/app/onboarding.tsx',
    text: "const ELECTRON_DEFAULT_BACKEND_URL = 'http://localhost:8787'",
    why:
      'The second source tree. src/ and apps/desktop/src/ are separate roots ' +
      'with no import path between them, so onboarding cannot reach api.ts\'s ' +
      'constant; the duplication is documented at the site. THIS IS A DEBT ' +
      'ENTRY, not an endorsement -- collapsing the two trees removes it.',
  },
  {
    file: 'electron/main/backend-process.ts',
    text: "backendEnv.RIGRUN_BACKEND_URL = 'http://127.0.0.1:11434'",
    why:
      'An INPUT handed to the Go server, not a claim about what answered. The ' +
      'server searches from here and then REPORTS what it adopted as ' +
      'chat_backend.base_url. Supplying a starting point is the opposite of ' +
      'the defect, which is ignoring the answer.',
  },
  {
    file: 'electron/main/ollama-manager.ts',
    text: "export const DEFAULT_OLLAMA_API = 'http://127.0.0.1:11434'",
    why:
      'NARROWED at Wave 45 -- the defect this exemption described is FIXED. It ' +
      'used to read: this does not consult chat_backend.base_url, so on a machine ' +
      'where Ollama already runs elsewhere the lifecycle manager and the router ' +
      'disagree about which engine is "the" engine. P0-213 closed that: ' +
      '`getEngineEndpoint()` now follows /health, then OLLAMA_HOST, and reaches ' +
      'this constant ONLY as the last resort -- where it is labelled ' +
      '`assumed-local` and rendered as an assumption rather than a fact. The ' +
      'address is still literal, which is why the entry survives at all; what it ' +
      'no longer is, is a guess competing with a known answer. The rename from ' +
      'OLLAMA_API to DEFAULT_OLLAMA_API is the fix wearing its own name, and the ' +
      'gate caught the stale entry because the exempted TEXT stopped matching -- ' +
      'which is the registry working exactly as designed.',
  },
  {
    file: 'apps/desktop/src/lib/demo-data.ts',
    text: 'HEALTHCHECK --interval=30s CMD wget -qO- http://localhost:3000/health || exit 1',
    why:
      'DISPLAY CONTENT, not a request target. A Dockerfile inside a fenced code ' +
      'block in a canned demo transcript -- the app renders it as text and ' +
      'never resolves it. Registered rather than pattern-excluded because an ' +
      '"inside a template literal" exclusion would also excuse a real fetch ' +
      'built from one, which is the larger hazard.',
  },
];

// ---------------------------------------------------------------------------

/**
 * Remove comments and JSX text, keeping string and template literals.
 *
 * Written by hand rather than with a regex because a regex that strips `//`
 * cannot tell a comment from the middle of `http://localhost`, which is the
 * single most likely way this gate could report a defect that is not there.
 */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let quote = null; // "'", '"', '`'
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (quote) {
      if (c === '\\') {
        out += c + (d ?? '');
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      out += c;
      i++;
      continue;
    }
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && d === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** RULE 1: an absolute loopback origin with a NUMERIC port. */
const LOOPBACK_ORIGIN = /\b(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}/g;

/**
 * RULE 2: a numeric port written onto a parsed URL.
 *
 * `.port = '8096'`, `.port = 8096`, `.port = "8096"`. The fix shape --
 * `.port = String(getRollingAliasPort())` -- does not match, because the whole
 * question is whether the number came from somewhere that can move.
 */
const LITERAL_PORT_ASSIGN = /\.port\s*=\s*['"`]?\d{2,5}['"`]?\s*;/g;

function walk(dir, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    throw Object.assign(new Error(`cannot read ${dir}: ${e.message}`), { unchecked: true });
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIR.test(full)) continue;
      walk(full, acc);
      continue;
    }
    if (!SCAN_EXT.has(path.extname(e.name))) continue;
    if (SKIP_FILE.test(e.name)) continue;
    if (SKIP_DIR.test(full)) continue;
    acc.push(full);
  }
}

function rel(p) {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

// --- collect -----------------------------------------------------------------

let files = [];
try {
  for (const r of SCAN_ROOTS) {
    const abs = path.join(ROOT, r);
    if (!fs.existsSync(abs)) {
      console.error(`address-gate: scan root missing: ${r}`);
      process.exit(2);
    }
    walk(abs, files);
  }
} catch (e) {
  console.error(`address-gate: ${e.message}`);
  process.exit(2);
}

/** rel path -> stripped source, for the files we read. */
const stripped = new Map();
// FINISH.md P3-362 — a file over the read bound is NAMED and the gate exits 2.
// Reading one unbounded aborts the whole run with `RangeError: Invalid string
// length`, which names nothing and reads as the gate being broken.
const oversized = [];
for (const f of files) {
  try {
    const { text, bytes } = readTextBounded(f);
    if (text === null) {
      oversized.push({ rel: rel(f), bytes });
      continue;
    }
    stripped.set(rel(f), stripComments(text));
  } catch (e) {
    console.error(`address-gate: cannot read ${rel(f)}: ${e.message}`);
    process.exit(2);
  }
}
{
  const err = oversizeError('address-gate', oversized);
  if (err) {
    console.error(err);
    process.exit(2);
  }
}

// --- RULE 3: the registry may only shrink ------------------------------------

const staleExemptions = [];
for (const a of ALLOWED) {
  const src = stripped.get(a.file);
  if (src === undefined) {
    staleExemptions.push({ ...a, reason: 'file is not in the scanned set' });
    continue;
  }
  if (!src.includes(a.text)) {
    staleExemptions.push({ ...a, reason: 'the exempted text is no longer present' });
  }
}

// --- RULES 1 and 2 -----------------------------------------------------------

/** Is this match covered by an exemption for this file? */
function isAllowed(file, line) {
  return ALLOWED.some((a) => a.file === file && a.text.includes(line.trim().replace(/;$/, '')));
}

const findings = [];
for (const [file, src] of stripped) {
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const [rule, re] of [
      ['RULE 1 absolute loopback origin', LOOPBACK_ORIGIN],
      ['RULE 2 numeric port written onto a URL', LITERAL_PORT_ASSIGN],
    ]) {
      re.lastIndex = 0;
      const m = re.exec(line);
      if (!m) continue;
      if (isAllowed(file, line)) continue;
      findings.push({ file, line: i + 1, rule, text: line.trim(), match: m[0] });
    }
  }
}

// --- report ------------------------------------------------------------------

const failed = (findings.length > 0 || staleExemptions.length > 0) && !REPORT_ONLY;

if (findings.length > 0) {
  console.error('');
  console.error(`address-gate: ${findings.length} finding(s) — an address the server also reports, computed in shipped code.`);
  console.error('');
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line}`);
    console.error(`    ${f.rule}`);
    console.error(`    ${f.text}`);
    console.error('');
  }
  console.error('  Ways out, in order of preference:');
  console.error('    1. READ THE REPORTED VALUE. GET /health carries rolling_alias.{port,bound}');
  console.error('       and chat_backend.base_url; the boot gate carries the bound port. In the');
  console.error('       renderer use getBackendUrl() / getRollingAliasPort() from lib/api.ts; in');
  console.error('       the main process use getBackendBaseUrl() / getRollingAliasPort() from');
  console.error('       electron/main/constants.ts.');
  console.error('    2. GO RELATIVE. In the browser the honest base is SAME_ORIGIN, and a');
  console.error('       relative path cannot be wrong about someone else\'s ports.');
  console.error('    3. NAME A RESOLVED CONSTANT. `http://localhost:${DEFAULT_BACKEND_PORT}`');
  console.error('       follows when the value moves; a digit does not.');
  console.error('    4. REGISTER IT in ALLOWED at the top of this file, with the reason. That');
  console.error('       edit is visible in the diff, which is the whole design.');
}

if (staleExemptions.length > 0) {
  console.error('');
  console.error(`address-gate: ${staleExemptions.length} STALE exemption(s) — the registry may only shrink.`);
  for (const s of staleExemptions) {
    console.error(`  ${s.file}: ${s.reason}`);
    console.error(`    text: ${s.text}`);
  }
  console.error('');
  console.error('  Delete the entry. An exemption nobody is using is a licence left lying around.');
}

if (!failed && findings.length === 0 && staleExemptions.length === 0) {
  console.log(
    `address-gate: clean — ${stripped.size} shipped source files, ` +
      `${ALLOWED.length} registered exemption(s), 0 computed addresses.`,
  );
  // A number nobody is shown is a number nobody shrinks.
  console.log(`address-gate: registered exemptions (measured, not enforced):`);
  for (const a of ALLOWED) console.log(`  - ${a.file}`);
  printCoverageNote('address-gate', [
    'WHETHER A REPORTED ADDRESS IS EVER READ. This proves no address is RE-DERIVED, not that the\n'
      + 'one field carrying it reaches anything.',
    'ANY INDIRECTION. It is spelling-only: an address assembled from parts, or read from config at\n'
      + 'run time, is invisible.',
    'COMMENTS, TESTS, e2e, BUILD AND QA TOOLING, THE GO SERVER, AND THE DART CLIENT.',
    'THE REGISTERED EXEMPTIONS LISTED ABOVE. They are measured, not enforced.',
  ]);
}

process.exit(failed ? 1 : 0);
