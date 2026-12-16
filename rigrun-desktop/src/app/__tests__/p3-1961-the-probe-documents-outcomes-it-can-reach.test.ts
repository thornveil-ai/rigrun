// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1961 — a load-bearing comment that asserted the opposite of the
 * code, justifying a branch that cannot run.
 *
 * `page.tsx`'s `AuthProbe` documentation read: "`/v1/desktop/config` is not in
 * the server's `publicPaths`, so a refusal IS the answer: auth is on." The Go
 * source says the opposite — `auth_middleware.go` lists
 * `"/v1/desktop/config": true` in `publicPaths`, moved there by P3-163 with a
 * comment explaining why a capability probe must be answerable before you have
 * a credential. Measured on an auth-ON shipped binary: no token -> 200, bad
 * token -> 200, control `/api/v1/conversations` with no token -> 401.
 *
 * So `{status:'required', because:'refused'}` is unreachable against this
 * server, and the probe rests entirely on `auth_enabled` in the 200 body. It
 * still ANSWERS correctly — a missing field defaults to required — but for a
 * reason the code denies, which is the condition under which the next reader
 * changes the wrong thing.
 *
 * WHY THIS TEST READS SOURCE, when P3-1942 says a gate that greps proves only a
 * name. Because the SUBJECT here is a name: whether one string key is present
 * in one Go map literal. There is no behaviour to run that would distinguish
 * "public by design" from "public by accident" — the runtime 200 is identical
 * either way. A behavioural test lives next door in the Go suite; this one's
 * whole job is to make the two documents move together, and it fails the day
 * the path leaves publicPaths so the comment gets rewritten instead of rotting.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const MIDDLEWARE = path.join(REPO, 'go-server', 'internal', 'server', 'auth_middleware.go');
const PAGE = path.resolve(__dirname, '..', 'page.tsx');

function publicPaths(src: string): string[] {
  // The map literal is `var publicPaths = map[string]bool{ "...": true, ... }`.
  // Parsed rather than grepped for one key, so a gate over an EMPTY parse is
  // impossible: the floor below is what stops this passing by reading nothing.
  const start = src.indexOf('publicPaths');
  if (start < 0) return [];
  const open = src.indexOf('{', start);
  const body = src.slice(open, src.indexOf('\n}', open));
  return [...body.matchAll(/"([^"]+)"\s*:\s*true/g)].map((m) => m[1]);
}

describe('P3-1961 the auth probe documents the outcomes it can reach', () => {
  const goSrc = readFileSync(MIDDLEWARE, 'utf8');
  const paths = publicPaths(goSrc);

  it('parsed the server publicPaths map — a gate over an empty list proves nothing', () => {
    expect(paths.length, 'publicPaths did not parse; this file is now vacuous').toBeGreaterThan(3);
  });

  it('/v1/desktop/config is public, so a 401 from it is not the probe answer', () => {
    expect(
      paths,
      'the config endpoint left publicPaths — page.tsx now documents a reachable ' +
        "'refused' branch again, and its comment must be rewritten to say so",
    ).toContain('/v1/desktop/config');
  });

  it('page.tsx no longer claims the endpoint is NOT public', () => {
    const page = readFileSync(PAGE, 'utf8');
    expect(
      // Whitespace-tolerant: the claim wraps across two comment lines, and a
      // plain substring check silently passed because of it -- this gate's own
      // first draft was vacuous for exactly one newline's worth of reason.
      /is\s+not\s+in\s+the\s+server/.test(page.replace(/^\s*\*/gm, '')),
      "page.tsx still asserts /v1/desktop/config is not in publicPaths, which auth_middleware.go contradicts",
    ).toBe(false);
  });

  it("the 'refused' outcome is still handled, because a proxy can refuse", () => {
    const page = readFileSync(PAGE, 'utf8');
    expect(
      page.includes("because: 'refused'"),
      'the refusal branch was deleted; an intermediary that 401s is then an unreachable server',
    ).toBe(true);
  });
});
