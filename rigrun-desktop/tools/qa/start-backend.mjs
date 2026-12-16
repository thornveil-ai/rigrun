#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * start-backend -- A PORT THAT ANSWERS IS NOT A PORT YOU OWN.
 *
 * FINISH.md P0-1658. Lane 61F launched `rigrun-server.exe` on port 8799 without
 * checking the port was free. The server logged
 *
 *     FATAL: cannot bind 127.0.0.1:8799 ... Only one usage of each socket address
 *
 * something else already held it, and EVERY PROBE FOR THE NEXT THIRTY MINUTES
 * MEASURED THAT OTHER PROCESS. The tell was an empty isolated data directory
 * after half an hour of apparent serving. The UI finding survived; its
 * provenance did not.
 *
 * `tools/qa/ports.json` documents the exact failure in its own header -- "a
 * second server quietly claiming either port would make that proof lie" -- and
 * the lane reproduced it by choosing an UNREGISTERED port, the one case the
 * registry cannot refuse.
 *
 * So this module is the rule a later author is TOLD TO RUN, which is the only
 * thing that has ever closed a class in this repository. It is deliberately
 * small and it refuses four separate ways:
 *
 *   1. the port is not in ports.json          -> exit 2. The registry cannot
 *                                                refuse what it has never heard
 *                                                of, so an unregistered port is
 *                                                not permitted at all.
 *   2. something already answers there        -> exit 2, naming what answered.
 *   3. the bind fails                         -> exit 2, quoting the server.
 *   4. BOOT_BOUND names a DIFFERENT address   -> exit 2. This is the one that
 *                                                matters: the assertion is made
 *                                                against the SERVER'S OWN LOG,
 *                                                not against a successful HTTP
 *                                                response, because a successful
 *                                                response is exactly what 61F
 *                                                got from a stranger.
 *
 * Everything here is exit 0 or exit 2. There is no exit 1: this module has no
 * opinion about the product, only about whether the thing you are measuring is
 * the thing you started.
 *
 * ISOLATION, per WAVES.md and its three recorded corrections: HOME, USERPROFILE
 * and RIGRUN_DATA_DIR are redirected (this IS a server binary, which resolves
 * its data directory from the environment), APPDATA is NOT (it makes a packaged
 * Electron app unstartable and is not needed here), and DOCKER_CONFIG is
 * restored to the owner's so the sandbox probe measures the same container
 * engine a real launch does.
 *
 * USAGE
 *   import { startBackend } from './start-backend.mjs';
 *   const server = await startBackend({ portKey: 'backendStub', exe, dataDir });
 *   ...
 *   await server.stop();
 *
 * or as a one-shot provenance check:
 *   node tools/qa/start-backend.mjs --exe <path> --port-key <key>
 */

import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORTS_JSON = path.join(HERE, 'ports.json');

/** Exit 2, with the reason on stderr. Never exit 1: see the header. */
export class CouldNotCheck extends Error {}

function couldNotCheck(message) {
  throw new CouldNotCheck(message);
}

/** The registry, minus its `$comment` block. */
export function readPortRegistry() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(PORTS_JSON, 'utf8'));
  } catch (e) {
    couldNotCheck(`cannot read ${PORTS_JSON}: ${e.message}`);
  }
  const out = new Map();
  for (const [key, value] of Object.entries(raw)) {
    if (key === '$comment') continue;
    if (value && typeof value.port === 'number') out.set(key, value);
  }
  if (out.size === 0) couldNotCheck(`${PORTS_JSON} declares no ports`);
  return out;
}

/**
 * RULE 1. An unregistered port is refused outright.
 *
 * This is the whole of P0-1658's mechanism: 61F chose 8799 precisely because
 * nothing owned it, and that is the one case the registry cannot protect. The
 * cure is not "check the registry before binding" -- it is "you may only bind
 * what the registry names", so there is no such case left.
 */
export function resolveRegisteredPort(portKey) {
  const registry = readPortRegistry();
  const entry = registry.get(portKey);
  if (!entry) {
    const known = [...registry.keys()].sort().join(', ');
    couldNotCheck(
      `"${portKey}" is not in tools/qa/ports.json. An UNREGISTERED port is the one case ` +
        `the registry cannot refuse, and it is how P0-1658 measured a stranger's process for ` +
        `thirty minutes. Add an entry with a \`why\`, or use one of: ${known}`,
    );
  }
  return entry.port;
}

