// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-362 — the vitest driver for "a client deadline is derived from
 * the server's".
 *
 * The narrow pin for the two defects that started this is
 * `p0-360-long-calls-get-long-budgets.test.ts`, and it asserts an OPTION rather
 * than an elapsed time because both defects need a SLOW REAL DEPENDENCY to
 * manifest and a mocked backend returns in milliseconds (P3-502). This file is
 * the general instrument that row named as its successor: every
 * `apiFetch`/`apiFetchRaw` call site in the tree, measured against what the Go
 * handler behind it says it will spend.
 *
 * ONE IMPLEMENTATION, TWO ENTRY POINTS. The logic lives in
 * `scripts/lib/long-call-budgets.mjs` and `scripts/long-call-gate.mjs` is the
 * CLI that `npm run check` runs — because a vitest test has two outcomes and
 * this gate has three, and "the Go walk lost its subject" must not come out as
 * the same red as "your call site inherited 30 s".
 *
 * THE ADVERSARIAL HALF IS THE POINT. Five source-reading gates in this effort
 * have been caught matching their own prose, every one found by reverting a fix
 * or by a purpose-built fixture and never by running the gate. So this file
 * scores BOTH halves of the analyser against inputs built to fool them, and
 * scores the reverted scanner against the same inputs so that a green run here
 * is a measurement rather than an assertion.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  apiCallSitesIn,
  auditTree,
  buildGoModelFromSources,
  clientDefaultsFrom,
  goStreamsIn,
  indexGoFunctions,
  goRoutes,
  pathMatchesPattern,
  requestPathOf,
  serverBudgetFor,
  serverStreamsFor,
  MIN_CALL_SITES,
  MIN_GO_FUNCTIONS,
  MIN_GO_ROUTES,
} from '../../../../../scripts/lib/long-call-budgets.mjs';
import { stripGoComments, stripGoPreservingLines } from '../../../../../scripts/lib/go-source.mjs';
import {
  REPO_ROOT,
  rendererSourceRoots,
  uncoveredWorkspacePackages,
} from '../../../../../tools/source-roots.mjs';

const GO_ROOT = path.resolve(REPO_ROOT, '..', 'go-server');
const API_SOURCE = path.join(REPO_ROOT, 'apps', 'desktop', 'src', 'lib', 'api.ts');
const FIXTURES = path.join(REPO_ROOT, 'tools', 'qa', 'fixtures');
const GO_TRAP = path.join(FIXTURES, 'p0-362-go-source-that-lies.go.txt');
const TS_TRAP = path.join(FIXTURES, 'p0-362-client-source-that-lies.ts.txt');

const read = (p: string) => fs.readFileSync(p, 'utf8').split('\r\n').join('\n');

function scanRoots(): string[] {
  const roots = [...rendererSourceRoots()];
  if (fs.existsSync(path.join(REPO_ROOT, 'electron'))) roots.push('electron');
  return roots;
}

let cached: ReturnType<typeof auditTree> | null = null;
const audit = () => {
  if (!cached) {
    cached = auditTree({
      repoRoot: REPO_ROOT,
      goRoot: GO_ROOT,
      roots: scanRoots(),
      apiSourcePath: API_SOURCE,
    });
  }
  return cached;
};

// ---------------------------------------------------------------------------
// The adversarial fixtures — the Go half
// ---------------------------------------------------------------------------

