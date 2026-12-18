// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Regression tests for FINISH.md P5-24 — "a busy backend port bricks the app".
 *
 * The defect, reproduced against the installed 0.2.0 build on 2026-08-24 with a
 * foreign process holding 8787: backend-process.ts fixed the port at the literal
 * 8787 in two places, and on conflict called dialog.showErrorBox() — which is
 * SYNCHRONOUS — from inside app.whenReady() before any window existed. The main
 * log stopped dead at "Port 8787 is already in use — cannot start backend" and
 * the only window the process ever owned was titled "Error". No UI, ever.
 *
 * Every test below fails if that behaviour is reintroduced:
 *   - a busy default must yield a DIFFERENT port, not a refusal;
 *   - the move must be describable to the user, naming both ports (the standing
 *     rule is no SILENT degradation, not no degradation);
 *   - an explicitly requested port must NOT be silently swapped;
 *   - the spawn must use the resolved port, not a literal;
 *   - nothing on this path may call dialog.showErrorBox().
 *
 * These bind real sockets on OS-assigned scratch ports. They never touch 8787,
 * which on a developer machine is usually held by a live backend.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import net from 'net';

import {
  BACKEND_PORT_ENV_VAR,
  DEFAULT_BACKEND_PORT,
  FALLBACK_BACKEND_PORTS,
  describeResolution,
  isPortBindable,
  isUsable,
  offendingPortValue,
  parsePortOverride,
  resolveBackendPort,
} from '../backend-port';
import type { PortResolution } from '../backend-port';

// ---------------------------------------------------------------------------
// Helpers: real listeners on real, OS-chosen ports.
// ---------------------------------------------------------------------------

const openSockets: net.Server[] = [];

/** Occupy a free port and return it. Torn down in afterEach. */
function occupyPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        reject(new Error('no port assigned'));
        return;
      }
      openSockets.push(server);
      resolve(addr.port);
    });
  });
}

/** Find a port that is currently free (and leave it free). */
async function findFreePort(): Promise<number> {
  const port = await occupyPort();
  const server = openSockets.pop();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  return port;
}

