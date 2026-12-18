#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-228 — the runnable half of the mock policy table.
 *
 * All the logic is in `scripts/lib/mock-policy.mjs`, which is also what the
 * vitest driver (`apps/desktop/src/lib/__tests__/p0-228-mock-policy.test.ts`)
 * calls. Two entry points, ONE implementation — a second copy is the exact
 * thing this row is about.
 *
 * WHY THERE IS A CLI AT ALL, GIVEN THE VITEST DRIVER EXISTS. Exit 2. A vitest
 * test has pass and fail and nothing else, so "the walk found no mocks at all"
 * and "your mock is wrong" come out of it as the same red. Under `npm run
 * check` this is a real process with a real exit code, and the three answers
 * stay three:
 *
 *   0  every mock in the tree obeys the policy
 *   1  a mock violates it, or a carve-out has outlived its reason
 *   2  COULD NOT CHECK — the accounting did not close, a file was over the read
 *      bound, a vi.mock call would not parse, or a module's mock count fell
 *      below its non-vacuity floor
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { auditTree, fixFor, MOCK_POLICY } from './lib/mock-policy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const r = auditTree({ root: ROOT, label: 'mock-policy' });
for (const line of r.lines) console.log(line);

if (r.blockers.length) {
  console.log('');
  console.log(`mock-policy: COULD NOT CHECK — ${r.blockers.length} item(s):`);
  for (const b of r.blockers) console.log(`  - ${b}`);
  console.log('');
  console.log('  Nothing above is a verdict on anyone\'s mocks. Exit 2.');
  process.exit(2);
}

if (r.staleCarveOuts.length) {
  console.log('');
  console.log(`mock-policy: ${r.staleCarveOuts.length} carve-out(s) have outlived their reason:`);
  for (const c of r.staleCarveOuts) {
    console.log(`  - ${c.module} :: ${c.rule} :: ${c.file}`);
    console.log(`      ${c.why}. Remove it from MOCK_POLICY in scripts/lib/mock-policy.mjs.`);
    console.log(`      It was excused because: ${c.reason}`);
  }
}

if (r.violations.length) {
  const byModule = new Map();
  for (const v of r.violations) {
    if (!byModule.has(v.module)) byModule.set(v.module, []);
    byModule.get(v.module).push(v);
  }
  console.log('');
  console.log(`mock-policy: FAILED — ${r.violations.length} violation(s).`);
  for (const [mod, vs] of byModule) {
    const entry = MOCK_POLICY.find((e) => e.module === mod);
    console.log('');
    console.log(`  ${mod} — ${entry.policy}`);
    console.log(`    ${entry.why}`);
    for (const v of vs) console.log(`      ${v.rule.padEnd(12)} ${v.file} — ${v.detail}`);
    const fix = fixFor(mod);
    if (fix) console.log(fix.split('\n').map((l) => `      ${l}`).join('\n'));
  }
}

if (r.violations.length || r.staleCarveOuts.length) process.exit(1);

console.log('');
console.log(`mock-policy: CLEAN — ${r.filesRead} test file(s) audited against ${MOCK_POLICY.length} module policies.`);
printCoverageNote('mock-policy-gate', [
  'EVERY MODULE MARKED leave-alone. Those are printed above as \'deliberately not ruled on\' and\n'
    + 'this gate has no opinion on them -- a mock that hides a real defect there is not a finding.',
  'ANY MODULE WITH NO POLICY ROW. The table is a closed set; mocking something absent from it is\n'
    + 'unexamined, not approved.',
  'WHAT THE MOCK RETURNS. Policy is about WHETHER a module may be mocked, never about whether the\n'
    + 'fake behaves like the real thing.',
]);
process.exit(0);
