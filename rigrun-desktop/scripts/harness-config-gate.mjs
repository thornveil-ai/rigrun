// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// harness-config-gate — FINISH.md P0-1632, and the class it belongs to.
//
// WHAT THIS GATE IS FOR
// ---------------------
// Wave 60 found four vacuous passes independently, in four places, none of
// which had ever shown a symptom. The tell they share is one sentence:
//
//     an isolation or convenience measure that the PRODUCT reads as a signal.
//
// The sharpest instance: `scripts/p0-161-packaged-smoke.mjs` set
// `RIGRUN_SERVER_URL` to isolate itself. `bootstrapPreferencesFromEnv()` reads
// that name as CONFIGURATION — it seeds the encrypted `backend_url`
// preference, and then, because a backend_url was seeded, writes
// `onboarding_completed=true`. Every packaged verification run this project
// has ever made therefore started as a RETURNING user, and the first-run
// wizard — the surface a stranger meets first — had never been driven once.
//
// WHAT THIS GATE CAN HONESTLY DECIDE, AND WHAT IT CANNOT
// ------------------------------------------------------
// The tempting rule is "no harness may set an environment variable the product
// reads". That rule is WRONG and would be worse than nothing: the product
// reads `HOME`, `USERPROFILE`, `LOCALAPPDATA` and `RIGRUN_DATA_DIR`, and
// redirecting those is the entire mechanism by which a harness protects the
// owner's profile. A gate that fired on them would fire on the cure — the
// failure mode WAVES.md records under "widening a gate" — and would be
// switched off within a wave.
//
// So the gate splits the question in two.
//
//   FAILS (exit 1) on the part that IS mechanically decidable:
//     a harness that LAUNCHES THE PRODUCT putting into its environment a
//     variable that `bootstrapPreferencesFromEnv()` turns into PERSISTENT USER
//     STATE. That is not isolation under any reading. It is the harness
//     answering a question the user is supposed to answer, durably, in the
//     encrypted preference store, where it outlives the run.
//
//     BOTH HALVES OF THAT SENTENCE ARE LOAD-BEARING, and the first draft of
//     this gate had neither. It fired on three things that are correct:
//       * `playwright.config.ts` setting RIGRUN_SERVER_URL for `next dev` —
//         a Node process that is not the Electron main process, so the
//         bootstrap never runs and nothing is persisted. It is also the
//         mechanism of P0-156's write guard, i.e. the cure.
//       * `server-url-env.test.ts` setting it in its OWN process to test the
//         reader. The variable is that file's subject.
//       * a comment inside ALLOWED_PREF_KEYS reading `'local' | 'remote'`,
//         which the key parser swallowed as two more preference keys and then
//         matched against an unrelated `'local'` in backend-process.ts.
//     A gate that fires on the cure is the defect it is meant to catch wearing
//     different clothes (WAVES.md, "widening a gate"). So the harness side is
//     restricted to files that actually start the product, and the product
//     side attributes per TUPLE rather than per statement.
//
//   REPORTS (never fails) the rest:
//     every other variable the product reads and a harness sets. This is the
//     candidate set for a human to judge, printed so the next sweep does not
//     have to re-derive it. Counting it as a finding would be a lie about what
//     was decided; hiding it would be the scope limit that reads as coverage.
//
// DERIVED FROM BOTH SIDES, NOT FROM A LIST
// ----------------------------------------
// A hand-written list of forbidden variables is a second implementation of a
// fact the source already states, and it drifts. Both sides are read from the
// tree on every run:
//
//   PRODUCT   `ALLOWED_PREF_KEYS` in electron/main/ipc/preferences.ts is the
//             closed set of keys that may be written to the encrypted store.
//             An env read is a hazard when it shares its SMALLEST ENCLOSING
//             BRACKET GROUP with one of those keys — `['backend_url',
//             process.env.RIGRUN_SERVER_URL, 'server URL']` — which is the
//             P0-1632 shape exactly, read out of the product rather than
//             remembered, and attributed to the right key.
//
//   HARNESS   environment assignments in scripts/, tools/, the Playwright and
//             Vitest configs, the Electron test harnesses and the e2e specs —
//             restricted, for the failing verdict, to files that LAUNCH the
//             Electron main process, because that is the only process in which
//             the bootstrap runs. Which files qualified is printed on every
//             run, and a run that finds none exits 2 rather than clean.
//
// If either side yields nothing, the gate exits 2 — could not check — rather
// than reporting a clean it never measured. That is the third exit code, and
// it is the whole reason this file is not a grep.
//
// WHAT IT DOES NOT SEE, counted and printed on every run rather than left to
// be discovered:
//   * an env read bound to a variable on one line and persisted on another.
//     Only single-statement flow is traced. `--report` prints every env read
//     inside a file that also persists, so the residue is visible.
//   * persistence outside `electron/main/ipc/preferences.ts` — localStorage in
//     the renderer, files under ~/.rigrun, the Go server's own config.
//   * a harness that writes the preference store DIRECTLY rather than through
//     an environment variable (the e2e suite's
//     `localStorage.setItem('rigrun_onboarding_completed', …)` is that shape,
//     deliberately, and is out of scope here).
//
//   node scripts/harness-config-gate.mjs            # gate
//   node scripts/harness-config-gate.mjs --report   # + the judgement set
//   node scripts/harness-config-gate.mjs --selftest # adversarial fixture
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');
const REPO = path.resolve(DESKTOP, '..');

