// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-156 — an e2e run cannot write into a real backend.
// ---------------------------------------------------------------------------
//
// `playwright.config.ts` ran `next dev` with RIGRUN_SERVER_URL unset;
// next.config.mjs rewrites that to `http://localhost:8787`; `helpers/seed.ts`
// shapes GETs and passes every other method straight through. So a Download
// click in the default suite posted `/conversations/{id}/export/record` into
// whatever RigRun server was running on the developer's machine — and that
// endpoint appends to a hash-chained audit log which, by design, cannot be
// edited or cleaned up afterwards. reachability.spec.ts, which clicks every
// control it can find, ran against the same rewrite.
//
// The fix has three pieces and this file covers the two that are decision
// procedures:
//
//   tools/qa/write-guard.mjs   forwards GET/HEAD, refuses everything else
//   ports.mjs guardsWrites()   asks a running dev server whether a guard is
//                              behind its rewrites — the reuseExistingServer
//                              case no static check can see
//   scripts/e2e-write-gate.mjs every config is pinned (its own test file)
//
// WHY THERE IS NO SOCKET IN THIS FILE
//
// ports.test.ts already sets the precedent and states the reason: the running
// half "cannot be unit-tested against a live dev server here", so `identify`'s
// decision procedure is tested against fakes. Same here, and with one extra
// argument — a test that bound a socket and spawned a proxy would belong in the
// system lane, and the assertion that matters most ("a POST is never
// forwarded") would become the slowest in the suite. So the guard's decision is
// a pure function and this file drives it directly.
//
// The socket half WAS run, by hand, before this was committed: the guard on
// 19797 pointed at a fake upstream on 19787 (never :8787). `curl -X POST
// .../export/record` returned 405 with `Allow: GET, HEAD`, `curl -X DELETE`
// returned 405, a GET came back with the upstream's body, and the upstream's
// own hit log recorded exactly one line — `GET /api/v1/conversations`. The two
// refusals never opened a socket to it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import {
  classifyRequest,
  refuseToStart,
  READ_METHODS,
  REFUSAL,
} from '../write-guard.mjs';
import {
  PORTS,
  guardsWrites,
  WRITE_GUARD_HEADER,
  WRITE_GUARD_PROBE_PATH,
} from '../ports.mjs';

/** A `fetch` that answers with the headers given and records what it was asked. */
function fakeFetch(headers: Record<string, string>, status = 200) {
  const asked: string[] = [];
  const impl = async (url: string) => {
    asked.push(url);
    return {
      status,
      headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      text: async () => '',
    };
  };
  return { impl, asked };
}

describe('P0-156: the guard refuses anything that can change server state', () => {
  it('forwards the read methods and only those', () => {
    for (const m of ['GET', 'HEAD']) {
      expect(classifyRequest(m, '/api/v1/conversations').action).toBe('forward');
    }
    // The whole point. Every one of these is a write into the developer's own
    // RigRun when the rewrite is unguarded.
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE']) {
      expect(classifyRequest(m, '/api/v1/conversations').action).toBe('refuse');
    }
    expect([...READ_METHODS].sort()).toEqual(['GET', 'HEAD']);
  });

  it('refuses the exact request that made this a P0', () => {
    // 37.5D's Download test, as it would arrive here.
    const r = classifyRequest(
      'POST',
      '/api/v1/conversations/conv_a1b2c3d4e5f60718/export/record',
    );
    expect(r.action).toBe('refuse');
    // The refusal has to name the config to move to. A spec that needs to write
    // is not wrong; it is in the wrong config, and a bare 405 reads as a flaky
    // backend rather than as an instruction.
    expect(REFUSAL).toMatch(/playwright\.backend-isolation\.config\.ts/);
    expect(REFUSAL).toMatch(/audit chain/i);
  });

  it('is not fooled by a lowercase method', () => {
    // Node hands the method up as sent. `post` reaching a `has('POST')` check
    // would forward, which is the silent version of the defect.
    expect(classifyRequest('post', '/api/v1/x').action).toBe('refuse');
    expect(classifyRequest('delete', '/api/v1/x').action).toBe('refuse');
  });

  it('answers its own identity probe without forwarding, whatever the method', () => {
    // It must work with the upstream DOWN — the normal state in CI. If the
    // probe were forwarded, "the backend is not running" and "nothing is
    // guarding this run" would produce identical evidence, and only one of
    // those is dangerous.
    expect(classifyRequest('GET', WRITE_GUARD_PROBE_PATH).action).toBe('identify');
    expect(classifyRequest('POST', WRITE_GUARD_PROBE_PATH).action).toBe('identify');
    // And through a dev server rewrite, where the path may be prefixed.
    expect(classifyRequest('GET', `/proxied${WRITE_GUARD_PROBE_PATH}`).action).toBe('identify');
  });
});

