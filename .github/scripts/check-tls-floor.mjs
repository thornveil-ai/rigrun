#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// check-tls-floor.mjs -- P0-51.
//
// RigRun published a TLS floor of 1.3 in its prose and enforced 1.2 in every
// line of code, for long enough that the compliance documents cited a test by
// name as proof of the 1.3 figure. That test asserted 1.2. Nothing in the
// build could tell, because no gate ever compared the claim to the constant.
//
// This is that gate. It derives the floor from the Go constant that enforces
// it and fails if any tracked document or user-facing string states a
// different one. The fix for a documentation defect is a check that reads the
// documentation.
//
//   node .github/scripts/check-tls-floor.mjs
//
// Exit 0 clean, 1 on any drift.

import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rel = (p) => p.replaceAll('\\', '/');

let failures = 0;
const fail = (msg) => { failures++; console.error(`FAIL  ${msg}`); };
const note = (msg) => console.log(`      ${msg}`);

// ---------------------------------------------------------------------------
// 1. Derive the floor from the code, never from a table in this file.
// ---------------------------------------------------------------------------

const TLS_NAMES = { VersionTLS10: '1.0', VersionTLS11: '1.1', VersionTLS12: '1.2', VersionTLS13: '1.3' };

function deriveConst(file, name) {
  const src = readFileSync(join(ROOT, file), 'utf8');
  const m = src.match(new RegExp(`\\b${name}\\s*=\\s*tls\\.(VersionTLS1[0-3])\\b`));
  if (!m) {
    fail(`could not read ${name} from ${file} -- this gate cannot verify a floor it cannot find`);
    return null;
  }
  return TLS_NAMES[m[1]];
}

const FLOOR = deriveConst('go-server/internal/security/transport.go', 'MinTLSVersion');
const PREFERRED = deriveConst('go-server/internal/security/transport.go', 'PreferredTLSVersion');
const DOCUMENTED = deriveConst('go-server/internal/security/transport_test.go', 'DocumentedTLSFloor');
if (FLOOR === null || DOCUMENTED === null) process.exit(1);

console.log(`TLS floor derived from go-server/internal/security/transport.go: MinTLSVersion = TLS ${FLOOR}`);
console.log(`Preferred version: TLS ${PREFERRED}; documented floor constant: TLS ${DOCUMENTED}`);

if (FLOOR !== DOCUMENTED) {
  fail(`MinTLSVersion is TLS ${FLOOR} but DocumentedTLSFloor is TLS ${DOCUMENTED}. `
    + `The enforced floor and the published floor have diverged -- that is the P0-51 defect.`);
}

// The config default is a floor too, and it is what a fresh install runs with.
//
// Only DEFAULTS count here. config.go also normalises "1.3" to "TLS1.3" in a
// switch, which is an operator's chosen value being tidied up, not the product
// choosing a floor -- matching that would make this gate cry wolf at the one
// place the code correctly supports a stricter posture.
const cfg = readFileSync(join(ROOT, 'go-server/internal/config/config.go'), 'utf8');
const cfgLines = cfg.split(/\r?\n/);
const cfgDefaults = [];
// (a) struct-literal defaults: `TLSMinVersion: "TLS1.2",`
cfgLines.forEach((line, i) => {
  const m = line.match(/TLSMinVersion\s*:\s*"TLS(1\.[0-3])"/);
  if (m) cfgDefaults.push({ line: i + 1, version: m[1] });
});
// (b) the empty-value fallback: `if ... TLSMinVersion == "" { ... = "TLS1.2" }`
cfgLines.forEach((line, i) => {
  if (!/TLSMinVersion\s*==\s*""/.test(line)) return;
  for (const next of cfgLines.slice(i + 1, i + 4)) {
    const m = next.match(/TLSMinVersion\s*=\s*"TLS(1\.[0-3])"/);
    if (m) { cfgDefaults.push({ line: i + 2, version: m[1] }); break; }
  }
});
if (cfgDefaults.length === 0) {
  fail('found no TLSMinVersion default in internal/config/config.go; this gate cannot verify a default it cannot find');
}
for (const d of cfgDefaults) {
  if (d.version !== FLOOR) {
    fail(`go-server/internal/config/config.go:${d.line} defaults TLSMinVersion to TLS${d.version}, `
      + `but the enforced floor is TLS ${FLOOR}`);
  }
}
note(`${cfgDefaults.length} config default(s) checked, all TLS ${FLOOR}`);

// ---------------------------------------------------------------------------
// 2. Scan claims.
//
// A mention of a TLS version is only a FLOOR claim when floor language sits
// beside it. "TLS 1.3 maximum", "preferred TLS 1.3" and the negotiated version
// reported by the PKI endpoint are all legitimately 1.3 on a 1.2-floor build,
// so those shapes are excluded rather than exempted one by one.
// ---------------------------------------------------------------------------

const VERSION = /TLS\s?v?(1\.[0-3])/gi;
const WINDOW = 150;

