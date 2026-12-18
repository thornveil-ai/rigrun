#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LAUNCHER GATE — nothing that STARTS RigRun may start it unauthenticated,
// unless it is one named profile whose loopback bind is verified here.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P3-172)
// ---------------------------------------------------------------------------
// P0-112 removed `-no-auth` from the desktop: the app now provisions a local
// credential (rigrun-desktop/electron/main/local-credential.ts) instead of
// switching authentication off. Two launchers kept the old posture alive
// anyway:
//
//   go-server/start-rigrun.ps1:16    rigrun-server.exe -port 8787 -no-auth
//   go-server/docker-compose.local.yml:79
//                                    command: ["-port","8787","-no-auth"]
//
// The first was a stale dev launcher — it hardcoded D:\projects\rigrun\go-server,
// a path on no current machine — and was deleted. The second is a real
// single-user deployment profile and was kept.
//
// The shape worth encoding is the one the item names: a flag removed from the
// PRODUCT survives in the scripts that START the product, and a comment ties
// one to the other, so fixing either alone leaves a lie behind. Nothing in a Go
// test suite can see that, because the launchers are YAML and PowerShell.
//
// ---------------------------------------------------------------------------
// WHY THE ALLOWLIST HAS A CONDITION RATHER THAN A NAME
// ---------------------------------------------------------------------------
// docker-compose.local.yml sets RIGRUN_ALLOW_NOAUTH_NONLOCAL=1, which spends
// the server's own AC-3 guardrail — the one that FATALs on `-no-auth` with a
// non-loopback bind. Once that is overridden, the ONLY thing between an
// unauthenticated RigRun and the LAN is the host address in `ports:`.
//
// That address used to be "${RIGRUN_HOST_BIND:-127.0.0.1}", under a comment
// inviting the reader to override it. One environment variable published the
// unauthenticated API on every interface, with nothing left to refuse. So the
// allowlist entry is not "this file is fine"; it is "this file is fine WHILE
// every port it publishes is bound to a literal loopback address", and that is
// re-checked here on every release. An allowlist entry without a verified
// condition is just the bug with paperwork.
//
// Usage: node .github/scripts/check-no-auth-launchers.mjs

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// The ONE read bound for this repository's gates — FINISH.md P3-362.
import {
  readTextBounded,
  oversizeError,
} from '../../rigrun-desktop/scripts/lib/file-census.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Files whose JOB is to start a process. Documentation is deliberately not
// scanned: a runbook telling a developer to type `-no-auth` is a different
// problem from a file that does it for them, and conflating the two produces a
// gate people route around.
const LAUNCHER = /(^|[/\\])(docker-compose[^/\\]*\.ya?ml|Dockerfile[^/\\]*)$|\.(ps1|sh|cmd|bat|service)$/;

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'release', 'dist', 'out', 'build']);

// path -> why it is allowed to run unauthenticated, plus the condition that
// keeps it safe. Both are mandatory.
// EMPTY, and that is the point. `docker-compose.local.yml` was the sole entry;
// 33D's recommendation was acted on 2026-08-25 and the flag is gone from it, so
// this script's own end-of-run check demanded the exception be deleted before it
// drifted onto something else:
//
//   ALLOWED names go-server/docker-compose.local.yml, but it no longer passes
//   -no-auth. Good — now delete the exception, before it covers something else.
//
// Nothing in the tree starts RigRun unauthenticated. Keep it that way: a new
// entry here needs a `why` AND a machine-checked `condition`, and the burden is
// on the entry to prove it stays safe, not on a reader to notice it stopped.
const ALLOWED = new Map([]);

const failures = [];
const fail = (msg) => failures.push(msg);

/**
 * Strip whole-line comments. Every format scanned here uses `#`, and a
 * launcher that mentions `-no-auth` in prose — including the two files that
 * explain why it was removed — must not be reported as running it.
 */
function code(text) {
  return text
    .split(/\r?\n/)
    .map((line, i) => ({ n: i + 1, line }))
    .filter(({ line }) => !/^\s*#/.test(line));
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(full, out);
    else if (LAUNCHER.test(full)) out.push(full);
  }
  return out;
}

/**
 * Every `ports:` entry must bind a literal loopback host address.
 *
 * "127.0.0.1:8788:8787"           ok
 * "${RIGRUN_HOST_BIND:-127.0.0.1}:8788:8787"  NOT ok — one env var from the LAN
 * "8788:8787"                     NOT ok — docker publishes on 0.0.0.0
 */
