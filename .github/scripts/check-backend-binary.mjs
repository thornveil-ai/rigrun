#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
//
// RELEASE GATE 2 of 2 — the bundled Go backend.
//
// electron-builder.yml copies rigrun-desktop/resources/backend/ into the
// installer as `resources/backend`. In a FRESH CHECKOUT that directory contains
// only .gitkeep and README.txt (verified: `git ls-files resources/backend/`
// returns exactly those two). The Go server is a build product, never committed.
//
// So any release lane that does not build the backend first still packages
// successfully and still uploads a ~160MB installer — one whose bundled server
// is a 12-byte .gitkeep. The app then falls back to "external backend" mode and
// every fresh user gets a chat window wired to nothing. That failure mode is
// worse than a red build, because it looks like a green one.
//
// rigrun-desktop's own `npm run dist:win` already runs `check:backend`
// (scripts/check-backend.mjs) which tests existence only, and accepts EITHER
// filename on ANY platform. This gate is stricter, because a release is the one
// build nobody gets to redo:
//
//   1. the filename must match the target platform exactly — electron's
//      backend-process.ts resolves `rigrun-server${ext}` with a
//      platform-specific ext, so a unix-named binary in a Windows package is
//      unreachable at runtime;
//   2. the file must carry the right executable magic for that platform, so a
//      README, a text stub or a wrong-GOOS binary cannot pass;
//   3. the file must be plausibly large (>= 5 MB; real builds are ~20 MB).
//
// Usage: node .github/scripts/check-backend-binary.mjs [win|mac|linux]
//   platform defaults to $TARGET_PLATFORM, then the host platform.

import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const backendDir = join(repoRoot, 'rigrun-desktop', 'resources', 'backend');

const MIN_BYTES = 5 * 1024 * 1024;

function fail(msg) {
  console.error(`\n[check:backend-binary] FATAL: ${msg}\n`);
  let listing = '(directory does not exist)';
  try {
    const entries = readdirSync(backendDir);
    listing = entries.length
      ? entries
          .map((f) => `      ${f}  ${statSync(join(backendDir, f)).size} bytes`)
          .join('\n')
      : '      (empty)';
  } catch {
    /* keep placeholder */
  }
  console.error(`  Contents of ${backendDir}:\n${listing}\n`);
  console.error(
    '  Fix: run the backend build for this platform before packaging —\n' +
      '    npm run build:backend:win | build:backend:mac | build:backend:linux\n' +
      '  (from rigrun-desktop/). The installer MUST bundle the Go server.\n'
  );
  process.exit(1);
}

// ----------------------------------------------------------- resolve platform
const hostMap = { win32: 'win', darwin: 'mac', linux: 'linux' };
const platform = (process.argv[2] || process.env.TARGET_PLATFORM || hostMap[process.platform] || '')
  .toLowerCase()
  .trim();

if (!['win', 'mac', 'linux'].includes(platform)) {
  fail(`unknown target platform "${platform}". Expected one of: win, mac, linux.`);
}

const expectedName = platform === 'win' ? 'rigrun-server.exe' : 'rigrun-server';
const binPath = join(backendDir, expectedName);

// --------------------------------------------------------------- 1. existence
if (!existsSync(binPath)) {
  fail(
    `no backend binary at ${binPath}.\n` +
      `  A fresh checkout ships only .gitkeep + README.txt here; the Go server is\n` +
      `  a build product. Packaging now would publish an installer with no server.`
  );
}

// -------------------------------------------------------------------- 2. size
const { size } = statSync(binPath);
if (size < MIN_BYTES) {
  fail(
    `${expectedName} is only ${size} bytes (expected >= ${MIN_BYTES}).\n` +
      `  That is not a compiled Go server — it is a stub, a placeholder or a\n` +
      `  truncated download.`
  );
}

// ------------------------------------------------------------------- 3. magic
const head = Buffer.alloc(4);
const fd = readFileSync(binPath, { flag: 'r' }).subarray(0, 4);
head.set(fd);

const magic = {
  // PE/COFF (Windows) — "MZ"
  win: (b) => b[0] === 0x4d && b[1] === 0x5a,
  // ELF (Linux) — 0x7F 'E' 'L' 'F'
  linux: (b) => b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46,
  // Mach-O (macOS) — 32/64-bit, either endianness, or a universal "fat" binary
  mac: (b) => {
    const be = b.readUInt32BE(0);
    return (
      be === 0xfeedface ||
      be === 0xfeedfacf ||
      be === 0xcefaedfe ||
      be === 0xcffaedfe ||
      be === 0xcafebabe ||
      be === 0xbebafeca
    );
  },
};

const expectedMagic = { win: 'PE/COFF "MZ"', linux: 'ELF', mac: 'Mach-O' }[platform];

if (!magic[platform](head)) {
  fail(
    `${expectedName} is not a ${expectedMagic} executable.\n` +
      `  First 4 bytes: ${[...head].map((b) => b.toString(16).padStart(2, '0')).join(' ')}\n` +
      `  This is the wrong GOOS, a text file, or a shell wrapper. The bundled\n` +
      `  server must be a native executable for the platform being packaged.`
  );
}

// --------------------------------------------------------------- 4. provenance
const sha256 = createHash('sha256').update(readFileSync(binPath)).digest('hex');

console.log(
  `[check:backend-binary] OK — ${expectedName} for ${platform}\n` +
    `    path    ${binPath}\n` +
    `    size    ${(size / 1024 / 1024).toFixed(1)} MB (${size} bytes)\n` +
    `    format  ${expectedMagic}\n` +
    `    sha256  ${sha256}`
);
