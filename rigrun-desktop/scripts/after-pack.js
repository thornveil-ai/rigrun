// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// electron-builder `afterPack` hook. Verifies THIRD_PARTY_NOTICES.txt is
// PHYSICALLY PRESENT in the packaged output, byte-identical to what
// scripts/before-pack.js generated moments earlier.
//
// ---------------------------------------------------------------------------
// WHY THIS EXISTS SEPARATELY FROM THE CONFIG CHECK (FINISH.md P0-121)
// ---------------------------------------------------------------------------
// generate-third-party-notices.mjs already asserts that electron-builder.yml has
// an `extraFiles` entry for the notices file. That is a check on the CONFIG, and
// a config check answers "were we asking for the right thing", not "did we get
// it". Those are different questions and release.yml already learned the
// difference the hard way for the backend binary:
//
//   .github/workflows/release.yml:503
//     "...electron-builder actually copied it in. They are different failures:
//      a wrong `extraResources` filter in electron-builder.yml passes gate 2..."
//
// Same shape here. An `extraFiles` entry can be present and still not produce a
// file -- wrong relative root, a `to:` that lands somewhere unexpected, a
// platform where extraFiles resolves differently. The only way to know is to
// look in the directory electron-builder just wrote.
//
// ---------------------------------------------------------------------------
// WHY IT CHECKS TWO PATHS AND NAMES BOTH ON FAILURE
// ---------------------------------------------------------------------------
// extraFiles lands at the app root on Windows and Linux, and inside Contents/ on
// macOS. Nothing in this repository has ever run the macOS packaging leg
// (FINISH.md P5-7), so rather than hardcode a guess for a platform that has
// never been exercised, this accepts either location and, when neither exists,
// prints both paths it looked at. A hook that says "not found" without saying
// where it looked is a hook someone disables.

/* eslint-disable @typescript-eslint/no-require-imports --
 * electron-builder loads hook files through app-builder-lib's resolveFunction.
 * Every other hook in this repo (scripts/notarize.js, scripts/before-pack.js) is
 * CommonJS; keeping this one CommonJS keeps the loading path identical to the
 * one already proven on the release runner.
 */
const fs = require('node:fs');
const path = require('node:path');

const OUT_NAME = 'THIRD_PARTY_NOTICES.txt';

// ---------------------------------------------------------------------------
// FINISH.md P3-241(a) / P3-243 — two more ARTEFACT checks, on the same reasoning
// as the notices check below: electron-builder.yml is a statement of intent, and
// this hook is the only place that reads what was actually written.
//
// Both run on every pack regardless of entry point, which is the property that
// matters, because .github/workflows/release.yml:372 packages with a bare
//     npx electron-builder --"$TARGET" --publish never
// and never executes dist:win. Every npm-script guard is invisible to the lane
// that builds what users download. afterPack has no such escape hatch.
// ---------------------------------------------------------------------------

const PAYLOAD_MANIFEST = path.join(__dirname, 'backend-payload.json');

// P3-243. Packages proven build-time-only and excluded by the `files:` block in
// electron-builder.yml. Named again HERE because an exclusion glob that silently
// stops matching — a renamed package, a hoisting change, an edit to `files:` —
// hands back 214 MB of dead weight with no symptom other than a slower cold
// start, which nobody attributes to packaging.
//
// The justification for each sits in electron-builder.yml beside the globs. The
// short version: the renderer is a STATIC EXPORT served by Electron's own app://
// handler, so no Next.js runtime or build toolchain can execute.
const FORBIDDEN_ASAR_PREFIXES = [
  'node_modules/next/',
  'node_modules/@next/',
  'node_modules/@img/',
  'node_modules/caniuse-lite/',
];

// Uncompressed sum of every file in app.asar. A BUDGET, not a measurement to be
// updated whenever it trips: it is the floor under the P0-165 cold start
// (Electron reads and validates the archive header at launch) and the reason the
// NSIS installer is the size it is. If a legitimate change needs more room,
// raise it DELIBERATELY in the same commit that adds the weight, with the
// reason. Do not nudge it up to make a red build green.
const ASAR_BUDGET_MB = Number(process.env.RIGRUN_ASAR_BUDGET_MB || 100);

function readAsarHeader(asarPath) {
  // @electron/asar is a devDependency, and electron-builder already depends on
  // it — but resolve from the desktop package root rather than assuming a
  // particular hoisting layout.
  const { createRequire } = require('node:module');
  const req = createRequire(path.join(__dirname, '..', 'package.json'));
  const asar = req('@electron/asar');
  return asar.getRawHeader(asarPath);
}

function walkAsar(node, segs, onFile) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const next = segs.concat(name);
    if (child.files) walkAsar(child, next, onFile);
    else onFile(next.join('/'), child.size || 0);
  }
}

// extraResources lands under resources/ on win+linux and Contents/Resources/ on
// mac. Nothing in this repo has ever run the macOS leg (FINISH.md P5-7), so
// accept either and name both when neither is there.
function resourcesRoot(appOutDir) {
  const roots = [path.join(appOutDir, 'resources'), path.join(appOutDir, 'Contents', 'Resources')];
  const hit = roots.find((p) => fs.existsSync(p));
  if (!hit) {
    throw new Error(
      '[after-pack] no resources directory in the packed output. Looked at:\n' +
        roots.map((p) => `    ${p}`).join('\n')
    );
  }
  return hit;
}