/** RULE 2. Nothing may already be listening. */
export async function assertPortIsFree(port) {
  await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', (err) => {
      reject(
        new CouldNotCheck(
          `127.0.0.1:${port} is already held (${err.code}). Every measurement taken against it ` +
            `would describe whatever is there, not the server you are about to start. ` +
            `That is P0-1658 verbatim.`,
        ),
      );
    });
    probe.once('listening', () => probe.close(resolve));
    probe.listen(port, '127.0.0.1');
  });
}

/**
 * The address the server itself says it bound.
 *
 * `boot_gate.go:228` prints `BOOT_BOUND | addr=<host:port> tls=<bool>` at the
 * instant the socket opens. That line is the ONLY statement of provenance that
 * comes from the process under measurement; a 200 from /health comes from
 * whoever owns the socket.
 */
const BOOT_BOUND = /BOOT_BOUND \| addr=([^\s|]+)/;
const BIND_FAILED = /cannot bind ([^\s]+)/i;

export async function startBackend({
  exe,
  portKey,
  dataDir,
  env = {},
  timeoutMs = 60_000,
  onLine = null,
} = {}) {
  if (!exe || !existsSync(exe)) couldNotCheck(`server binary not found: ${exe}`);
  const port = resolveRegisteredPort(portKey);
  await assertPortIsFree(port);

  const home = dataDir || mkdtempSync(path.join(tmpdir(), 'rigrun-qa-home-'));
  const child = spawn(exe, ['--port', String(port)], {
    env: {
      ...process.env,
      // Protects the OWNER'S files. See WAVES.md: name what each variable
      // protects, never copy a list.
      HOME: home,
      USERPROFILE: home,
      // Set ONLY because this is a server binary, which resolves its data
      // directory from the environment. `go test` must not have it.
      RIGRUN_DATA_DIR: path.join(home, '.rigrun'),
      // Restores the owner's Docker context under a redirected profile, so the
      // sandbox probe measures the engine a real launch measures (WAVES.md,
      // the third correction to the isolation rule).
      DOCKER_CONFIG: process.env.DOCKER_CONFIG || path.join(process.env.USERPROFILE || home, '.docker'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const log = [];
  let boundAddr = null;
  let bindFailure = null;

  const consume = (chunk) => {
    for (const line of chunk.toString().split('\n')) {
      if (!line.trim()) continue;
      log.push(line);
      if (onLine) onLine(line);
      const bound = BOOT_BOUND.exec(line);
      if (bound && !boundAddr) boundAddr = bound[1];
      const failed = BIND_FAILED.exec(line);
      if (failed && !bindFailure) bindFailure = line.trim();
    }
  };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);

  const deadline = Date.now() + timeoutMs;
  while (!boundAddr && !bindFailure && child.exitCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }

  const stop = async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  // RULE 3.
  if (bindFailure) {
    await stop();
    couldNotCheck(
      `the server refused to bind and said so: ${bindFailure}\n` +
        `        Nothing measured after this line describes this process.`,
    );
  }
  if (!boundAddr) {
    await stop();
    couldNotCheck(
      `no BOOT_BOUND line in ${timeoutMs} ms (${log.length} log line(s) seen). ` +
        `Without it there is no statement from the server about what it bound, ` +
        `and a /health answer would be evidence about a socket, not about this process.`,
    );
  }

  // RULE 4, and the one the row is named for.
  const expected = `127.0.0.1:${port}`;
  const alsoOk = `localhost:${port}`;
  if (boundAddr !== expected && boundAddr !== alsoOk && !boundAddr.endsWith(`:${port}`)) {
    await stop();
    couldNotCheck(
      `the server says BOOT_BOUND addr=${boundAddr}, and you asked for ${expected}. ` +
        `A port that answers is not a port you own.`,
    );
  }

  return { port, boundAddr, home, child, log, stop, baseUrl: `http://127.0.0.1:${port}` };
}

// One-shot provenance check.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const exe = arg('--exe');
  const portKey = arg('--port-key');
  try {
    const server = await startBackend({ exe, portKey });
    console.log(`OK  ${path.basename(exe)} says BOOT_BOUND addr=${server.boundAddr}`);
    console.log(`    data dir: ${server.home}`);
    const res = await fetch(`${server.baseUrl}/health`).catch((e) => ({ status: `unreachable (${e.message})` }));
    console.log(`    GET /health -> ${res.status}`);
    await server.stop();
    process.exit(0);
  } catch (e) {
    console.error(`EXIT 2  COULD NOT CHECK: ${e.message}`);
    process.exit(2);
  }
}