afterEach(async () => {
  while (openSockets.length > 0) {
    const s = openSockets.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

// ---------------------------------------------------------------------------
// isPortBindable
// ---------------------------------------------------------------------------

describe('isPortBindable', () => {
  it('reports a port held by a listener as NOT bindable', async () => {
    const taken = await occupyPort();
    expect(await isPortBindable(taken)).toBe(false);
  });

  it('reports a free port as bindable, and leaves it free afterwards', async () => {
    const free = await findFreePort();
    expect(await isPortBindable(free)).toBe(true);
    // Probing must not leak the listener — a second probe must also succeed.
    expect(await isPortBindable(free)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// parsePortOverride
// ---------------------------------------------------------------------------

describe('parsePortOverride', () => {
  it('treats unset and blank as "no override"', () => {
    expect(parsePortOverride(undefined)).toBeNull();
    expect(parsePortOverride('')).toBeNull();
    expect(parsePortOverride('   ')).toBeNull();
  });

  it('accepts a valid port', () => {
    expect(parsePortOverride('9000')).toBe(9000);
    expect(parsePortOverride(' 9000 ')).toBe(9000);
  });

  it('rejects garbage rather than ignoring it — an explicit typo is an error', () => {
    expect(parsePortOverride('http://localhost:9000')).toBe('invalid');
    expect(parsePortOverride('-1')).toBe('invalid');
    expect(parsePortOverride('70000')).toBe('invalid');
    expect(parsePortOverride('0')).toBe('invalid');
    expect(parsePortOverride('80.5')).toBe('invalid');
  });
});

// ---------------------------------------------------------------------------
// resolveBackendPort — the core of P5-24
// ---------------------------------------------------------------------------

describe('resolveBackendPort', () => {
  it('uses the default port when nothing is in the way', async () => {
    const free = await findFreePort();
    const r = await resolveBackendPort({ defaultPort: free, fallbacks: [] });
    expect(r).toEqual({ outcome: 'default', port: free });
  });

  it('REGRESSION P5-24: a busy default port yields another port, not a refusal', async () => {
    const busy = await occupyPort();
    const alt = await findFreePort();

    const r = await resolveBackendPort({ defaultPort: busy, fallbacks: [alt] });

    expect(isUsable(r)).toBe(true);
    expect(r.outcome).toBe('moved');
    if (r.outcome !== 'moved') throw new Error('unreachable');
    expect(r.port).toBe(alt);
    expect(r.port).not.toBe(busy);
    expect(r.from).toBe(busy);
    expect(r.blocked).toContain(busy);
  });

  it('walks past every busy candidate to the first free one', async () => {
    const busyDefault = await occupyPort();
    const busyA = await occupyPort();
    const busyB = await occupyPort();
    const free = await findFreePort();

    const r = await resolveBackendPort({
      defaultPort: busyDefault,
      fallbacks: [busyA, busyB, free],
    });

    expect(r.outcome).toBe('moved');
    if (r.outcome !== 'moved') throw new Error('unreachable');
    expect(r.port).toBe(free);
    expect(r.blocked).toEqual([busyDefault, busyA, busyB]);
  });

  it('does NOT silently move off a port the user asked for', async () => {
    const busy = await occupyPort();
    const free = await findFreePort();

    const r = await resolveBackendPort({
      envValue: String(busy),
      defaultPort: free,
      fallbacks: [free],
    });

    expect(r.outcome).toBe('explicit-busy');
    expect(isUsable(r)).toBe(false);
    if (r.outcome !== 'explicit-busy') throw new Error('unreachable');
    expect(r.port).toBe(busy);
  });

  it('honours an explicit port that is free, ignoring the default entirely', async () => {
    const pinned = await findFreePort();
    const otherFree = await findFreePort();

    const r = await resolveBackendPort({
      envValue: String(pinned),
      defaultPort: otherFree,
      fallbacks: [],
    });

    expect(r).toEqual({ outcome: 'explicit', port: pinned });
  });

  it('reports an unusable override instead of quietly falling back to the default', async () => {
    const free = await findFreePort();
    const r = await resolveBackendPort({
      envValue: 'not-a-port',
      defaultPort: free,
      fallbacks: [],
    });
    expect(r).toEqual({ outcome: 'invalid-env', raw: 'not-a-port' });
    expect(isUsable(r)).toBe(false);
  });

  it('reports exhaustion when every candidate is taken', async () => {
    const a = await occupyPort();
    const b = await occupyPort();
    const c = await occupyPort();

    const r = await resolveBackendPort({ defaultPort: a, fallbacks: [b, c] });

    expect(r).toEqual({ outcome: 'exhausted', tried: [a, b, c] });
    expect(isUsable(r)).toBe(false);
  });

  it('ships a real fallback list that does not collide with the app\'s other ports', () => {
    expect(FALLBACK_BACKEND_PORTS.length).toBeGreaterThan(0);
    expect(DEFAULT_BACKEND_PORT).toBe(8787);
    // 8788 is pyros-process.ts; 8096 is Rolling Memory's default.
    expect(FALLBACK_BACKEND_PORTS).not.toContain(8788);
    expect(FALLBACK_BACKEND_PORTS).not.toContain(8096);
    expect(FALLBACK_BACKEND_PORTS).not.toContain(DEFAULT_BACKEND_PORT);
    expect(new Set(FALLBACK_BACKEND_PORTS).size).toBe(FALLBACK_BACKEND_PORTS.length);
  });
});

// ---------------------------------------------------------------------------
// describeResolution — the "no SILENT degradation" half of the rule
// ---------------------------------------------------------------------------

describe('describeResolution', () => {
  it('a moved port tells the user which port it left, which it took, and how to pin one', () => {
    const text = describeResolution({
      outcome: 'moved',
      port: 8800,
      from: 8787,
      blocked: [8787],
    });
    expect(text).toContain('8787');
    expect(text).toContain('8800');
    expect(text).toContain(BACKEND_PORT_ENV_VAR);
  });

  it('a busy explicit port explains what to do next', () => {
    const text = describeResolution({ outcome: 'explicit-busy', port: 9000 });
    expect(text).toContain('9000');
    expect(text).toContain(BACKEND_PORT_ENV_VAR);
    expect(text.toLowerCase()).toContain('restart');
  });

  it('exhaustion names every port it tried', () => {
    const text = describeResolution({ outcome: 'exhausted', tried: [8787, 8800] });
    expect(text).toContain('8787');
    expect(text).toContain('8800');
  });
});

// ---------------------------------------------------------------------------
// startBackend wiring — the port must reach the spawn, and no blocking modal.
// ---------------------------------------------------------------------------

const spawnMock = vi.fn();
const showErrorBoxMock = vi.fn();

vi.mock('child_process', () => {
  const stub = {
    spawn: (...args: unknown[]) => spawnMock(...args),
    execFileSync: vi.fn(),
  };
  return { ...stub, default: stub };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => 'C:/tmp/rigrun-test-home',
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  },
  dialog: {
    showErrorBox: showErrorBoxMock,
    showMessageBox: vi.fn(async () => ({ response: 0 })),
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('electron-store', () => {
  class MockStore {
    get() { return undefined; }
    set() { /* no-op */ }
  }
  return { default: MockStore };
});

// backend-process.ts touches fs for exactly one thing: proving the backend
// binary exists. importActual('fs') is not usable under the jsdom environment
// this suite runs in, so the mock is the narrow surface the module actually
// calls.
vi.mock('fs', () => {
  const stub = { existsSync: () => true };
  return { ...stub, default: stub };
});

/**
 * FINISH.md P3-1540 — THIS FILE MEASURED THE MACHINE, NOT THE CODE.
 *
 * `resolveBackendPort` is stubbed below, and that stub works. What was NOT
 * stubbed is the SECOND resolver `startBackend` calls a few lines later:
 * `resolveRollingAliasPort`, which defaults to a real bind probe on the real
 * port 8096. So on any machine where something already holds 8096 — Rolling
 * Memory itself, or a live RigRun backend — the test failed, and it failed on
 * an assertion about a completely different port:
 *
 *     AssertionError: expected 'Port 8096 is already in use by anothe…'
 *                     to contain '8801'
 *
 * Reproduced deliberately on 2026-09-19 by binding 127.0.0.1:8096 for the
 * duration of one run: 23 passed, 1 failed. With the port free, 24 passed.
 * Two lanes had already hit it and diagnosed the wrong stub.
 *
 * The rule this file now keeps: a test of startBackend's WIRING must stub every
 * resolver startBackend calls, not the one the test is about. Leaving one live
 * wires the pass/fail line to whatever else is running on the developer's box,
 * which is P3-215's failure mode arriving through the back door — a test that
 * goes red for reasons the reader cannot act on is one they learn to skip.
 *
 * (The failure ALSO exposed a real product defect, filed as P0-1622 rather than
 * papered over here: only one startup notice can be parked, so a user whose
 * backend port moved AND whose 8096 is held is told about the alias and never
 * about the move. `raiseNotice`'s own comment promises "never dropped".)
 */
function stubAliasPortProbe(portModule: typeof import('../backend-port')): void {
  vi.spyOn(portModule, 'resolveRollingAliasPort').mockResolvedValue({
    outcome: 'default',
    port: 8096,
  });
}

describe('startBackend port wiring', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    showErrorBoxMock.mockReset();
    spawnMock.mockReturnValue({
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn(),
      pid: 4242,
    });
  });

  it('REGRESSION P5-24: spawns on the RESOLVED port and never opens a blocking error box', async () => {
    vi.resetModules();
    const portModule = await import('../backend-port');
    const moved = 8801;
    vi.spyOn(portModule, 'resolveBackendPort').mockResolvedValue({
      outcome: 'moved',
      port: moved,
      from: DEFAULT_BACKEND_PORT,
      blocked: [DEFAULT_BACKEND_PORT],
    });
    stubAliasPortProbe(portModule);

    const backendProcess = await import('../backend-process');
    backendProcess.__resetBackendProcessStateForTests();

    const result = await backendProcess.startBackend();

    expect(result.status).toBe('started');
    expect(result.port).toBe(moved);
    expect(result.moved).toBe(true);
    expect(backendProcess.getBackendPort()).toBe(moved);

    // The spawn argument is the thing that used to be the literal '8787'.
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).toContain('-port');
    expect(args[args.indexOf('-port') + 1]).toBe(String(moved));
    expect(args).not.toContain(String(DEFAULT_BACKEND_PORT));

    // The blocking modal is what actually bricked the app.
    expect(showErrorBoxMock).not.toHaveBeenCalled();

    // And the user is told, rather than silently moved.
    const notice = backendProcess.consumeStartupNotice();
    expect(notice).not.toBeNull();
    expect(notice!.body).toContain(String(moved));
    expect(notice!.body).toContain(String(DEFAULT_BACKEND_PORT));
  });

  it('REGRESSION P5-24: an unusable port refuses to spawn but still leaves a message, not a freeze', async () => {
    vi.resetModules();
    const portModule = await import('../backend-port');
    vi.spyOn(portModule, 'resolveBackendPort').mockResolvedValue({
      outcome: 'exhausted',
      tried: [DEFAULT_BACKEND_PORT, 8800],
    });
    stubAliasPortProbe(portModule);

    const backendProcess = await import('../backend-process');
    backendProcess.__resetBackendProcessStateForTests();

    const result = await backendProcess.startBackend();

    expect(result.status).toBe('port-unavailable');
    expect(result.port).toBeNull();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(showErrorBoxMock).not.toHaveBeenCalled();

    const notice = backendProcess.consumeStartupNotice();
    expect(notice).not.toBeNull();
    expect(notice!.level).toBe('error');
    expect(notice!.body).toContain('8800');
  });
});

// ---------------------------------------------------------------------------
// FINISH.md P3-279 — the value that failed has to be able to travel.
//
// The bad-port screen named http://localhost:8787/health and a randomly
// allocated port, and never `not-a-port`, because nothing carried the offending
// value out of the resolver: the only thing that reached the surface was a URL
// rebuilt from the port the system RESOLVED after the failure, which is the
// default, because a failed resolution leaves the default in place. The screen
// was reporting its own fallback as the fault.
//
// The SUCCESS cases below are the ones worth reading twice. 'moved' in
// particular must return null: a server that relocated cleanly is not a
// failure, and returning its old port here would put the port-refused screen in
// front of a user whose app is working.
// ---------------------------------------------------------------------------
describe('offendingPortValue', () => {
  it('returns the raw text of an unusable RIGRUN_BACKEND_PORT', () => {
    expect(offendingPortValue({ outcome: 'invalid-env', raw: 'not-a-port' })).toBe('not-a-port');
  });

  it('returns a pinned port that was busy', () => {
    expect(offendingPortValue({ outcome: 'explicit-busy', port: 9999 })).toBe('9999');
  });

  it('returns every port tried when they were all taken', () => {
    expect(offendingPortValue({ outcome: 'exhausted', tried: [8787, 8800, 8801] })).toBe(
      '8787, 8800, 8801',
    );
  });

  it('returns null for every outcome that is a SUCCESS', () => {
    expect(offendingPortValue({ outcome: 'default', port: DEFAULT_BACKEND_PORT })).toBeNull();
    expect(offendingPortValue({ outcome: 'explicit', port: 9999 })).toBeNull();
    expect(
      offendingPortValue({ outcome: 'moved', port: 8800, from: 8787, blocked: [8787] }),
      'a clean relocation was reported as an offending value, which would show the ' +
        'port-refused screen to a user whose backend is running',
    ).toBeNull();
  });

  it('is non-null for exactly the outcomes isUsable() rejects', () => {
    // The two functions must partition the same set. If they ever disagree,
    // either a failure renders with no value to name (the defect) or a success
    // renders as a failure (worse).
    // P3-301. This list was `as const`, which froze `blocked` and `tried` into
    // readonly tuples that `PortResolution` -- whose fields are mutable arrays --
    // does not accept: four TS2345s in a compile target nothing ran, so nobody
    // saw them. The annotation is not a workaround for that. It is what the list
    // wanted in the first place: `as const` type-checked these objects against
    // NOTHING, so an outcome misspelt as 'move' would have compiled and this
    // partition test would have passed over a case that does not exist.
    // Annotated, every entry is checked against the real union, and adding a
    // seventh outcome to PortResolution used to be silent here too, which is
    // why the list is now keyed BY outcome: `Record<PortResolution['outcome']>`
    // is a compile error until the new case is added, so the partition this
    // test claims to check cannot quietly stop covering the whole union.
    const byOutcome: Record<PortResolution['outcome'], PortResolution> = {
      default: { outcome: 'default', port: DEFAULT_BACKEND_PORT },
      explicit: { outcome: 'explicit', port: 9999 },
      moved: {
        outcome: 'moved',
        port: 8800,
        from: DEFAULT_BACKEND_PORT,
        blocked: [DEFAULT_BACKEND_PORT],
      },
      'explicit-busy': { outcome: 'explicit-busy', port: 9999 },
      'invalid-env': { outcome: 'invalid-env', raw: 'x' },
      exhausted: { outcome: 'exhausted', tried: [DEFAULT_BACKEND_PORT] },
    };
    const all: PortResolution[] = Object.values(byOutcome);
    for (const r of all) {
      expect(
        offendingPortValue(r) === null,
        `${r.outcome}: isUsable=${isUsable(r)} but offendingPortValue=${offendingPortValue(r)}`,
      ).toBe(isUsable(r));
    }
  });
});

describe('startBackend carries the failure out to its caller (P3-279)', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    showErrorBoxMock.mockReset();
  });

  it('returns the resolver sentence AND the offending value, not a generic line', async () => {
    vi.resetModules();
    const portModule = await import('../backend-port');
    vi.spyOn(portModule, 'resolveBackendPort').mockResolvedValue({
      outcome: 'invalid-env',
      raw: 'not-a-port',
    });
    stubAliasPortProbe(portModule);

    const backendProcess = await import('../backend-process');
    backendProcess.__resetBackendProcessStateForTests();

    const result = await backendProcess.startBackend();

    expect(result.status).toBe('port-unavailable');
    expect(
      result.offendingPort,
      'startBackend dropped the value the user supplied, so index.ts has nothing to ' +
        'hand the screen but the address it fell back to',
    ).toBe('not-a-port');
    expect(result.detail ?? '').toContain('not-a-port');
    expect(result.detail ?? '', 'the explanation names a port nobody asked for').not.toContain(
      '8787',
    );
  });
});

// ---------------------------------------------------------------------------
// P0-1622 — A NOTICE THAT PROMISES NEVER TO BE DROPPED,
// AND CLOBBERS.
//
// `raiseNotice`'s own comment read "Either way, never dropped". Its parked
// branch was a single-slot assignment:
//
//     startupNotice = n;
//
// and `startBackend` raises TWICE before index.ts registers its sink — the
// moved-port notice, then ~20 lines later the Rolling-Memory-alias notice.
// With 8787 taken AND 8096 held, the user was told about the alias and never
// about the move: the one of the two that changes the address their browser,
// their scripts and their Settings pane have to use.
//
// Reproduced by the stub below rather than by holding a real 8096, for the
// reason P3-1540 records at the top of this file: a test of startBackend's
// WIRING must stub every resolver startBackend calls, or its pass/fail line is
// wired to whatever else is running on the developer's box.
//
// The assertion is on the DRAIN, not on the parked field, because the drain is
// what a user experiences: `onStartupNotice` is the only consumer in the
// product and it used to take exactly one.
// ---------------------------------------------------------------------------
describe('P0-1622 — every startup notice raised before the window survives', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    showErrorBoxMock.mockReset();
    spawnMock.mockReturnValue({
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn(),
      pid: 4242,
    });
  });

  it('delivers BOTH the moved-port notice and the alias notice, oldest first', async () => {
    vi.resetModules();
    const portModule = await import('../backend-port');
    const moved = 8801;
    vi.spyOn(portModule, 'resolveBackendPort').mockResolvedValue({
      outcome: 'moved',
      port: moved,
      from: DEFAULT_BACKEND_PORT,
      blocked: [DEFAULT_BACKEND_PORT],
    });
    // The alias port is UNUSABLE — the second raise, and the one that used to win.
    //
    // `explicit-busy` rather than `held-by-other` since FINISH.md P0-2642: a
    // contended DEFAULT is a degradation the product recovers from and the
    // in-app banner already reports it, so it deliberately raises nothing now.
    // A pinned port that is held is still a dialog, because the operator asked
    // for something and was overruled. The subject of THIS test is the FIFO
    // drain, which needs any two notices; the next test is the one that pins
    // the new behaviour.
    vi.spyOn(portModule, 'resolveRollingAliasPort').mockResolvedValue({
      outcome: 'explicit-busy',
      port: 8096,
    });

    const backendProcess = await import('../backend-process');
    backendProcess.__resetBackendProcessStateForTests();

    await backendProcess.startBackend();

    // The window now exists; index.ts registers its sink and the queue drains.
    const seen: Array<{ title: string; body: string }> = [];
    backendProcess.onStartupNotice((n) => seen.push({ title: n.title, body: n.body }));

    expect(
      seen.length,
      'a second parked notice overwrote the first: the single-slot clobber is back',
    ).toBe(2);

    // Oldest first: the move was learned first and is the one that changes the
    // address the user has to type.
    expect(seen[0].body).toContain(String(moved));
    expect(seen[0].body).toContain(String(DEFAULT_BACKEND_PORT));
    expect(seen[1].body).toContain('8096');

    // And the queue is empty afterwards — a drain that re-delivers is its own
    // defect.
    expect(backendProcess.consumeStartupNotice()).toBeNull();
  });

  it('P0-2642: a contended DEFAULT alias port parks NO notice at all', async () => {
    vi.resetModules();
    const portModule = await import('../backend-port');
    const moved = 8801;
    vi.spyOn(portModule, 'resolveBackendPort').mockResolvedValue({
      outcome: 'moved',
      port: moved,
      from: DEFAULT_BACKEND_PORT,
      blocked: [DEFAULT_BACKEND_PORT],
    });
    vi.spyOn(portModule, 'resolveRollingAliasPort').mockResolvedValue({
      outcome: 'held-by-other',
      port: 8096,
    });

    const backendProcess = await import('../backend-process');
    backendProcess.__resetBackendProcessStateForTests();
    await backendProcess.startBackend();

    const seen: Array<{ title: string; body: string }> = [];
    backendProcess.onStartupNotice((n) => seen.push({ title: n.title, body: n.body }));

    // The moved-port notice, and nothing else. This is the behavioural half of
    // P0-2642: the modal 67A photographed beside a banner that contradicted it
    // is not raised any more, and the port move -- which really does change the
    // address the user has to type -- still is.
    expect(
      seen.map((n) => n.title),
      'the recoverable alias degradation is interrupting the user again',
    ).toHaveLength(1);
    expect(seen[0].body).toContain(String(moved));
    expect(seen[0].title).not.toContain('Rolling Memory');
  });

  it('parks in FIFO order and hands them back one at a time', async () => {
    vi.resetModules();
    const backendProcess = await import('../backend-process');
    backendProcess.__resetBackendProcessStateForTests();

    backendProcess.raiseStartupNotice({ level: 'info', title: 'first', body: 'one' });
    backendProcess.raiseStartupNotice({ level: 'error', title: 'second', body: 'two' });
    backendProcess.raiseStartupNotice({ level: 'info', title: 'third', body: 'three' });

    expect(backendProcess.consumeStartupNotice()?.title).toBe('first');
    expect(backendProcess.consumeStartupNotice()?.title).toBe('second');
    expect(backendProcess.consumeStartupNotice()?.title).toBe('third');
    expect(backendProcess.consumeStartupNotice()).toBeNull();
  });

  it('a notice raised from INSIDE the drain is delivered, not re-parked', async () => {
    vi.resetModules();
    const backendProcess = await import('../backend-process');
    backendProcess.__resetBackendProcessStateForTests();

    backendProcess.raiseStartupNotice({ level: 'info', title: 'parked', body: 'p' });

    const seen: string[] = [];
    backendProcess.onStartupNotice((n) => {
      seen.push(n.title);
      if (n.title === 'parked') {
        backendProcess.raiseStartupNotice({ level: 'info', title: 'reentrant', body: 'r' });
      }
    });

    expect(seen).toEqual(['parked', 'reentrant']);
    expect(backendProcess.consumeStartupNotice()).toBeNull();
  });
});