// FINISH.md P3-243. THE CHECK THAT MAKES TRIMMING THE ASAR SAFE.
//
// Excluding a package from `files:` is a one-line edit whose failure mode is a
// packaged app that dies at startup with MODULE_NOT_FOUND — on a user's machine,
// after install, with no stack anyone sees. Unit tests do not catch it, because
// they run against node_modules on a dev box where every package is present.
//
// The property that actually needs to hold is narrow and checkable: every
// package the MAIN PROCESS requires must be inside the archive that shipped.
// Electron main is compiled by plain tsc (package.json: `tsc -p
// electron/tsconfig.json`), NOT bundled — so its `require()` calls survive into
// dist-electron verbatim and resolve against node_modules at runtime. That is
// what makes this enumerable at all, and it is why this check reads the PACKED
// dist-electron rather than the source tree.
//
// Scope, stated rather than implied: this resolves STATIC string-literal
// requires. A computed require (`require(someVar)`) cannot be resolved by
// reading, and is reported — not passed over — so the gate says when it has gone
// partly blind instead of returning a green tick it has not earned.
const BUILTIN = new Set([
  ...require('node:module').builtinModules,
  'electron',
]);

function asarFileList(asarPath) {
  const { createRequire } = require('node:module');
  const req = createRequire(path.join(__dirname, '..', 'package.json'));
  return { asar: req('@electron/asar'), list: req('@electron/asar').listPackage(asarPath) };
}

