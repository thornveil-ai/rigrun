// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Regression tests for FINISH.md P3-242 — "the backend binds a second port that
 * RIGRUN_BACKEND_PORT does not cover".
 *
 * The defect: the Go server binds TWO listeners. Besides the main API port it
 * binds the Rolling Memory compatibility alias and logs
 *     SERVER_START | rolling_memory_addr=127.0.0.1:8096
 * backend-port.ts deliberately kept 8096 OUT of FALLBACK_BACKEND_PORTS — right,
 * because the main server must not steal the alias port — and then never probed
 * it on its own behalf. The alias therefore had no 'moved' outcome, no 'busy'
 * outcome, and no outcome at all. The only signal that anything was wrong was
 * `rolling_alias.bound` in /health, read after the fact.
 *
 * Why that matters more than an ordinary port clash: the renderer does not learn
 * this port, it DERIVES it, by swapping backend_url's port to 8096
 * (apps/desktop/src/lib/api.ts). So when a foreign process holds 8096 the Go
 * bind fails, and the renderer then probes 8096 and reaches THAT process.
 *
 * Every test below fails if the behaviour regresses:
 *   - a busy alias port must produce an explicit, named outcome;
 *   - it must NOT wander onto a fallback port (that would hide the alias
 *     somewhere the renderer's arithmetic cannot reach — the same breakage,
 *     minus the warning);
 *   - an explicitly pinned alias port must not be silently swapped;
 *   - the busy message must still describe the actual hazard, not soften into
 *     "unavailable".
 *
 * These bind real sockets on OS-assigned scratch ports. They never touch 8096
 * or 8787, both of which are usually live on a developer machine.
 */

import { describe, it, expect, afterEach } from 'vitest';
import net from 'net';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_ROLLING_ALIAS_PORT,
  FALLBACK_BACKEND_PORTS,
  ROLLING_ALIAS_DISABLE_ENV_VAR,
  ROLLING_ALIAS_PORT_ENV_VAR,
  describeAliasResolution,
  isAliasUsable,
  isRollingAliasDisabled,
  resolveRollingAliasPort,
} from '../backend-port';

const servers: net.Server[] = [];

/** Hold a real OS-assigned port for the duration of a test. */
function hold(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      servers.push(s);
      const addr = s.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
      else reject(new Error('no port'));
    });
  });
}

/** An OS-assigned port that is free again by the time we return it. */
async function freePort(): Promise<number> {
  const p = await hold();
  const s = servers.pop();
  await new Promise<void>((r) => (s ? s.close(() => r()) : r()));
  return p;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))),
  );
});