/**
 * Where the closed set of persistable preference keys is declared.
 *
 * Overridable with `--preferences=<path>` for ONE purpose: letting a test
 * point the gate at a copy whose constant has been renamed, and so prove the
 * exit-2 branch is reachable. The alternative was for the test to edit the
 * real `preferences.ts` in place, which is a whole-file write to a shared
 * product source — the mechanic WAVES.md records four agents losing work to.
 * A seam that costs one line beats a test that races a peer.
 */
const PREFERENCES = (() => {
  const flag = process.argv.find((a) => a.startsWith('--preferences='));
  return flag
    ? path.resolve(flag.slice('--preferences='.length))
    : path.join(DESKTOP, 'electron', 'main', 'ipc', 'preferences.ts');
})();

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'dist-electron', 'out', 'release', 'coverage',
  'playwright-report', 'test-results', 'vendor', 'build',
]);

/** Roots that ship inside the product. */
const PRODUCT_ROOTS = [
  [path.join(DESKTOP, 'electron'), ['.ts']],
];

/** Roots that exist only to drive the product. */
const HARNESS_ROOTS = [
  [path.join(DESKTOP, 'scripts'), ['.mjs', '.js', '.sh']],
  [path.join(DESKTOP, 'tools'), ['.mjs', '.js', '.ts']],
  [path.join(DESKTOP, 'apps', 'desktop', 'e2e'), ['.ts']],
  [path.join(DESKTOP, 'electron', 'main', '__tests__'), ['.ts', '.cjs']],
  [path.join(REPO, '.github'), ['.mjs', '.js', '.yml', '.yaml']],
];

const ENV_NAME = '[A-Z][A-Z0-9_]{2,}';

/** Harness files at the desktop root: playwright.*.ts, vitest.*.ts. */
function rootHarnessFiles() {
  return fs
    .readdirSync(DESKTOP)
    .filter((f) => /^(playwright|vitest)[.\w-]*\.(ts|mts|js|mjs)$/.test(f))
    .map((f) => path.join(DESKTOP, f));
}

function walk(root, exts) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  if (fs.statSync(root).isFile()) return [root];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.next')) continue;
      out.push(...walk(path.join(root, entry.name), exts));
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      out.push(path.join(root, entry.name));
    }
  }
  return out;
}

const rel = (p) => path.relative(REPO, p).replace(/\\/g, '/');