// ZERO CALLERS ON PURPOSE, and it is registered as such rather than left to be
// rediscovered. ALLOWED is empty (see above), so nothing invokes this today. It
// is kept because it is the condition ANY future entry must satisfy — deleting
// it would mean the next person adding an exception writes a weaker check, or
// none. If Wave 37's zero-caller gate flags this, exempt it deliberately with a
// pointer to this comment; do not "fix" it by deleting the function or by
// inventing a caller.
function everyPublishedPortIsLiteralLoopback(rel, text) {
  const problems = [];
  let inPorts = false;
  for (const { n, line } of code(text)) {
    if (/^\s*ports:\s*$/.test(line)) {
      inPorts = true;
      continue;
    }
    if (inPorts) {
      const m = line.match(/^\s*-\s*["']?(.+?)["']?\s*$/);
      if (!m) {
        inPorts = false;
        continue;
      }
      const spec = m[1];
      const host = spec.slice(0, spec.indexOf(':'));
      if (host !== '127.0.0.1' && host !== '[::1]' && host !== 'localhost') {
        problems.push(
          `${rel}:${n} publishes "${spec}". This file runs the server with -no-auth and\n` +
            `      overrides the in-container AC-3 guardrail, so a literal loopback host\n` +
            `      address is the only thing left refusing the LAN. Hardcode 127.0.0.1.`
        );
      }
    }
  }
  return problems;
}

// ------------------------------------------------------------------------ run
const launchers = walk(repoRoot);
if (launchers.length === 0) {
  console.error(
    '[check:no-auth-launchers] FATAL: found no launcher files at all.\n' +
      '  Either the tree moved or this scanner is blind; a gate that inspects nothing\n' +
      '  must not report success.'
  );
  process.exit(1);
}

let offenders = 0;
for (const full of launchers) {
  const rel = relative(repoRoot, full).split(sep).join('/');
  // FINISH.md P3-362 — the bare `catch { continue }` this replaces was the
  // worst possible answer for THIS gate: a launcher it could not read is a
  // launcher whose `--no-auth` it did not see, and the run would still have
  // reported the tree clean. Unreadable is exit 2, and too-large is named.
  let text;
  try {
    const r = readTextBounded(full);
    if (r.text === null) {
      console.error(oversizeError('[check:no-auth-launchers]', [{ rel, bytes: r.bytes }]));
      process.exit(2);
    }
    text = r.text;
  } catch (err) {
    console.error(
      `[check:no-auth-launchers] COULD NOT CHECK: unreadable launcher ${rel}: ${err.message}\n`
      + '  A launcher this gate cannot read is not a launcher without --no-auth in it.',
    );
    process.exit(2);
  }

  const hits = code(text).filter(({ line }) => /(^|[\s"'[,=])--?no-auth\b/.test(line));
  if (hits.length === 0) continue;
  offenders += 1;

  const allowed = ALLOWED.get(rel);
  if (!allowed) {
    fail(
      `${rel} starts RigRun with -no-auth:\n` +
        hits.map(({ n, line }) => `        ${n}: ${line.trim()}`).join('\n') +
        `\n      P0-112 removed that posture from the product. A launcher that keeps it\n` +
        `      alive is the product shipping unauthenticated by another route. Either\n` +
        `      delete the launcher, drop the flag, or add it to ALLOWED in this script\n` +
        `      WITH the condition that makes it safe.`
    );
    continue;
  }

  const problems = allowed.condition(rel, text);
  if (problems.length) {
    for (const p of problems) fail(p);
  } else {
    console.log(`  ok   ${rel} — allowed: ${allowed.why}`);
  }
}

// An allowlist entry for a file that no longer runs unauthenticated is a stale
// permission, and stale permissions are how the next one gets waved through.
for (const rel of ALLOWED.keys()) {
  const full = join(repoRoot, rel);
  let text = null;
  try {
    text = readFileSync(full, 'utf8');
  } catch {
    fail(`ALLOWED names ${rel}, which does not exist. Remove the entry.`);
    continue;
  }
  if (!code(text).some(({ line }) => /(^|[\s"'[,=])--?no-auth\b/.test(line))) {
    fail(
      `ALLOWED names ${rel}, but it no longer passes -no-auth.\n` +
        `      Good — now delete the exception, before it covers something else.`
    );
  }
}

if (failures.length) {
  console.error(`\n[check:no-auth-launchers] FAILED — ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(`  ${f}\n`);
  process.exit(1);
}

console.log(
  `\n[check:no-auth-launchers] OK — ${launchers.length} launcher file(s) scanned, ` +
    (offenders === 0
      ? `none run unauthenticated.`
      : `${offenders} run unauthenticated, all allowlisted with a verified loopback bind.`)
);