// Language that makes a nearby version a claim about the MINIMUM.
const FLOOR_WORDS = /\b(minimum|min\b|floor|enforc\w*|at least|requires?|required|mandat\w*|only accepts?|no lower)/i;
// Language that makes it something else entirely. Checked first.
const NOT_FLOOR = /(\b(maximum|max\b|preferred|prefers|negotiat\w*|observed|cipher|suite|handshake|example|illustrative|up to|and (?:above|higher)|or (?:above|higher))|\+)/i;
// A sentence REPORTING a discarded claim is not making it. The corrections log
// in docs/compliance/CLAIMS-EVIDENCE.md, the "corrected 2026-08-24" notes in the STIG
// rows and the code comments recording what a string used to say all have to
// keep quoting "TLS 1.3" in order to be useful. Treating a correction as the
// defect it corrects would push the project back towards deleting its own
// history to stay green, which is the opposite of the point.
const HISTORICAL = /\b(previously|formerly|used to|no longer|corrected|correction|until 20|this said|were unfounded|was unfounded|never (?:did|asserted|substantiated)|stale|hardcod\w*|drift\w*|unreconciled|have not been reconciled|ground truth)/i;

// Files whose TLS claims are load-bearing. Tracked and untracked alike: the
// gitignored compliance documents are exactly where the false 1.3 attribution
// lived, so excluding them would reproduce the blind spot that hid it.
const TARGETS = [
  'README.md',
  'docs/README-REFERENCE.md',
  'go-server/DEVREF.md',
  'go-server/INSTALL.md',
  'go-server/openapi.yaml',
  'go-server/docs/STIG_CHECKLIST.md',
  'go-server/docs/TEST_PLAN.md',
  'go-server/docs/SYSTEM_SECURITY_PLAN.md',
  'go-server/docs/ARCHITECTURE.md',
  'go-server/docs/DEPLOYMENT_DIAGRAMS.md',
  'go-server/docs/FIPS_VALIDATION.md',
  'go-server/docs/PKI_CAC_INTEGRATION.md',
  'docs/compliance/CLAIMS-EVIDENCE.md',
  'docs/compliance/CAPABILITY-SHEET.md',
  'docs/compliance/COMPLIANCE-NIST-800-53.md',
  'docs/compliance/README-SECURITY-NOTES.md',
  // ref-absent: go-server/docs/ARCHITECTURE.md — gitignored (.gitignore:66); this
  //   gate reports absent targets as `skipped (absent)` rather than failing.
  // ref-absent: rigrun_mobile/PRIVACY_POLICY.md — left with the P5-9 mobile split;
  //   named below precisely so its departure is on the record.
  // The four mobile targets that used to be listed here
  //   rigrun_mobile/PRIVACY_POLICY.md
  //   rigrun_mobile/lib/l10n/app_en.arb
  //   rigrun_mobile/lib/features/security/security_dashboard_screen.dart
  //   rigrun_mobile/lib/core/audit/compliance_reporter.dart
  // moved out with the mobile split (FINISH.md P5-9). They are not dropped:
  // this same gate travels with them and must be re-pointed at those paths in
  // the rigrun-mobile repository. Leaving them here would have made the gate
  // report `skipped (absent)` four times forever, which reads like coverage.
];

// An exempt line carries this marker with a reason. The reason is the point:
// it makes an exception readable instead of silent.
const EXEMPT = /tls-floor-exempt:/i;

let scanned = 0;
let claims = 0;

for (const target of TARGETS) {
  const abs = join(ROOT, target);
  if (!existsSync(abs)) { note(`skipped (absent): ${target}`); continue; }
  scanned++;
  const lines = readFileSync(abs, 'utf8').split(/\r?\n/);

  lines.forEach((line, i) => {
    if (EXEMPT.test(line)) return;
    VERSION.lastIndex = 0;
    let m;
    while ((m = VERSION.exec(line)) !== null) {
      const version = m[1];
      const from = Math.max(0, m.index - WINDOW);
      const ctx = line.slice(from, m.index + m[0].length + WINDOW);
      // Look at what immediately follows too: "TLS 1.3 maximum", "TLS 1.2+".
      const after = line.slice(m.index + m[0].length, m.index + m[0].length + 24);
      if (NOT_FLOOR.test(after) || NOT_FLOOR.test(ctx)) continue;
      if (HISTORICAL.test(ctx)) continue;
      if (!FLOOR_WORDS.test(ctx)) continue;
      claims++;
      if (version !== FLOOR) {
        fail(`${rel(target)}:${i + 1} claims a TLS ${version} floor; the code enforces TLS ${FLOOR}.\n`
          + `        ${line.trim().slice(0, 200)}`);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// 3. No literal TLS version may be assigned into an API response.
//
// The specific mechanism of P0-51: admin_handlers.go built a response with
// TLSVersion: "TLS 1.3" and never looked at r.TLS. Report what you observed.
// ---------------------------------------------------------------------------

const HANDLERS = 'go-server/internal/server';
let goFiles = [];
try {
  goFiles = execFileSync('git', ['ls-files', HANDLERS], { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/).filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'));
} catch {
  note(`could not list ${HANDLERS} via git; skipping the literal scan`);
}

for (const f of goFiles) {
  const src = readFileSync(join(ROOT, f), 'utf8');
  src.split(/\r?\n/).forEach((line, i) => {
    if (EXEMPT.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
    if (/TLS\w*Version\s*:\s*"[^"]*TLS\s?v?1\.[0-3]/i.test(line)) {
      fail(`${rel(f)}:${i + 1} assigns a literal TLS version into a response struct.\n`
        + `        Report the version you observed (r.TLS.Version), not one you hope for.\n`
        + `        ${line.trim().slice(0, 200)}`);
    }
  });
}

console.log(`\nScanned ${scanned} claim site(s) and ${goFiles.length} handler file(s); `
  + `${claims} TLS floor claim(s) checked against the constant.`);

if (failures) {
  console.error(`\n${failures} TLS floor problem(s).`);
  process.exit(1);
}
console.log('TLS floor is consistent: one value, derived from the code.');
