// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-189 — the two halves of the port mechanism must name the same
 * variable and the same default.
 *
 * WHAT THIS IS, AND WHAT IT IS NOT.
 *
 * It is NOT the proof that the variable works. That lives where it can only be
 * established from outside a process: go-server/cmd/serve/port_wiring_test.go
 * launches the real binary with RIGRUN_BACKEND_PORT and no flag and watches
 * which socket opens, and port_test.go drives the precedence rules.
 *
 * This is the NAME-COUPLING check, the same shape as
 * .github/scripts/check-mac-signing.mjs's path coupling. Two files, written in
 * two languages, in two directories, have to agree on one string and one
 * number, and nothing compared them. That is how they came to disagree about
 * something much worse than a name — for the whole life of the defect,
 * backend-port.ts had a complete, tested, carefully documented resolver for a
 * variable the server it was resolving for never read.
 *
 * A rename on either side now fails in milliseconds instead of surfacing as an
 * agent on the owner's port.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { BACKEND_PORT_ENV_VAR, DEFAULT_BACKEND_PORT } from '../backend-port';

const GO_PORT = path.resolve(__dirname, '../../../../go-server/cmd/serve/port.go');

describe('P0-189 one mechanism decides the port, and both sides spell it the same', () => {
  const go = readFileSync(GO_PORT, 'utf8');

  it('the Go server names the variable the desktop sets', () => {
    const m = go.match(/BackendPortEnvVar\s*=\s*"([^"]+)"/);
    expect(
      m,
      `${GO_PORT} declares no BackendPortEnvVar constant. If the server stopped reading an ` +
        'environment variable at all, every harness that sets one for isolation is back to ' +
        'binding 8787 while believing otherwise.',
    ).not.toBeNull();
    expect(
      m![1],
      'the Go server and electron/main/backend-port.ts name different environment ' +
        'variables, so setting the documented one does nothing to the process that ' +
        'actually binds the socket',
    ).toBe(BACKEND_PORT_ENV_VAR);
  });

  it('both sides agree on the default port', () => {
    const m = go.match(/DefaultBackendPort\s*=\s*(\d+)/);
    expect(m, `${GO_PORT} declares no DefaultBackendPort constant`).not.toBeNull();
    expect(Number(m![1])).toBe(DEFAULT_BACKEND_PORT);
  });

  it('the Go server refuses an unusable value rather than falling back', () => {
    // The behaviour is pinned by port_test.go; this pins the INTENT being
    // stated where a reader of either side will find it, because the temptation
    // to "be forgiving" here is exactly what makes the variable dangerous:
    // forgiveness on this particular variable means landing on 8787.
    expect(go).toMatch(/not a port number/);
    expect(go).toMatch(/will not fall back/);
  });

  it('the desktop still passes -port, so the container and systemd paths keep working', () => {
    // Dockerfile.production CMD ["-port","8787"], docker-compose `command:` and
    // systemd/rigrun.service all use the flag and set no variable. The repair
    // had to make the variable authoritative WITHOUT making the flag optional.
    const backendProcess = readFileSync(
      path.resolve(__dirname, '../backend-process.ts'),
      'utf8',
    );
    expect(backendProcess).toMatch(/const args = \['-port', String\(port\)\]/);
  });
});
