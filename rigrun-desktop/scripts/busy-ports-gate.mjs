#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1543 — FIND THE TESTS WHOSE SUBJECT IS THE MACHINE.
 *
 * Four instances of one class have now been filed separately:
 *
 *   - `backend-port.test.ts` left `resolveRollingAliasPort` unstubbed, so it
 *     bind-probed the real port 8096 and went red on any box where something
 *     held it (P3-1540). Two lanes hit it and both diagnosed the wrong stub.
 *   - a Go health-check test bound port 0, closed the listener, and asserted the
 *     port was dead — which under a parallel suite it was not.
 *   - the sandbox freshness test pinged Docker a SECOND time and required two
 *     measurements of a live daemon to agree.
 *   - `p0-218`'s horizon case asserts a scheduler timing boundary (P3-1542).
 *
 * The shape they share: THE VERDICT DEPENDS ON SHARED MACHINE STATE THE TEST
 * DOES NOT OWN. The failure always reads as "your code is wrong" and never as
 * "this box was busy", which is exactly how people learn to skim red (P3-215).
 *
 * WHY THIS IS A RUNNER AND NOT A PARSER, WHICH IS THE HONEST PART.
 * A static gate can find some of this class — a literal port in a `listen()`, a
 * shell-out to `docker`, a read of the real clock. It CANNOT find the largest
 * member, because that one is an ABSENCE: nothing distinguishes "this resolver
 * is deliberately live" from "somebody forgot to stub it", and you cannot grep
 * for a mock that is not there. So this gate does not read source at all. It
 * makes the machine hostile and runs the suite: every well-known port the
 * product uses is occupied before the runner starts, and any test that changes
 * its answer has just told you what it was really measuring.
 *
 * THREE EXIT CODES:
 *   0  the lane is green with every well-known port held. No test in it
 *      depends on owning a port the product does not own at test time.
 *   1  a test went red only because a port was busy. The file is named. That
 *      test measures the machine.
 *   2  COULD NOT CHECK — the port list did not parse out of the source, no
 *      port could be made busy, or the runner did not answer.
 *
 * DELIBERATELY NOT IN `npm run check`. It holds real ports for the length of a
 * suite run, which would collide with a developer's own backend, and a gate
 * that is red for reasons outside the tree is the thing it exists to find. Run
 * it on demand, and after any change to a test that touches a port:
 *
 *     node scripts/busy-ports-gate.mjs [--project system]
 */

import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT_SOURCE = path.join(ROOT, 'electron', 'main', 'backend-port.ts');

function couldNotCheck(why) {
  console.log('');
  console.log(`busy-ports: COULD NOT CHECK — ${why}`);
  console.log('  Nothing above is a verdict on anyone\'s tests. Exit 2.');
  process.exit(2);
}

// ---------------------------------------------------------------------------
// The port list is DERIVED, not typed here. A second copy of these numbers is
// the defect this repo has filed a dozen times under other names.
// ---------------------------------------------------------------------------

if (!fs.existsSync(PORT_SOURCE)) {
  couldNotCheck(`${path.relative(ROOT, PORT_SOURCE)} does not exist, so the well-known ports ` +
    'cannot be derived. Every path a gate names must exist on disk.');
}
const src = fs.readFileSync(PORT_SOURCE, 'utf8');

const ports = new Map(); // port -> why it matters

function takeScalar(name, label) {
  const m = new RegExp(`export const ${name}\\s*=\\s*(\\d{2,5})`).exec(src);
  if (m) ports.set(Number(m[1]), label);
}
takeScalar('DEFAULT_BACKEND_PORT', 'the backend\'s default port');
takeScalar('DEFAULT_ROLLING_ALIAS_PORT', 'the Rolling Memory alias port the renderer derives');

const listMatch = /export const FALLBACK_BACKEND_PORTS[^=]*=\s*\[([^\]]*)\]/.exec(src);
if (listMatch) {
  for (const n of listMatch[1].match(/\d{2,5}/g) ?? []) {
    ports.set(Number(n), 'a backend fallback port');
  }
}

if (ports.size < 2) {
  couldNotCheck(`only ${ports.size} well-known port(s) parsed out of ` +
    `${path.relative(ROOT, PORT_SOURCE)}. A gate that measured nothing must say so rather ` +
    'than report a clean.');
}

// ---------------------------------------------------------------------------
// Make the machine hostile. A port already held by something else is ALSO
// busy, which is what the gate wants — only "we could not tell" is exit 2.
// ---------------------------------------------------------------------------

const held = [];
const alreadyBusy = [];

function occupy(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        alreadyBusy.push(port);
        resolve(true); // busy is busy
        return;
      }
      resolve(false);
    });
    s.listen(port, '127.0.0.1', () => {
      held.push(s);
      resolve(true);
    });
  });
}

const sorted = [...ports.keys()].sort((a, b) => a - b);
const busy = [];
for (const port of sorted) {
  if (await occupy(port)) busy.push(port);
}

function release() {
  for (const s of held) {
    try {
      s.close();
    } catch {
      /* the process is exiting; a close that fails frees the port anyway */
    }
  }
}
// Release even on a crash or a Ctrl-C, so this can never leave a port held.
process.on('exit', release);
process.on('SIGINT', () => process.exit(130));

if (busy.length === 0) {
  couldNotCheck('not one well-known port could be made busy, so the suite ran in the ' +
    'same conditions it always does and this measured nothing.');
}

console.log(`busy-ports: ${busy.length} of ${sorted.length} well-known port(s) are now busy.`);
for (const port of busy) {
  const mine = !alreadyBusy.includes(port);
  console.log(`  ${port}  ${ports.get(port)}${mine ? '' : '  (already held by another process)'}`);
}
const unreachable = sorted.filter((p) => !busy.includes(p));
if (unreachable.length) {
  console.log(`  not made busy: ${unreachable.join(', ')} — those ports are not covered by this run.`);
}
console.log('');

// ---------------------------------------------------------------------------
// Run the lane under those conditions.
// ---------------------------------------------------------------------------

const projectArg = process.argv.includes('--project')
  ? process.argv[process.argv.indexOf('--project') + 1]
  : 'system';

const r = spawnSync(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--project', projectArg],
  { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CI: '' } },
);

const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '');
console.log(output);

if (r.status === null) {
  couldNotCheck(`the runner did not exit (${r.error?.message ?? 'no signal reported'}), so ` +
    'there is no verdict to read.');
}
if (!/Test Files\s+\d+/.test(output)) {
  couldNotCheck('the runner produced no summary line, so its output could not be parsed. ' +
    'A tool\'s output format is a contract and nothing gates it (P0-147).');
}

if (r.status === 0) {
  console.log(`busy-ports: the ${projectArg} lane is green with ${busy.length} well-known ` +
    'port(s) held. No test in it depends on owning a port the product does not own at test time.');
  process.exit(0);
}

const failed = [...output.matchAll(/FAIL\s+\S*\s+(\S+\.test\.tsx?)/g)].map((m) => m[1]);
console.log('');
console.log('busy-ports: the lane went RED with the product\'s well-known ports held.');
if (failed.length) {
  console.log('  Files whose verdict changed with the machine, not with the code:');
  for (const f of [...new Set(failed)]) console.log(`    ${f}`);
} else {
  console.log('  The runner exited non-zero but named no file; read the output above.');
}
console.log('');
console.log('  This is not necessarily a bug in the PRODUCT. It is a test measuring shared');
console.log('  machine state it does not own — see P3-1540 for the worked instance, where');
console.log('  an unstubbed resolver bind-probed 8096 and failed an assertion about 8801.');
process.exit(1);