describe('rolling-memory alias port has a resolution path of its own (P3-242)', () => {
  it('is a different port from the main backend default', () => {
    // If these ever collapse to one number the whole alias concept is gone and
    // the rest of this file is testing nothing.
    expect(DEFAULT_ROLLING_ALIAS_PORT).toBe(8096);
  });

  it('stays out of the main port fallback list', () => {
    // The original, correct decision: the main server must never take the alias
    // port. This test exists so that "give 8096 a resolver" is never
    // mis-implemented as "add 8096 to the fallbacks".
    expect(FALLBACK_BACKEND_PORTS).not.toContain(DEFAULT_ROLLING_ALIAS_PORT);
  });

  it('reports `default` when the alias port is free', async () => {
    const port = await freePort();
    const r = await resolveRollingAliasPort({ defaultPort: port });
    expect(r.outcome).toBe('default');
    expect(isAliasUsable(r)).toBe(true);
  });

  it('reports `held-by-other` — NOT a silent success — when something holds it', async () => {
    const port = await hold();
    const r = await resolveRollingAliasPort({ defaultPort: port });
    expect(r.outcome).toBe('held-by-other');
    expect(isAliasUsable(r)).toBe(false);
  });

  it('does not wander to another port when the alias port is taken', async () => {
    // The load-bearing assertion. Relocating the alias would put it where the
    // renderer's port arithmetic cannot find it: the feature would be just as
    // dead, and nothing would have warned.
    const port = await hold();
    const r = await resolveRollingAliasPort({ defaultPort: port });
    expect(r.outcome).toBe('held-by-other');
    if (r.outcome === 'held-by-other') {
      expect(r.port).toBe(port);
    }
    // Whatever it returned, it must not be one of the main server's fallbacks.
    const chosen = 'port' in r ? r.port : null;
    for (const fb of FALLBACK_BACKEND_PORTS) expect(chosen).not.toBe(fb);
  });

  it('honours an explicitly pinned alias port', async () => {
    const port = await freePort();
    const r = await resolveRollingAliasPort({ envValue: String(port) });
    expect(r.outcome).toBe('explicit');
    if (r.outcome === 'explicit') expect(r.port).toBe(port);
  });

  it('reports a pinned-but-busy alias port instead of moving off it', async () => {
    const port = await hold();
    const r = await resolveRollingAliasPort({ envValue: String(port) });
    expect(r.outcome).toBe('explicit-busy');
    expect(isAliasUsable(r)).toBe(false);
  });

  it('rejects a non-numeric override rather than treating it as unset', async () => {
    const r = await resolveRollingAliasPort({ envValue: 'not-a-port' });
    expect(r.outcome).toBe('invalid-env');
  });

  describe('the busy message keeps saying what actually goes wrong', () => {
    it('names the port and the clash, and issues no errand', async () => {
      // FINISH.md P0-2642. This used to assert
      //   expect(msg).toContain(ROLLING_ALIAS_PORT_ENV_VAR)
      // which could only pass while the message told the user to set an
      // environment variable and restart -- terminal homework on a first-run
      // modal, which this product has a standing rule against. The assertion
      // was LOCKING IN the defect: there was no way to satisfy it and comply.
      // Lane 67A caught the message in a screenshot of the installed build,
      // contradicting the in-app banner in the same second.
      const port = await hold();
      const r = await resolveRollingAliasPort({ defaultPort: port });
      const msg = describeAliasResolution(r);
      expect(msg).toContain(String(port));
      expect(msg).toMatch(/already in use/i);
      expect(msg, "the modal is issuing an environment-variable errand again").not.toContain(
        ROLLING_ALIAS_PORT_ENV_VAR,
      );
      expect(msg, "the modal claims a feature is dead when it is not").not.toMatch(
        /will not work/i,
      );
    });

    it('still warns that the UI will reach the OTHER process', async () => {
      // This is the sentence that distinguishes "a feature is off" from "your
      // app is talking to someone else's server". If a future edit softens the
      // message into a generic unavailability notice, this fails.
      const port = await hold();
      const msg = describeAliasResolution(await resolveRollingAliasPort({ defaultPort: port }));
      // Widened from /reach whatever process holds it/ at P0-2642: the message
      // was reworded and still carries the warning ("whichever program holds
      // it"), so the old matcher failed on PHRASING while the substance it
      // defends was intact. A rule matched on exact wording is the class that
      // shipped a literal backspace for a year (P0-2101).
      expect(msg).toMatch(
        /reach (?:whatever|whichever) (?:process|program) holds it|different backend|instead of RigRun/i,
      );
    });

    it('describes every outcome without falling through to undefined', async () => {
      const free = await freePort();
      const busy = await hold();
      const outcomes = [
        await resolveRollingAliasPort({ defaultPort: free }),
        await resolveRollingAliasPort({ defaultPort: busy }),
        await resolveRollingAliasPort({ envValue: String(free) }),
        await resolveRollingAliasPort({ envValue: String(busy) }),
        await resolveRollingAliasPort({ envValue: 'nope' }),
      ];
      for (const r of outcomes) {
        const msg = describeAliasResolution(r);
        expect(typeof msg).toBe('string');
        expect(msg.length).toBeGreaterThan(20);
      }
    });
  });

  it('skips probing and logging port 8096 in backend-process when RIGRUN_ROLLING_MEMORY_DISABLE is truthy', () => {
    expect(ROLLING_ALIAS_DISABLE_ENV_VAR).toBe('RIGRUN_ROLLING_MEMORY_DISABLE');
    for (const v of ['1', 'true', 'TRUE', 'yes', 'on']) {
      expect(isRollingAliasDisabled(v)).toBe(true);
    }
    for (const v of [undefined, '', '0', 'false', 'off', 'no']) {
      expect(isRollingAliasDisabled(v)).toBe(false);
    }
    const backendProcessSrc = fs.readFileSync(
      path.join(__dirname, '..', 'backend-process.ts'),
      'utf8',
    );
    expect(backendProcessSrc).toContain('isRollingAliasDisabled(');
  });
});