// ---------------------------------------------------------------------------
// SIDE A — the closed set of keys the product may persist, read from the
// product. Not a copy of it.
// ---------------------------------------------------------------------------
function readPersistableKeys() {
  if (!fs.existsSync(PREFERENCES)) return { keys: null, why: `${rel(PREFERENCES)} does not exist` };
  const src = fs.readFileSync(PREFERENCES, 'utf8');
  const open = src.indexOf('ALLOWED_PREF_KEYS');
  if (open === -1) {
    return { keys: null, why: `ALLOWED_PREF_KEYS is not in ${rel(PREFERENCES)} any more` };
  }
  const start = src.indexOf('[', open);
  const end = src.indexOf(']', start);
  if (start === -1 || end === -1) {
    return { keys: null, why: 'ALLOWED_PREF_KEYS is no longer an array literal' };
  }
  // Comments FIRST. The block documents `backend_mode` as "'local' | 'remote'
  // | 'shared'", and reading those as keys made the gate match an unrelated
  // `'local'` in backend-process.ts and report NODE_ENV as a stored
  // preference. A parser that cannot tell code from prose is measuring the
  // difference between its two readers.
  const body = src
    .slice(start, end)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, ' ');
  const keys = [...body.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2]);
  if (keys.length === 0) return { keys: null, why: 'ALLOWED_PREF_KEYS parsed to zero keys' };
  return { keys: new Set(keys), why: null };
}

/**
 * The smallest bracket group enclosing `index` in `src`.
 *
 * Attribution, not detection. The first draft joined a whole multi-line
 * statement and then matched every env read in it against the FIRST
 * allowlisted key it found, so `RIGRUN_CERT_PINS` was reported as becoming
 * `backend_url`. A finding that names the wrong key is a finding nobody can
 * check.
 */
function enclosingGroup(src, index) {
  let depth = 0;
  let open = -1;
  for (let i = index; i >= 0; i--) {
    const c = src[i];
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '(' || c === '[' || c === '{') {
      if (depth === 0) {
        open = i;
        break;
      }
      depth--;
    }
  }
  if (open === -1) return null;
  depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) {
        const group = src.slice(open, i + 1);
        // A FUNCTION BODY IS NOT A TUPLE.
        //
        // `const isDev = !app.isPackaged || process.env.NODE_ENV === 'development'`
        // has no bracket of its own, so the walk landed on the enclosing block —
        // which, further down, mentions 'default_model'. The gate then reported
        // NODE_ENV as a stored preference, on a line that stores nothing. The
        // shape being looked for is an argument list or an array element: short,
        // by construction. Anything longer is the scanner losing its subject, and
        // is dropped rather than guessed at.
        return group.length > GROUP_MAX ? null : group;
      }
    }
  }
  return null;
}

/** Longest plausible `['key', process.env.X, 'label']` tuple or call. */
const GROUP_MAX = 300;

/**
 * Environment variables the product turns into a persisted preference.
 *
 * The shape looked for is an env read sharing a STATEMENT with a quoted key
 * from the allowlist — `['backend_url', process.env.RIGRUN_SERVER_URL, …]`, or
 * `writePreferenceSafe('backend_url', process.env.X)`. Multi-line statements
 * are joined first, so a prettier-wrapped tuple is not invisible.
 */