describe('P0-156: a guard that would not guard does not start', () => {
  it('refuses to point at itself', () => {
    // Happens the moment somebody exports RIGRUN_SERVER_URL globally to the
    // guard's own address: reads would loop, and it would LOOK like it worked.
    const why = refuseToStart(8797, 'http://127.0.0.1:8797');
    expect(why).toMatch(/own port/i);
  });

  it('refuses an unparseable upstream rather than defaulting to one', () => {
    expect(refuseToStart(8797, 'not a url')).toMatch(/not a URL/i);
  });

  it('starts when pointed somewhere else', () => {
    expect(refuseToStart(8797, 'http://127.0.0.1:8787')).toBeNull();
  });
});

describe('P0-156: guardsWrites asks through the dev server, not of the guard', () => {
  it('is guarded when the header comes back through the rewrite', async () => {
    const { impl, asked } = fakeFetch({ [WRITE_GUARD_HEADER]: '8797' });
    const r = await guardsWrites(3460, impl as never);
    expect(r.guarded).toBe(true);
    // Asked of the DEV SERVER's port. Asking the guard directly would prove a
    // guard exists somewhere on the machine and nothing about where this
    // server's /api/v1 goes — which is the only question that matters.
    expect(asked).toEqual([`http://localhost:3460${WRITE_GUARD_PROBE_PATH}`]);
  });

  it('is NOT guarded when a real backend answers the probe instead', async () => {
    // A stale `next dev` reused by Playwright proxies to :8787, which 404s a
    // path no handler serves — and stamps no header.
    const { impl } = fakeFetch({}, 404);
    const r = await guardsWrites(3460, impl as never);
    expect(r.guarded).toBe(false);
    expect(r.how).toMatch(/404/);
    expect(r.how).toMatch(new RegExp(WRITE_GUARD_HEADER));
  });

  it('treats "could not tell" as NOT guarded', async () => {
    // A safety probe that reports unknown as safe is worse than no probe.
    const boom = async () => {
      throw new Error('ECONNREFUSED');
    };
    const r = await guardsWrites(3460, boom as never);
    expect(r.guarded).toBe(false);
    expect(r.how).toMatch(/ECONNREFUSED/);
  });
});

describe('P0-156: the port is declared once, like every other one (P4-8)', () => {
  it('declares the guard port with its own kind', () => {
    const entry = (PORTS as Record<string, { port: number; kind: string; why: string }>)
      .e2eWriteGuard;
    expect(entry, 'tools/qa/ports.json has no e2eWriteGuard entry').toBeTruthy();
    expect(entry.kind).toBe('write-guard');
    // Not a dev port and not the stub's: a Next server answering this would
    // make every guarded run unguarded and say nothing.
    const others = Object.entries(
      PORTS as Record<string, { port: number }>,
    ).filter(([k]) => k !== 'e2eWriteGuard');
    expect(others.map(([, e]) => e.port)).not.toContain(entry.port);
  });
});