describe('P0-362 — the Go scanner, given source written to fool it', () => {
  it('the fixture still carries every trap, so a green run below is not an empty one', () => {
    // THE MUTATION-APPLIED CHECK. P3-500's `\b` landed as nine 0x08 bytes and
    // produced a false clean; a fixture that lost its content makes every
    // expectation after it pass by measuring nothing.
    const raw = read(GO_TRAP);
    expect(raw).toContain('trap-line-comment');
    expect(raw).toContain('trap-block-comment');
    expect(raw).toContain('trap-raw-string');
    expect(raw).toContain('900*time.Second');
    expect(raw).toContain('"budget {"');
    expect(raw).toContain('for _, prefix := range []string{"/v1", "/api/v1"}');
    expect(raw.split('func ').length - 1).toBeGreaterThanOrEqual(7);
  });

  it('reports NO route from a line comment, a block comment or a raw string', () => {
    const model = buildGoModelFromSources({ 'trap.go': read(GO_TRAP) });
    const patterns = model.routes.map((r: { pattern: string }) => r.pattern);
    expect(patterns).not.toContain('GET /v1/trap-line-comment');
    expect(patterns).not.toContain('POST /v1/trap-block-comment');
    expect(patterns).not.toContain('GET /v1/trap-raw-string');
    expect(patterns).toContain('GET /v1/real-slow');
    expect(patterns).toContain('POST /v1/real-stream');
  });

  it('FALSIFICATION: the same scan over RAW source invents three routes that do not exist', () => {
    // The revert, in-test: `goRoutes` reading source whose comments were never
    // blanked. This is the P3-497 defect reproduced on demand — a comment
    // reading `s.route(...)` is indistinguishable from code calling it.
    const raw = read(GO_TRAP);
    const naive = goRoutes(new Map([['t', [{ file: 't', body: raw, skeleton: raw, recv: '' }]]]));
    const invented = naive
      .map((r: { pattern: string }) => r.pattern)
      .filter((p: string) => p.includes('trap-'));
    expect(
      invented,
      'a scan over raw Go source must fabricate routes from prose — if it does not, this ' +
        'fixture has stopped containing the trap and proves nothing about the real scanner',
    ).toHaveLength(3);
  });

  it('FALSIFICATION: a brace counter that can see string literals hands one handler another handler’s body', () => {
    // The revert: skeleton = comment-blanked source with the STRING LITERALS
    // LEFT IN, which is what the first version of this gate did. `handleRealSlow`
    // then never closes on its own `}` and swallows `handleRealStream`.
    const raw = read(GO_TRAP);
    const blanked = stripGoComments(raw);
    const broken = indexGoFunctions(new Map([['t', blanked]]), new Map([['t', blanked]]));
    const fixed = indexGoFunctions(
      new Map([['t', blanked]]),
      new Map([['t', stripGoPreservingLines(raw)]]),
    );

    const bodyOf = (idx: Map<string, Array<{ body: string }>>, n: string) => idx.get(n)?.[0]?.body ?? '';

    expect(
      goStreamsIn(bodyOf(broken, 'handleRealSlow')),
      'the reverted counter must report the plain-JSON handler as a STREAMING one, ' +
        'because it has eaten the streaming handler that follows it',
    ).not.toHaveLength(0);
    expect(goStreamsIn(bodyOf(fixed, 'handleRealSlow'))).toHaveLength(0);

    expect(
      broken.has('templateNoise'),
      'and it must lose the function whose literals are unbalanced entirely',
    ).toBe(false);
    expect(fixed.has('templateNoise')).toBe(true);
  });

  it('reads a budget only from the REQUEST’s context, never from a detached one', () => {
    const model = buildGoModelFromSources({ 'trap.go': read(GO_TRAP) });
    const byPath = (p: string) => model.routes.find((r: { path: string }) => r.path === p);

    expect(serverBudgetFor(model, byPath('/v1/real-slow')).ms).toBe(90_000);
    expect(serverBudgetFor(model, byPath('/v1/real-fast')).ms).toBe(0);
    // Ten minutes, on context.Background(), inside a goroutine. It outlives the
    // response and bounds nothing the client waits on.
    expect(
      serverBudgetFor(model, byPath('/v1/real-detached')).ms,
      'a background timeout is not this route’s budget',
    ).toBe(0);
  });

  it('resolves a concatenated pattern and a named duration — P3-488’s blind spot', () => {
    const model = buildGoModelFromSources({ 'trap.go': read(GO_TRAP) });
    const patterns = model.routes.map((r: { pattern: string }) => r.pattern);
    // ONE registration inside a two-element range loop, both spellings.
    expect(patterns).toContain('GET /v1/real-prefixed');
    expect(patterns).toContain('GET /api/v1/real-prefixed');
    const route = model.routes.find((r: { path: string }) => r.path === '/v1/real-prefixed');
    expect(serverBudgetFor(model, route).ms, 'trapDuration = 700 * time.Second').toBe(700_000);
  });

  it('separates a handler that ALWAYS streams from one that only MAY', () => {
    const model = buildGoModelFromSources({ 'trap.go': read(GO_TRAP) });
    const stream = model.routes.find((r: { path: string }) => r.path === '/v1/real-stream');
    const fast = model.routes.find((r: { path: string }) => r.path === '/v1/real-fast');
    expect(serverStreamsFor(model, stream, 0).length).toBeGreaterThan(0);
    expect(serverStreamsFor(model, fast, 1)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// The adversarial fixtures — the client half
// ---------------------------------------------------------------------------

describe('P0-362 — the client census, given source written to fool it', () => {
  it('the fixture still carries every trap', () => {
    const raw = read(TS_TRAP);
    expect(raw).toContain("import { apiFetch as call, apiFetchRaw } from '@/lib/api';");
    expect(raw).toContain("from '@/features/somewhere/else'");
    expect(raw).toContain('function apiFetch(path: string');
    expect(raw).toContain("const DOC = \"apiFetch('/orchestrator/discover', {})\";");
  });

  it('counts the four real transport calls and none of the seven decoys', () => {
    const sites = apiCallSitesIn('fixture.ts', read(TS_TRAP));
    expect(sites).toHaveLength(4);
    const paths = sites.map((s: unknown) => requestPathOf(s));
    expect(paths).toContain('/api/v1/orchestrator/stack');
    expect(paths).toContain('/api/v1/orchestrator/builds/*/test');
    expect(paths).toContain('/api/v1/models/local/pull');
    // getFileApiBase() is the /v1 prefix, not /api/v1.
    expect(paths).toContain('/v1/files/x/text');
  });

  it('follows the import ALIAS, and refuses a local function of the same name', () => {
    const sites = apiCallSitesIn('fixture.ts', read(TS_TRAP));
    // Three of the four real calls are written `call(...)`. An identifier-keyed
    // census finds none of them; a census keyed on the BINDING finds all three.
    expect(sites.filter((s: { callee: string }) => s.callee === 'call')).toHaveLength(3);
    // …and the two decoys — a locally declared `apiFetch` and one imported from
    // a different module — are not transport calls and are not counted.
    expect(
      sites.some((s: { line: number }) => s.line < 50),
      'every real call in the fixture is below line 50; anything above it came from a ' +
        'comment, a string literal, or a declaration',
    ).toBe(false);
  });

  it('FALSIFICATION: the regex census this replaced scores 7 matches and finds 1 of the 4 real calls', () => {
    // The revert: `\bapiFetch(Raw)?\s*(<...>)?\s*\(` over the whole file, which
    // is the shape every gate in this repo used before P0-284.
    const raw = read(TS_TRAP);
    const naive = raw.match(/\bapiFetch(?:Raw)?\s*(?:<[^>]*>)?\s*\(/g) ?? [];
    expect(
      naive.length,
      'the regex must match the line comment, the block comment, the string literal, the ' +
        'template literal, the local declaration, the decoy call and the one real ' +
        'apiFetchRaw — if it does not, the fixture has stopped being adversarial',
    ).toBe(7);
    // And of the four REAL call sites it finds exactly one: the three written
    // through the alias are invisible to it. Six wrong, three missed.
    const real = apiCallSitesIn('fixture.ts', raw);
    expect(real.filter((s: { callee: string }) => s.callee === 'apiFetchRaw')).toHaveLength(1);
    expect(real).toHaveLength(4);
  });

  it('resolves an arithmetic budget, and a template path to a single-segment wildcard', () => {
    const sites = apiCallSitesIn('fixture.ts', read(TS_TRAP));
    const build = sites.find((s: unknown) => requestPathOf(s) === '/api/v1/orchestrator/builds/*/test');
    expect(build.timeoutMs, '5 * 60_000').toBe(300_000);
    expect(pathMatchesPattern('/api/v1/orchestrator/builds/*/test', '/v1/orchestrator/builds/{id}/test')).toBe(true);
    // A wildcard segment does not swallow a path separator — otherwise
    // `/v1/models` would match `/v1/models/local/pull` and every budget would
    // be read off the wrong handler.
    expect(pathMatchesPattern('/api/v1/models', '/v1/models/local/pull')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The cross-module pin — P3-361's shape
// ---------------------------------------------------------------------------

describe('P0-362 — the real tree', () => {
  it('COULD CHECK: the walk still has a subject', () => {
    const r = audit();
    // P3-499: a census that has lost its subject says so rather than reporting
    // clean. If this list is non-empty the verdicts below mean nothing, so it
    // is asserted FIRST and by itself.
    expect(r.blockers, r.blockers.join('\n')).toEqual([]);
    expect(r.model.routes.length).toBeGreaterThanOrEqual(MIN_GO_ROUTES);
    expect(r.model.functions.size).toBeGreaterThanOrEqual(MIN_GO_FUNCTIONS);
    expect(r.sites.length).toBeGreaterThanOrEqual(MIN_CALL_SITES);
    expect(uncoveredWorkspacePackages(scanRoots())).toEqual([]);
  });

  it('reads the two client defaults out of the transport rather than restating them', () => {
    const d = clientDefaultsFrom(fs.readFileSync(API_SOURCE, 'utf8'), API_SOURCE);
    expect(
      typeof d.DEFAULT_TIMEOUT_MS,
      'every verdict is calibrated against this number; if it cannot be read there are no verdicts',
    ).toBe('number');
    expect(typeof d.STREAMING_TIMEOUT_MS).toBe('number');
    expect(d.STREAMING_TIMEOUT_MS ?? 0).toBeGreaterThan(d.DEFAULT_TIMEOUT_MS ?? 0);
  });

  it('still finds P0-360’s own endpoint at 90 s in the Go source', () => {
    // THE CROSS-MODULE PIN. P0-360 was fixed by hand against a number read out
    // of orchestrator_api.go. This fails the day that number moves and nobody
    // revisits the client, which is the whole of P3-361: name the assumption,
    // bound it, and make the tree fail when it expires.
    const r = audit();
    const gate = r.model.routes.find(
      (x: { path: string }) => x.path === '/v1/orchestrator/agentic-gate',
    );
    expect(gate, 'GET /v1/orchestrator/agentic-gate is no longer registered').toBeTruthy();
    expect(serverBudgetFor(r.model, gate).ms).toBe(90_000);

    const site = r.sites.find(
      (s: { file: string }) => s.file.endsWith('features/orchestrator/api.ts') && requestPathOf(s)?.includes('agentic-gate'),
    );
    expect(site, 'fetchAgenticGate no longer calls apiFetch with a resolvable path').toBeTruthy();
    expect(site.timeoutMs, 'P0-360’s fix').toBeGreaterThan(90_000);
  });

  it('P0-361’s pull is still declared as a stream, from BOTH sides', () => {
    const r = audit();
    const pull = r.model.routes.find((x: { path: string }) => x.path === '/v1/models/local/pull');
    expect(pull).toBeTruthy();
    expect(serverStreamsFor(r.model, pull, 0).length, 'handlePullModel still opens an SSE stream').toBeGreaterThan(0);
    const site = r.sites.find((s: unknown) => requestPathOf(s)?.endsWith('/models/local/pull'));
    expect(site.streaming || (site.timeoutMs ?? 0) >= (r.defaults.STREAMING_TIMEOUT_MS ?? 0)).toBe(true);
  });

  it('no call site inherits the default against an endpoint the server says is slow', () => {
    const r = audit();
    const lines = r.violations.map(
      (v: { rule: string; site: { file: string; line: number }; requestPath: string; detail: string }) =>
        `${v.rule} ${v.site.file}:${v.site.line} ${v.requestPath}\n    ${v.detail}`,
    );
    expect(
      lines,
      'each of these is one missing argument, exactly as P0-360 and P0-361 were. ' +
        '`timeoutMs` and `streaming` both already exist on RequestOptions.',
    ).toEqual([]);
  });

  it('EXIT 2 IS REACHABLE: each way of losing the subject produces a blocker, not a clean run', () => {
    // A "could not check" branch that is never exercised is itself a vacuous
    // claim — P3-499's whole point is that the gate REFUSES rather than
    // reporting clean from an instrument that has lost its subject, and the
    // only way to know that works is to take the subject away.
    const base = {
      repoRoot: REPO_ROOT,
      goRoot: GO_ROOT,
      roots: scanRoots(),
      apiSourcePath: API_SOURCE,
    };

    const noGo = auditTree({ ...base, goRoot: path.join(REPO_ROOT, '..', 'go-server-that-is-not-there') });
    expect(noGo.blockers.join('\n')).toMatch(/Go route registrations found \(floor/);
    expect(noGo.violations, 'and it must give NO verdicts while blocked').toEqual([]);

    const noTransport = auditTree({ ...base, apiSourcePath: path.join(REPO_ROOT, 'no-such-api.ts') });
    expect(noTransport.blockers.join('\n')).toMatch(/DEFAULT_TIMEOUT_MS \/ STREAMING_TIMEOUT_MS could not be read/);
    expect(noTransport.violations).toEqual([]);

    const noRoots = auditTree({ ...base, roots: [] });
    expect(noRoots.blockers.join('\n')).toMatch(/call sites found \(floor/);
    expect(noRoots.violations).toEqual([]);
  });

  it('records what it could NOT check, rather than counting it clean', () => {
    const r = audit();
    // P3-297: an unknown value is absent, not matching. These are call sites
    // whose path is supplied by the caller as an already-absolute URL, so there
    // is no route to read a budget from. They are reported by the CLI, they are
    // not passes, and the count may not silently grow past the point where the
    // "clean" number stops meaning anything.
    expect(r.unchecked.length).toBeLessThan(r.sites.length / 4);
    for (const u of r.unchecked) expect(u.why).toMatch(/not resolvable|no Go route|not found|not readable/);
  });
});