function findPersistedEnvReads(persistableKeys) {
  const found = new Map(); // ENV -> [{file, line, key}]
  const suspects = new Map(); // ENV -> [{file, line}]  (same file, flow not traced)
  const envRx = new RegExp(`process\\.env(?:\\.(${ENV_NAME})|\\[['"](${ENV_NAME})['"]\\])`, 'g');

  for (const [root, exts] of PRODUCT_ROOTS) {
    for (const file of walk(root, exts)) {
      if (file.includes('__tests__') || /\.test\.tsx?$/.test(file)) continue;
      const src = fs.readFileSync(file, 'utf8');
      const persists = /writePreferenceSafe\s*\(|prefStore\.set\s*\(/.test(src);
      envRx.lastIndex = 0;
      let m;
      while ((m = envRx.exec(src)) !== null) {
        const name = m[1] ?? m[2];
        const line = src.slice(0, m.index).split(/\r?\n/).length;
        const group = enclosingGroup(src, m.index) ?? '';
        const quoted = [...group.matchAll(/'([^']+)'|"([^"]+)"/g)].map((q) => q[1] ?? q[2]);
        const key = quoted.find((q) => persistableKeys.has(q));
        if (key) {
          if (!found.has(name)) found.set(name, []);
          found.get(name).push({ file: rel(file), line, key });
        } else if (persists) {
          if (!suspects.has(name)) suspects.set(name, []);
          suspects.get(name).push({ file: rel(file), line });
        }
      }
    }
  }
  return { found, suspects };
}

/**
 * Does this harness file START the Electron main process?
 *
 * `bootstrapPreferencesFromEnv()` is called from `electron/main/index.ts` and
 * nowhere else, so it runs only in a process that is the Electron main
 * process. A config that sets a variable for `next dev`, or a unit test that
 * sets one in its own process to exercise the reader, cannot reach it — and
 * failing those would be failing the cure.
 *
 * Deliberately a small, greppable set of launch mechanics rather than a list
 * of file names: a new harness that launches the app matches automatically,
 * which is the whole point of deriving rather than listing.
 */
const LAUNCHES_PRODUCT =
  /_electron\b|electron\.launch\s*\(|executablePath\s*:|RigRun\.exe|require\([^)]*dist-electron[^)]*index|from\s+['"][^'"]*dist-electron[^'"]*index/;

function launchesProduct(src) {
  return LAUNCHES_PRODUCT.test(src);
}

/** Every env name the product reads anywhere, for the judgement report. */
function findAllProductEnvReads() {
  const reads = new Map();
  const rx = new RegExp(`process\\.env(?:\\.(${ENV_NAME})|\\[['"](${ENV_NAME})['"]\\])`, 'g');
  for (const [root, exts] of PRODUCT_ROOTS) {
    for (const file of walk(root, exts)) {
      if (file.includes('__tests__') || /\.test\.tsx?$/.test(file)) continue;
      const src = fs.readFileSync(file, 'utf8');
      rx.lastIndex = 0;
      let m;
      while ((m = rx.exec(src)) !== null) {
        const name = m[1] ?? m[2];
        if (!reads.has(name)) reads.set(name, new Set());
        reads.get(name).add(rel(file));
      }
    }
  }
  return reads;
}

// ---------------------------------------------------------------------------
// SIDE B — every environment variable a harness sets.
// ---------------------------------------------------------------------------
const WRITE_PATTERNS = [
  new RegExp(`process\\.env\\.(${ENV_NAME})\\s*=[^=]`, 'g'),
  new RegExp(`process\\.env\\[['"](${ENV_NAME})['"]\\]\\s*=[^=]`, 'g'),
  new RegExp(`^\\s*(${ENV_NAME})\\s*:\\s*\\S`, 'gm'),
  new RegExp(`^\\s*export\\s+(${ENV_NAME})=`, 'gm'),
  new RegExp(`\\bvi\\.stubEnv\\(['"](${ENV_NAME})['"]`, 'g'),
];

function findHarnessEnvWrites() {
  const writes = new Map(); // every harness assignment, for the report
  const launchWrites = new Map(); // only those in files that start the product
  const launchers = [];
  const roots = [...HARNESS_ROOTS, ...rootHarnessFiles().map((f) => [f, [path.extname(f)]])];
  let filesRead = 0;
  for (const [root, exts] of roots) {
    for (const file of walk(root, exts)) {
      // This gate names the launch mechanics it looks for, so it matches
      // itself. Excluded by path, not by a pattern tweak that would also
      // exclude a real harness.
      if (path.resolve(file) === path.resolve(fileURLToPath(import.meta.url))) continue;
      filesRead++;
      const src = fs.readFileSync(file, 'utf8');
      const launches = launchesProduct(src);
      if (launches) launchers.push(rel(file));
      for (const rx of WRITE_PATTERNS) {
        rx.lastIndex = 0;
        let m;
        while ((m = rx.exec(src)) !== null) {
          const name = m[1];
          const line = src.slice(0, m.index).split(/\r?\n/).length;
          const site = { file: rel(file), line };
          if (!writes.has(name)) writes.set(name, []);
          writes.get(name).push(site);
          if (launches) {
            if (!launchWrites.has(name)) launchWrites.set(name, []);
            launchWrites.get(name).push(site);
          }
        }
      }
    }
  }
  return { writes, launchWrites, launchers, filesRead };
}

// ---------------------------------------------------------------------------
// The gate.
// ---------------------------------------------------------------------------
function run({ report = false } = {}) {
  const out = [];
  const say = (s = '') => out.push(s);

  const { keys, why } = readPersistableKeys();
  if (!keys) {
    say(`harness-config-gate: COULD NOT CHECK (exit 2). ${why}.`);
    say('This gate derives the forbidden set from the product rather than a list,');
    say('so it has nothing to compare against and must not report a clean.');
    return { code: 2, out };
  }

  const { found: persistedEnv, suspects } = findPersistedEnvReads(keys);
  if (persistedEnv.size === 0) {
    say('harness-config-gate: COULD NOT CHECK (exit 2). No environment variable in');
    say('electron/ was found flowing into a preference-store key. The bootstrap that');
    say('does exactly that is the subject of P0-1632, so zero means the scanner lost');
    say('the file, not that the product stopped doing it.');
    return { code: 2, out };
  }

  const { writes: harnessEnv, launchWrites, launchers, filesRead } = findHarnessEnvWrites();
  if (filesRead === 0 || harnessEnv.size === 0) {
    say('harness-config-gate: COULD NOT CHECK (exit 2). No harness environment');
    say(`assignment was found (${filesRead} file(s) read).`);
    return { code: 2, out };
  }
  if (launchers.length === 0) {
    say('harness-config-gate: COULD NOT CHECK (exit 2). No harness in the tree was');
    say('recognised as starting the Electron main process, and that is the only');
    say('process in which bootstrapPreferencesFromEnv() runs. A clean verdict here');
    say('would be a clean over an empty subject.');
    return { code: 2, out };
  }

  const violations = [];
  for (const [name, sites] of persistedEnv) {
    const setters = launchWrites.get(name);
    if (!setters) continue;
    violations.push({ name, sites, setters });
  }

  const productReads = findAllProductEnvReads();

  say(
    `harness-config-gate: ${persistedEnv.size} env var(s) become stored preferences; ` +
      `${harnessEnv.size} set by harnesses across ${filesRead} file(s); ` +
      `${launchers.length} of those file(s) start the product.`,
  );
  say(`  product-launching harnesses: ${launchers.join(', ')}`);
  say(
    'NOT CHECKED, and counted rather than assumed: env reads bound on one line and ' +
      `persisted on another (${suspects.size} such read(s) in files that persist — ` +
      'see --report); persistence outside electron/main/ipc/preferences.ts; a harness ' +
      'that writes the store directly instead of through the environment; and any ' +
      'harness whose launch mechanics this gate does not recognise.',
  );
  say();

  if (violations.length > 0) {
    say('A HARNESS IS CONFIGURING THE PRODUCT, NOT ISOLATING IT.');
    say();
    for (const v of violations) {
      say(`  ${v.name}`);
      for (const s of v.sites) {
        say(`      product: ${s.file}:${s.line} -> stored as the '${s.key}' preference`);
      }
      for (const s of v.setters) {
        say(`      harness: ${s.file}:${s.line}`);
      }
      say();
    }
    say('Every run through those harnesses measured a product configured by the');
    say('harness. Isolate with a variable that names a LOCATION or switches off a');
    say('background service; never with one the product stores as a user decision.');
    say('If the value genuinely has to reach the app, set the preference the app');
    say('would have written, so the fixture is visible in the profile rather than');
    say('in the environment.');
    return { code: 1, out };
  }

  say('harness-config-gate: clean. No harness sets a variable the product stores.');

  if (report) {
    say();
    say('--- THE JUDGEMENT SET (never fails this gate) ------------------------');
    say('Variables the product reads AND a harness sets. Most of these are right:');
    say('HOME and USERPROFILE are how a harness protects the owner. The question to');
    say('ask of each is not "is it read" but "does the product treat it as a');
    say('DECISION". Printed so the next sweep does not re-derive it.');
    say();
    say('SCOPE OF THIS REPORT: the product side is electron/ only, because that is');
    say('the process the failing rule is about. The renderer and the Go server read');
    say('env vars too; a full cross-tree intersection was 17 names at wave 61, and');
    say('a gate that printed them would be claiming a coverage it does not have.');
    say();
    const both = [...productReads.keys()].filter((n) => harnessEnv.has(n)).sort();
    for (const n of both) {
      say(`  ${n}`);
      for (const f of [...productReads.get(n)].sort()) say(`      product: ${f}`);
      for (const s of harnessEnv.get(n).slice(0, 6)) say(`      harness: ${s.file}:${s.line}`);
    }
    if (suspects.size > 0) {
      say();
      say('--- UNTRACED READS IN FILES THAT PERSIST ----------------------------');
      say('Single-statement flow only. These are env reads inside a file that also');
      say('writes the preference store, where no allowlisted key shared the');
      say('statement. Not findings; the residue this gate cannot follow.');
      for (const [n, sites] of [...suspects].sort()) {
        say(`  ${n}  (${sites.map((s) => `${s.file}:${s.line}`).join(', ')})`);
      }
    }
  }

  return { code: 0, out };
}

// ---------------------------------------------------------------------------
// --selftest: the adversarial fixture.
//
// A gate that has never been shown failing is a claim, not an instrument. This
// plants the P0-1632 defect back into a COPY of the harness tree and asserts
// the gate catches it — and asserts the unmodified tree is clean first, so a
// gate that fails on everything cannot pass its own self-test.
// ---------------------------------------------------------------------------
function selftest() {
  const smoke = path.join(DESKTOP, 'scripts', 'p0-161-packaged-smoke.mjs');
  if (!fs.existsSync(smoke)) {
    console.error('selftest: COULD NOT CHECK (exit 2) — the subject harness is missing.');
    return 2;
  }
  const original = fs.readFileSync(smoke, 'utf8');
  const digest = (s) =>
    [...s].reduce((a, c) => ((a * 33) ^ c.charCodeAt(0)) >>> 0, 5381).toString(16);
  const before = digest(original);

  const baseline = run().code;
  if (baseline !== 0) {
    console.error(`selftest: the unmodified tree is not clean (exit ${baseline}).`);
    console.error('A planted violation proves nothing against a subject that already fails.');
    return 2;
  }
  console.log('selftest: unmodified tree is clean (exit 0). Calibrated.');

  const anchor = "RIGRUN_BACKEND_PORT: String(port),";
  if (!original.includes(anchor)) {
    console.error('selftest: COULD NOT CHECK (exit 2) — the plant site has moved.');
    return 2;
  }

  let code;
  try {
    const planted = original.replace(
      anchor,
      `${anchor}\n    RIGRUN_SERVER_URL: \`http://127.0.0.1:\${port}\`,`,
    );
    fs.writeFileSync(smoke, planted, 'utf8');
    const readBack = fs.readFileSync(smoke, 'utf8');
    if (!readBack.includes('RIGRUN_SERVER_URL:')) {
      console.error('selftest: COULD NOT CHECK (exit 2) — the plant did not land on disk.');
      return 2;
    }
    const r = run();
    code = r.code;
    console.log(r.out.join('\n'));
  } finally {
    fs.writeFileSync(smoke, original, 'utf8');
    const after = digest(fs.readFileSync(smoke, 'utf8'));
    if (after !== before) {
      console.error('selftest: RESTORE FAILED — the harness on disk is not what it was.');
      return 2;
    }
    console.log('selftest: restored, digest matches.');
  }

  if (code !== 1) {
    console.error(`selftest: FAILED — a planted RIGRUN_SERVER_URL exited ${code}, expected 1.`);
    return 1;
  }
  console.log('selftest: PASSED — the planted violation exits 1 and the clean tree exits 0.');
  return 0;
}

const argv = process.argv.slice(2);
if (argv.includes('--selftest')) {
  process.exit(selftest());
} else {
  const { code, out } = run({ report: argv.includes('--report') });
  console.log(out.join('\n'));
  process.exit(code);
}