function verifyMainProcessRequires(appOutDir) {
  const resRoot = resourcesRoot(appOutDir);
  const asarPath = path.join(resRoot, 'app.asar');
  const { asar, list } = asarFileList(asarPath);

  const BS = String.fromCharCode(92);
  const norm = (p) => p.split(BS).join('/').replace(/^\//, '');
  const entries = list.map(norm);
  const present = new Set(entries);

  // listPackage returns archive-native paths (backslash-separated, leading
  // separator). `present` above is normalised for comparison, but extractFile
  // wants the ORIGINAL form, so keep both and look the original up by index.
  // extractFile splits on path.sep and rejects a leading separator, so the usable
  // form is the raw entry with its leading separator stripped -- verified against
  // this archive rather than assumed, because all four obvious spellings but one
  // return "was not found in this archive".
  const rawByNorm = new Map();
  const dropLeadingSep = (p) => (p.charCodeAt(0) === 92 || p.charAt(0) === '/' ? p.slice(1) : p);
  list.forEach((raw, i2) => rawByNorm.set(entries[i2], dropLeadingSep(raw)));

  const mainFiles = entries.filter((p) => p.startsWith('dist-electron/') && p.endsWith('.js'));
  if (mainFiles.length === 0) {
    throw new Error(
      '[after-pack] no dist-electron/**/*.js inside app.asar, so the main process require\n' +
        '  graph could not be checked. package.json `main` points into dist-electron, so an\n' +
        '  archive without it would not start at all. Refusing to pass.'
    );
  }

  // require('x') / require("x") with a string literal.
  const REQ = /require\(\s*(['"])([^'"]+)\1\s*\)/g;
  // A require whose argument is not a plain string literal.
  const DYNAMIC = /require\(\s*[^'")\s]/g;

  const missing = new Map();
  const dynamic = [];
  let checked = 0;

  for (const rel of mainFiles) {
    let src;
    try {
      src = asar.extractFile(asarPath, rawByNorm.get(rel) || rel).toString('utf8');
    } catch (err) {
      throw new Error(`[after-pack] could not read ${rel} from app.asar: ${err.message}`);
    }

    DYNAMIC.lastIndex = 0;
    if (DYNAMIC.test(src)) dynamic.push(rel);

    REQ.lastIndex = 0;
    let m;
    while ((m = REQ.exec(src)) !== null) {
      const spec = m[2];
      if (spec.startsWith('.') || spec.startsWith('/')) continue; // relative, inside the asar
      if (spec.startsWith('node:')) continue;
      const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
      if (BUILTIN.has(pkg)) continue;
      checked++;
      if (!present.has(`node_modules/${pkg}/package.json`)) {
        if (!missing.has(pkg)) missing.set(pkg, new Set());
        missing.get(pkg).add(rel);
      }
    }
  }

  if (missing.size) {
    const lines = [...missing.entries()]
      .map(([pkg, files]) => `    ${pkg}  required by ${[...files].slice(0, 3).join(', ')}`)
      .join('\n');
    throw new Error(
      '[after-pack] THE PACKAGED MAIN PROCESS REQUIRES PACKAGES THAT ARE NOT IN app.asar:\n' +
        `${lines}\n\n` +
        '  This app would install cleanly and then fail at startup with MODULE_NOT_FOUND,\n' +
        '  on the user machine, after download. Almost certainly an over-broad exclusion in\n' +
        "  electron-builder.yml's `files:` block — check what was last added there.\n\n" +
        '  Do NOT relax this check to get a green build. It is the only thing standing\n' +
        '  between a packaging optimisation and a product that does not launch.'
    );
  }

  const note = dynamic.length
    ? `, ${dynamic.length} file(s) also use a computed require() which cannot be resolved ` +
      `statically (${dynamic.slice(0, 2).join(', ')})`
    : '';
  console.log(
    `[after-pack] main-process requires ok: ${checked} external require(s) across ` +
      `${mainFiles.length} packed file(s), all resolvable inside app.asar${note}`
  );
}

// FINISH.md P3-241(a). Every file the Go server reads from beside its own
// executable has to be physically in resources/backend/, byte-identical to source.
function verifyBackendPayload(appOutDir) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(PAYLOAD_MANIFEST, 'utf8'));
  } catch (err) {
    throw new Error(
      `[after-pack] could not read ${PAYLOAD_MANIFEST}: ${err.message}\n` +
        '  That manifest lists the runtime files the backend resolves against its own\n' +
        '  executable. Unreadable means unverified, and unverified is not "probably fine".'
    );
  }
  const files = Array.isArray(manifest.files) ? manifest.files : null;
  if (!files) {
    throw new Error(`[after-pack] ${PAYLOAD_MANIFEST} has no \`files\` array.`);
  }
  if (files.length === 0) {
    throw new Error(
      `[after-pack] ${PAYLOAD_MANIFEST} lists zero files.\n` +
        '  It had one when this check was written (the evaluator prompt corpus). An empty\n' +
        '  manifest makes this hook vacuous, so it is refused rather than passed.'
    );
  }

  const resRoot = resourcesRoot(appOutDir);

  for (const f of files) {
    const packed = path.join(resRoot, f.packedPath);
    const source = path.join(__dirname, '..', f.sourcePath);
    if (!fs.existsSync(packed)) {
      throw new Error(
        `[after-pack] MISSING RUNTIME PAYLOAD: ${f.packedPath}\n` +
          `    expected at: ${packed}\n` +
          `    source:      ${source}\n` +
          `    why it matters: ${f.why}\n\n` +
          '  This is FINISH.md P3-241(a). The failure mode is NOT a crash — the backend\n' +
          '  logs a single warning and disables the feature, so the installer builds,\n' +
          '  installs and runs while the capability is dead for every user who downloads\n' +
          '  it. Check that the extraResources entry in electron-builder.yml really\n' +
          '  targets this path.'
      );
    }
    if (fs.existsSync(source)) {
      const want = fs.readFileSync(source);
      const got = fs.readFileSync(packed);
      if (!want.equals(got)) {
        throw new Error(
          `[after-pack] ${f.packedPath} in the packed output does not match its source.\n` +
            `    source: ${source} (${want.length} bytes)\n` +
            `    packed: ${packed} (${got.length} bytes)`
        );
      }
    }
    console.log(`[after-pack] backend payload verified: ${f.packedPath}`);
  }
}

// ---------------------------------------------------------------------------
// FINISH.md P0-158. THE BUNDLED GO SERVER, CHECKED IN THE ARTEFACT.
//
// The binary was guarded in two places, and neither of them is the pack:
//
//   package.json  dist:win -> `npm run check:backend`  (scripts/check-backend.mjs)
//   release.yml   `node .github/scripts/check-backend-binary.mjs "$TARGET"`
//                 plus a post-pack `find release/win-unpacked/resources/backend`
//
// The first is an npm script, so a bare `npx electron-builder` skips it -- which
// is the P0-158 class exactly. The second is a workflow step, so it covers the
// release lane and nothing else. Between them, `npx electron-builder --win` on a
// fresh checkout produces a ~160MB installer whose resources/backend is EMPTY
// (the Go server is a build product; a fresh checkout has only .gitkeep and
// README.txt there, and the extraResources filter excludes both) -- and exits 0.
//
// The app does not crash on that installer. backend-process.ts finds no bundled
// server and falls through to "external backend" mode, so every fresh user gets
// a chat window wired to nothing. A failure that looks like a success is the one
// worth spending a hook on.
//
// So the same assertions live here, where no entry point can miss them, and on
// the PACKED tree rather than the build input -- the distinction release.yml
// already records for this exact file: a wrong extraResources filter passes the
// pre-pack gate and still ships an empty resources/backend.
const BACKEND_MIN_BYTES = 5 * 1024 * 1024;

// Executable magic, per platform. A README, a text stub, a shell wrapper or a
// wrong-GOOS build all fail here; existence alone does not.
const BACKEND_MAGIC = {
  win32: { label: 'PE/COFF "MZ"', ok: (b) => b[0] === 0x4d && b[1] === 0x5a },
  linux: {
    label: 'ELF',
    ok: (b) => b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46,
  },
  darwin: {
    label: 'Mach-O (thin or universal)',
    ok: (b) => {
      const be = b.readUInt32BE(0);
      return (
        be === 0xfeedface ||
        be === 0xfeedfacf ||
        be === 0xcefaedfe ||
        be === 0xcffaedfe ||
        be === 0xcafebabe || // universal, which is what release.yml's `lipo` produces
        be === 0xbebafeca
      );
    },
  },
};

function verifyBackendBinary(appOutDir, electronPlatformName) {
  const platform = electronPlatformName || process.platform;
  const spec = BACKEND_MAGIC[platform];
  if (!spec) {
    // Not "probably fine". An unrecognised platform means this check proved
    // nothing, and a hook that proves nothing must not report success.
    throw new Error(
      `[after-pack] unknown electronPlatformName "${platform}", so the bundled backend\n` +
        '  could not be checked for the right executable format. Add it to BACKEND_MAGIC\n' +
        '  in this file rather than letting the pack through unverified.'
    );
  }

  const name = platform === 'win32' ? 'rigrun-server.exe' : 'rigrun-server';
  const packed = path.join(resourcesRoot(appOutDir), 'backend', name);

  if (!fs.existsSync(packed)) {
    let listing = '(no resources/backend directory in the packed output)';
    try {
      const dir = path.join(resourcesRoot(appOutDir), 'backend');
      const items = fs.readdirSync(dir);
      listing = items.length
        ? items.map((f) => `      ${f}  ${fs.statSync(path.join(dir, f)).size} bytes`).join('\n')
        : '      (empty)';
    } catch {
      /* keep the placeholder */
    }
    throw new Error(
      `[after-pack] THE PACKAGED APP HAS NO BACKEND: ${name} is not in resources/backend.\n` +
        `    expected at: ${packed}\n` +
        `    what is there:\n${listing}\n\n` +
        '  This installer would download, install and launch, and every user would get a\n' +
        '  chat window wired to nothing -- backend-process.ts finds no bundled server and\n' +
        '  silently falls back to external-backend mode.\n\n' +
        '  Fix: build the server before packaging.\n' +
        '    npm run build:backend:win | build:backend:mac | build:backend:linux\n' +
        '  (`npm run dist:win` already does this; a bare `npx electron-builder` does not,\n' +
        '  which is FINISH.md P0-158 and the reason this check is a hook and not a script.)'
    );
  }

  const { size } = fs.statSync(packed);
  if (size < BACKEND_MIN_BYTES) {
    throw new Error(
      `[after-pack] the packaged ${name} is only ${size} bytes (floor ${BACKEND_MIN_BYTES}).\n` +
        `    ${packed}\n` +
        '  A real build is ~20-26 MB. This is a stub, a placeholder, a truncated copy or a\n' +
        '  developer README that slipped past the extraResources filter.'
    );
  }

  const head = fs.readFileSync(packed).subarray(0, 4);
  if (!spec.ok(head)) {
    throw new Error(
      `[after-pack] the packaged ${name} is not a ${spec.label} executable.\n` +
        `    ${packed}\n` +
        `    first 4 bytes: ${[...head].map((b) => b.toString(16).padStart(2, '0')).join(' ')}\n` +
        '  Wrong GOOS, a text file, or a wrapper script. electron/main/backend-process.ts\n' +
        `  spawns this path directly, so on ${platform} it has to be native.`
    );
  }

  console.log(
    `[after-pack] bundled backend verified: resources/backend/${name} ` +
      `(${(size / 1024 / 1024).toFixed(1)} MB, ${spec.label})`
  );
}

// ---------------------------------------------------------------------------
// FINISH.md P0-158. THE RENDERER, CHECKED IN THE ARTEFACT.
//
// Same class, other half of the app. `npm run build` (next build + the SPA
// fallback) writes `out/`, and electron-builder's `files:` block copies it into
// app.asar. release.yml runs that step; `npx electron-builder` on its own does
// not, and neither did any hook -- so a pack over a checkout with no `out/`
// succeeds and produces an app whose window loads app://localhost/index.html
// against a directory that is not in the archive.
//
// electron/main/index.ts:125 resolves the protocol root as
//   path.resolve(app.getAppPath(), 'out')
// and electron/main/window.ts:412 loads
//   app://localhost/index.html
// so `out/index.html` inside app.asar is the exact byte the product needs. The
// symptom without it is a window that opens and stays blank, which reads as a
// hang rather than as a packaging fault.
//
// verifyMainProcessRequires() below already refuses a pack with no
// dist-electron/**/*.js, so the MAIN process half of this was covered. The
// renderer half was not.
function verifyRenderer(appOutDir) {
  const asarPath = path.join(resourcesRoot(appOutDir), 'app.asar');
  const { list } = asarFileList(asarPath);
  const BS = String.fromCharCode(92);
  const entries = list.map((e) => e.split(BS).join('/').replace(/^\//, ''));

  const ENTRY = 'out/index.html';
  if (!entries.includes(ENTRY)) {
    const outCount = entries.filter((e) => e.startsWith('out/')).length;
    throw new Error(
      `[after-pack] THE PACKAGED APP HAS NO RENDERER ENTRY POINT: ${ENTRY} is not in app.asar.\n` +
        `    ${asarPath}\n` +
        `    entries under out/: ${outCount}\n\n` +
        '  electron/main/window.ts loads app://localhost/index.html, and\n' +
        "  electron/main/index.ts resolves that protocol against app.getAppPath() + '/out'.\n" +
        '  Without this file the window opens and stays blank forever, which every user\n' +
        '  reads as a hang rather than as a missing build step.\n\n' +
        '  Fix: run `npm run build` before packaging. `npm run dist:win` does; a bare\n' +
        '  `npx electron-builder` does not (FINISH.md P0-158).'
    );
  }

  const chunks = entries.filter((e) => e.startsWith('out/_next/static/')).length;
  if (chunks === 0) {
    throw new Error(
      `[after-pack] ${ENTRY} is in app.asar but out/_next/static/ is empty.\n` +
        '  The static export inlines the framework runtime into those chunks; an index.html\n' +
        '  without them renders nothing. This is a half-copied or stale `out/`.'
    );
  }

  console.log(`[after-pack] renderer verified in app.asar: ${ENTRY} + ${chunks} static asset(s)`);
}

// ---------------------------------------------------------------------------
// FINISH.md P0-166. PACKAGES WITH A KNOWN, UNFIXED CVE MAY NOT REACH THE BOX.
//
// `xlsx@0.18.5` (SheetJS) carries CVE-2023-30533 -- prototype pollution
// reachable from `XLSX.read()` -- and CVE-2024-22363. There is no fixed
// release on npm. It shipped TWICE: once as node_modules/xlsx inside app.asar,
// and once as a 411 KB webpack chunk in out/_next/static/chunks/, because the
// renderer parsed spreadsheet uploads in-process. P0-166 moved that parse to
// the Go backend and removed the dependency.
//
// WHAT THIS IS, IN ONE SENTENCE (FINISH.md P0-200)
//
// A HAND-TYPED DENYLIST OF ONE PACKAGE. Not an advisory feed, not a scanner,
// not a replacement for `npm audit`. It answers exactly one question -- "is a
// package somebody wrote down here present in the shipped artefact" -- and it
// answers it in the two places such a package can hide.
//
// This paragraph exists because the 35 lines under it argue, correctly, that
// `npm audit` is insufficient, and a reader finished that argument believing
// something had REPLACED npm audit. What replaced it is a list of one. Every
// CVE not on this list -- every advisory in the npm database, every transitive
// in package-lock.json, every dependency added next week -- is invisible here
// and this hook still prints a tick. There is no `npm audit` step anywhere in
// .github/workflows/, so nothing else is looking either.
//
// Keeping it a manual list is a deliberate trade, not an oversight: an
// advisory feed needs the network, and a pack hook that reaches the network
// makes an air-gapped or offline release impossible and turns somebody else's
// rate limiter into a failed build. The cost of that trade is that the list
// rots silently, so:
//
//   - every entry carries `reviewed`, an ISO date, and the pass message prints
//     the oldest one. A log line that says "last reviewed 2026-08-25" is the
//     only thing standing between this and a list nobody has looked at;
//   - a degenerate list -- empty, or an entry with no advisories or no bundle
//     markers -- is refused below rather than passing vacuously. An entry that
//     cannot fire is worse than no entry, because it reads as coverage.
//
// WHAT IT DOES THAT npm audit GENUINELY CANNOT
//
// The BUNDLE SCAN, and that part is not duplicated anywhere. `npm audit` reads
// package-lock.json. It cannot see that `next build` already inlined a parser
// into out/_next/static/chunks/ before the dependency was removed, and
// electron-builder copies out/ verbatim without looking inside it. A clean
// package.json, a clean node_modules and a dirty 411 KB chunk is not a
// contradiction -- it is what P0-166 actually found.
//
// WHY THIS IS A PACK HOOK AND NOT AN npm SCRIPT
//
// The same reason the backend-binary check is (P0-158, above):
// .github/workflows/release.yml:372 packages with a bare
//     npx electron-builder --"$TARGET" --publish never
// and never runs dist:win. Every npm-script guard is invisible to the lane
// that builds what users download. `npm audit` is in that category. afterPack
// is not: electron-builder runs it on every pack, from every entry point.
//
// WHY IT CHECKS TWO PLACES
//
// Removing the line from package.json stops electron-builder copying the
// package, but the RENDERER BUNDLE is a separate artefact: `next build` has
// already inlined whatever the source imported into out/_next/static/chunks/,
// and electron-builder copies out/ verbatim without looking inside it. So a
// stale `out/` ships the vulnerable parser with a clean package.json and a
// clean node_modules. Both are checked, and the message says which one fired.
//
// WHY IT REFUSES RATHER THAN WARNS WHEN IT CANNOT LOOK
//
// Three outcomes, not two: clean, dirty, and could-not-check. If there are no
// renderer chunks to read, this hook proved nothing about the bundle, and a
// hook that proves nothing must not print a tick. verifyRenderer() already
// fails a pack with no out/_next/static, so in practice the two agree -- but
// this one says so in its own voice rather than relying on the neighbour.
// ---------------------------------------------------------------------------
const CVE_DENYLIST = [
  {
    pkg: 'xlsx',
    // The date a human last checked whether this entry is still right: still
    // no fixed release on npm, still not a dependency, still worth the scan.
    // Printed on every pass so the log says how old the answer is.
    reviewed: '2026-08-25',
    advisories: ['CVE-2023-30533', 'CVE-2024-22363'],
    why:
      'prototype pollution reachable from XLSX.read() on an untrusted file; no fixed\n' +
      '    release exists on npm. P0-166 moved .xlsx preview to go-server/internal/files\n' +
      '    (archive/zip + encoding/xml), so nothing in this app needs it.',
    // String literals that survive minification: `SheetJS` appears in the
    // library's own banner and error text, `sheet_to_html` is a key on
    // XLSX.utils. Terser does not rename object keys or string contents by
    // default. Any ONE of them is enough to fail -- this errs toward failing.
    bundleMarkers: ['SheetJS', 'sheet_to_html'],
    // Pulled in only by xlsx. Listed so that a reappearance of the subtree is
    // reported by name instead of being read as an unrelated package.
    transitives: ['codepage', 'cfb', 'ssf', 'adler-32', 'crc-32', 'wmf', 'word', 'frac'],
  },
];

/**
 * P0-200. A list that cannot fire is worse than no list, because it reads as
 * coverage. Checked before the archive is opened so the message is about the
 * list rather than about the build.
 */
function assertDenylistCanFire() {
  if (CVE_DENYLIST.length === 0) {
    throw new Error(
      '[after-pack] CVE_DENYLIST IS EMPTY.\n' +
        '  An empty denylist passes every artefact, which is indistinguishable in the\n' +
        '  log from a clean one. If the last entry was genuinely retired, delete this\n' +
        '  check and say so in the same commit -- do not leave a gate that cannot fire.',
    );
  }
  for (const e of CVE_DENYLIST) {
    const broken = [];
    if (!e.pkg) broken.push('pkg');
    if (!Array.isArray(e.advisories) || e.advisories.length === 0) broken.push('advisories');
    if (!Array.isArray(e.bundleMarkers) || e.bundleMarkers.length === 0) broken.push('bundleMarkers');
    if (!Array.isArray(e.transitives)) broken.push('transitives');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.reviewed ?? '')) broken.push('reviewed (YYYY-MM-DD)');
    if (broken.length) {
      throw new Error(
        `[after-pack] CVE_DENYLIST entry ${JSON.stringify(e.pkg ?? '(unnamed)')} is missing: ` +
          `${broken.join(', ')}.\n` +
          '  An entry with no bundleMarkers cannot detect a stale renderer chunk, which is\n' +
          '  the half of this check that `npm audit` cannot do at all. An entry with no\n' +
          '  review date is a claim with no age on it.',
      );
    }
  }
}

function verifyNoVulnerableDependencies(appOutDir) {
  assertDenylistCanFire();
  const asarPath = path.join(resourcesRoot(appOutDir), 'app.asar');
  const { asar, list } = asarFileList(asarPath);

  // listPackage returns archive-native paths: backslash-separated, with a
  // leading separator. A previous scan of this archive reported node_modules/xlsx
  // ABSENT while it was present at 24 entries, because it matched forward
  // slashes against backslash paths. Normalise for comparison, keep the raw
  // form for extractFile, exactly as verifyMainProcessRequires does.
  const BS = String.fromCharCode(92);
  const entries = list.map((e) => e.split(BS).join('/').replace(/^\//, ''));
  const present = new Set(entries);
  const rawByNorm = new Map();
  const dropLeadingSep = (p) => (p.charCodeAt(0) === 92 || p.charAt(0) === '/' ? p.slice(1) : p);
  list.forEach((raw, i) => rawByNorm.set(entries[i], dropLeadingSep(raw)));

  const failures = [];

  // (a) The package itself, inside the archive.
  for (const entry of CVE_DENYLIST) {
    const manifest = `node_modules/${entry.pkg}/package.json`;
    if (present.has(manifest)) {
      const count = entries.filter((e) => e.startsWith(`node_modules/${entry.pkg}/`)).length;
      failures.push(
        `  node_modules/${entry.pkg}/ is in app.asar (${count} entries)\n` +
          `    ${entry.advisories.join(', ')}\n` +
          `    ${entry.why}`,
      );
    }
    const strays = entry.transitives.filter((d) => present.has(`node_modules/${d}/package.json`));
    if (strays.length && !present.has(manifest)) {
      failures.push(
        `  ${entry.pkg} is gone but its private subtree is not: ${strays.join(', ')}\n` +
          `    Nothing else in this app depends on these. Their presence means the\n` +
          `    dependency tree was not recomputed, so the removal is not real yet.`,
      );
    }
  }

  // (b) The renderer bundle, which is a separate artefact from node_modules.
  const chunks = entries.filter((e) => e.startsWith('out/') && e.endsWith('.js'));
  if (chunks.length === 0) {
    throw new Error(
      '[after-pack] no out/**/*.js inside app.asar, so the RENDERER BUNDLE could not be\n' +
        '  scanned for packages with known unfixed CVEs. This check proved nothing about\n' +
        '  the half of the app that runs user-supplied file content, and it is not\n' +
        '  allowed to report a clean result it did not earn (FINISH.md P0-166).',
    );
  }

  let scannedBytes = 0;
  for (const rel of chunks) {
    let src;
    try {
      src = asar.extractFile(asarPath, rawByNorm.get(rel) || rel).toString('utf8');
    } catch (err) {
      throw new Error(
        `[after-pack] could not read ${rel} from app.asar: ${err.message}\n` +
          '  Unread is not clean.',
      );
    }
    scannedBytes += src.length;
    for (const entry of CVE_DENYLIST) {
      const hit = entry.bundleMarkers.find((m) => src.includes(m));
      if (hit) {
        failures.push(
          `  ${rel} contains ${entry.pkg} (matched ${JSON.stringify(hit)})\n` +
            `    ${entry.advisories.join(', ')}\n` +
            `    ${entry.why}\n` +
            '    package.json can be clean and this can still be dirty: `next build`\n' +
            '    already inlined the import into this chunk, and electron-builder copies\n' +
            '    out/ without looking inside it. Rebuild the renderer (`npm run build`).',
        );
      }
    }
  }

  if (failures.length) {
    throw new Error(
      '[after-pack] A PACKAGE WITH A KNOWN, UNFIXED CVE IS IN THE SHIPPED ARTEFACT:\n\n' +
        failures.join('\n\n') +
        '\n\n' +
        '  Do NOT relax this check or remove the entry from CVE_DENYLIST to get a green\n' +
        '  build. The whole point of the list is that it outlives the person who added\n' +
        '  it. If a fixed release genuinely exists, upgrade and say so in the same\n' +
        '  commit that changes the list.',
    );
  }

  // P0-200. The message says what was checked AND what was not, because the
  // previous one ("CVE denylist ok") read as an advisory scan to everybody who
  // saw it. The oldest review date is the staleness of the whole list.
  const oldestReview = CVE_DENYLIST.map((e) => e.reviewed).sort()[0];
  console.log(
    `[after-pack] CVE denylist ok: ${CVE_DENYLIST.length} hand-maintained entry/entries ` +
      `(${CVE_DENYLIST.map((e) => e.pkg).join(', ')}; oldest review ${oldestReview}) ` +
      `absent from node_modules and from ${chunks.length} renderer chunk(s) ` +
      `(${(scannedBytes / 1024 / 1024).toFixed(1)} MB scanned). ` +
      'NOT an advisory scan: any CVE not named in CVE_DENYLIST is unchecked here ' +
      'and unchecked in CI (there is no `npm audit` step).',
  );
}

// FINISH.md P3-241(b). RigRun's OWN licence text must be in the installed tree.
//
// Before this, release/win-unpacked/ held exactly two licence files, both put
// there by Electron: LICENSE.electron.txt and LICENSES.chromium.html. The AGPL
// text the product is distributed under was not in the installed tree, and
// neither was the written source offer in NOTICE.
//
// `nsis.license: LICENSE` does not cover this. That is the installer's
// click-through EULA — shown once during install, never written to disk.
//
// Checked HERE, against the packed directory, because that is the only place the
// answer is a fact. Each entry names the electron-builder.yml extraFiles line it
// verifies, so a failure points at the config that produced it.
const REQUIRED_LICENCE_FILES = [
  { packed: 'LICENSE.txt', source: 'LICENSE', from: 'extraFiles: LICENSE' },
  { packed: 'NOTICE.txt', source: '../NOTICE', from: 'extraFiles: ../NOTICE' },
];

function verifyLicenceFiles(appOutDir) {
  for (const f of REQUIRED_LICENCE_FILES) {
    // Same two-location tolerance as the notices check: app root on win/linux,
    // Contents/ on mac (FINISH.md P5-7 — the macOS leg has never been run here).
    const candidates = [path.join(appOutDir, f.packed), path.join(appOutDir, 'Contents', f.packed)];
    const hit = candidates.find((p) => fs.existsSync(p));
    if (!hit) {
      throw new Error(
        `[after-pack] ${f.packed} is NOT in the packaged output.\n` +
          '  Looked at:\n' +
          candidates.map((p) => `    ${p}`).join('\n') +
          `\n  It should have been placed by ${f.from} in electron-builder.yml.\n\n` +
          '  RigRun is distributed under AGPL-3.0-or-later. An installed tree carrying\n' +
          "  Electron's and Chromium's licences but not the product's own is the defect\n" +
          '  P3-241(b) exists to close.'
      );
    }
    const source = path.join(__dirname, '..', f.source);
    if (fs.existsSync(source)) {
      const want = fs.readFileSync(source);
      const got = fs.readFileSync(hit);
      if (!want.equals(got)) {
        throw new Error(
          `[after-pack] ${f.packed} in the packed output does not match ${source}.\n` +
            `    source: ${want.length} bytes\n` +
            `    packed: ${got.length} bytes\n` +
            '  A truncated or rewritten licence is not a lesser version of the real one.'
        );
      }
    }
    console.log(`[after-pack] licence text verified in packaged output: ${f.packed}`);
  }
}

// The asar must not carry the Next.js build toolchain, and must fit its budget.
function verifyAsar(appOutDir) {
  const resRoot = resourcesRoot(appOutDir);
  const asarPath = path.join(resRoot, 'app.asar');
  if (!fs.existsSync(asarPath)) {
    // asar packing can legitimately be disabled (`asar: false`), which produces
    // app/ instead. Say so rather than silently passing.
    throw new Error(
      '[after-pack] no app.asar in the packed output, so its contents and size could not\n' +
        `  be checked. Looked for: ${asarPath}\n` +
        '  If asar packing was turned off deliberately, this hook needs to walk the\n' +
        '  unpacked app/ directory instead. It is not allowed to simply pass.'
    );
  }

  let header;
  try {
    header = readAsarHeader(asarPath);
  } catch (err) {
    throw new Error(
      `[after-pack] could not read the app.asar header: ${err.message}\n` +
        `  ${asarPath}\n` +
        '  Unread is not clean.'
    );
  }

  let totalBytes = 0;
  let entries = 0;
  const offenders = new Map();
  walkAsar(header.header, [], (p, size) => {
    entries++;
    totalBytes += size;
    for (const bad of FORBIDDEN_ASAR_PREFIXES) {
      if (p.startsWith(bad)) offenders.set(bad, (offenders.get(bad) || 0) + size);
    }
  });

  const mb = (b) => (b / 1024 / 1024).toFixed(2);

  if (offenders.size) {
    const lines = [...offenders.entries()].map(([k, v]) => `    ${k}  ${mb(v)} MB`).join('\n');
    throw new Error(
      '[after-pack] BUILD-TIME PACKAGES ARE IN app.asar:\n' +
        `${lines}\n\n` +
        '  electron-builder.yml `files:` excludes these because none of them can execute\n' +
        '  in a packaged build. next.config.mjs sets `output: export`, so the renderer is\n' +
        '  a static export served by the app:// protocol handler in\n' +
        '  electron/main/index.ts, and electron main is compiled by plain tsc — its\n' +
        '  requires are therefore visible, and they are only electron, electron-log,\n' +
        '  electron-store and electron-updater.\n\n' +
        '  Their reappearance means an exclusion glob stopped matching. Fix the glob; do\n' +
        '  not delete this check.'
    );
  }

  if (totalBytes > ASAR_BUDGET_MB * 1024 * 1024) {
    throw new Error(
      `[after-pack] app.asar is over budget: ${mb(totalBytes)} MB across ${entries} entries,\n` +
        `  budget ${ASAR_BUDGET_MB} MB (uncompressed sum of file sizes).\n\n` +
        '  The asar is the floor under the P0-165 cold start — Electron reads and\n' +
        '  validates the archive header on every launch, and NSIS decompresses the whole\n' +
        '  thing on install. Find what was added. If the weight is genuinely required,\n' +
        '  raise ASAR_BUDGET_MB in this file in the SAME commit, with the reason.'
    );
  }

  console.log(
    `[after-pack] app.asar ok: ${mb(totalBytes)} MB / ${ASAR_BUDGET_MB} MB budget, ` +
      `${entries} entries, no build-time packages`
  );
}

async function afterPack(context) {
  const appOutDir = context && context.appOutDir;
  if (!appOutDir) {
    throw new Error(
      '[after-pack] electron-builder gave no appOutDir, so the packaged output cannot be\n' +
        '  inspected. Refusing to report the licence notices as shipped when nothing\n' +
        '  looked for them.'
    );
  }

  const source = path.join(__dirname, '..', OUT_NAME);
  if (!fs.existsSync(source)) {
    throw new Error(
      `[after-pack] ${OUT_NAME} is not in rigrun-desktop/, so the beforePack hook did not\n` +
        '  generate it and this build has no third-party attribution to ship.\n' +
        '  Check that electron-builder.yml still sets beforePack: scripts/before-pack.js'
    );
  }

  const candidates = [
    path.join(appOutDir, OUT_NAME), // win, linux
    path.join(appOutDir, 'Contents', OUT_NAME), // mac
  ];
  const hit = candidates.find((p) => fs.existsSync(p));

  if (!hit) {
    throw new Error(
      `[after-pack] ${OUT_NAME} is NOT in the packaged output.\n` +
        '  electron-builder.yml has the extraFiles entry, but no file arrived. Looked at:\n' +
        candidates.map((p) => `    ${p}`).join('\n') +
        '\n  This installer would redistribute several hundred third-party packages while\n' +
        '  carrying none of their licences, which is the exact defect P0-121 fixed.'
    );
  }

  const want = fs.readFileSync(source);
  const got = fs.readFileSync(hit);
  if (!want.equals(got)) {
    throw new Error(
      `[after-pack] ${OUT_NAME} in the packaged output does not match the generated file.\n` +
        `    generated: ${source}  (${want.length} bytes)\n` +
        `    packaged:  ${hit}  (${got.length} bytes)\n` +
        '  Something rewrote or truncated it between generation and packaging. A partial\n' +
        '  attribution file is not a lesser version of a complete one; it is a claim that\n' +
        '  the missing entries are not in the box.'
    );
  }

  console.log(`[after-pack] ${OUT_NAME} verified in packaged output: ${hit} (${got.length} bytes)`);

  // FINISH.md P3-241(b): RigRun's own AGPL text and source offer are installed.
  verifyLicenceFiles(appOutDir);

  // FINISH.md P3-241(a): the backend's exe-relative runtime payload really landed.
  verifyBackendPayload(appOutDir);

  // FINISH.md P3-243: the asar carries no build-time toolchain and fits its budget.
  verifyAsar(appOutDir);

  // FINISH.md P3-243: and the trim did not remove anything main actually requires.
  verifyMainProcessRequires(appOutDir);

  // FINISH.md P0-158: and both halves of the product itself are in the box.
  verifyBackendBinary(appOutDir, context && context.electronPlatformName);
  verifyRenderer(appOutDir);

  // FINISH.md P0-166: and neither half carries a package with a known unfixed CVE.
  // Runs AFTER verifyRenderer so that "no renderer in the archive" is reported as
  // the missing renderer it is, rather than as an unscannable bundle.
  verifyNoVulnerableDependencies(appOutDir);
}

exports.default = afterPack;
// Exported for scripts/__tests__/after-pack-cve-gate.test.ts, which builds a
// synthetic app.asar and runs this against it. A gate whose only exercise is a
// real pack is a gate nobody can test cheaply, and packaged builds on this
// project are serialised.
exports.verifyNoVulnerableDependencies = verifyNoVulnerableDependencies;
exports.CVE_DENYLIST = CVE_DENYLIST;

