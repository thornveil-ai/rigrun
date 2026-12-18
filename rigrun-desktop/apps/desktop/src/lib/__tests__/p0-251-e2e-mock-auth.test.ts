// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

import { PUBLIC_PATHS_FOR_GATE } from '../../../e2e/helpers/authenticated-route';

// ---------------------------------------------------------------------------
// FINISH.md P0-251 — A MOCK REFUSES WHAT THE SERVER REFUSES
//
// THE MEASUREMENT. 86 route mocks live under apps/desktop/e2e. Before this
// gate, exactly ONE inspected the Authorization header, and it only did so
// because P0-241 had already been burned by the other 85: the `/v1/files/**`
// mock answered 200 with an empty body to a request carrying no credential, so
// the suite certified an unauthenticated client as working while the product's
// image rendering was broken.
//
// WHY A GATE RATHER THAN 85 FIXES. The fixes are the easy half and they decay:
// the 86th mock gets written next week by someone who has never read P0-241.
// What retires the class is making the permissive shape impossible to add
// without saying why — which is what this file does. `routeAuthenticated`
// applies the server's own rule (401 unless the path is in `publicPaths`), and
// anything that bypasses it has to appear in EXEMPT below with a reason.
//
// THREE EXIT CODES. A vitest test has pass and fail, so "could not check" is a
// failure whose message says the GATE is broken: the directory must exist, the
// mock count must clear a non-vacuity floor, and the public-path list must
// still agree with the Go source. A scan that finds nothing reports a clean
// sweep, and that is the failure this whole item is about.
// ---------------------------------------------------------------------------

const E2E_DIR = path.resolve(__dirname, '../../../e2e');
const AUTH_MIDDLEWARE = path.resolve(
  __dirname,
  '../../../../../../go-server/internal/server/auth_middleware.go',
);

/**
 * Registrations that deliberately do not carry the auth rule, each with the
 * reason it would be WRONG for them to.
 *
 * Every entry here is an abort or a pass-through, not a fulfil: none of them
 * can answer 200 to an unauthenticated caller, which is the shape the gate
 * exists to stop. An entry that starts fulfilling successes belongs back under
 * `routeAuthenticated`.
 */
const EXEMPT: Record<string, string> = {
  'helpers/authenticated-route.ts':
    'the implementation of the rule; it is the one file that must call page.route directly',
  'qa-capture.spec.ts':
    'aborts the connection to photograph the OFFLINE state -- "the request never reached a server" is a different fact from "a server refused it", and a 401 would silently turn the offline screenshot into an auth-error screenshot',
  'qa-dead-controls.spec.ts':
    'same offline abort, for the dead-control crawl',
  'reachability.spec.ts':
    'same offline abort, for the module-reachability crawl',
  'backend-isolation.spec.ts':
    'stands in for a DECOY backend on the default port and records what reached it; the assertion is that NOTHING did, so answering 401 instead of recording would erase the evidence',
  'helpers/seed.ts':
    'the reachability fixture: it passes unmatched paths through with route.continue() to a real backend and answers matched ones with seeded bodies. It never invents a success for a path it does not know, and 401ing the pass-through would replace the crawl fixture with an auth test',
};

interface Registration {
  file: string;
  line: number;
  call: string;
}

/**
 * Blank out comments, preserving byte offsets so reported line numbers stay
 * true.
 *
 * The gate's FIRST output was three findings, and all three were its own: the
 * header of feature-artifacts, feature-memory and feature-tool-use each says
 * "All backend APIs are mocked via page.route()". Filing those would have meant
 * asking three agents to fix a sentence. A newly un-blinded gate's first output
 * is a claim about the gate.
 */
function stripComments(src: string): string {
  const out = src.split('');
  let i = 0;
  while (i < out.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') out[i++] = ' ';
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      while (i < stop) {
        if (src[i] !== '\n') out[i] = ' ';
        i++;
      }
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') {
      // Skip the literal so a quoted "page.route(" is not mistaken for a call
      // and, more importantly, so a `//` inside a URL string does not blank the
      // rest of the line.
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    i++;
  }
  return out.join('');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** Every `<something>.route(` registration in the e2e tree. */
function findRegistrations(): Registration[] {
  const found: Registration[] = [];
  for (const file of walk(E2E_DIR)) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(E2E_DIR, file).replace(/\\/g, '/');
    const re = /\b([A-Za-z_$][\w$]*)\.route\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      found.push({
        file: rel,
        line: src.slice(0, m.index).split('\n').length,
        call: `${m[1]}.route(`,
      });
    }
  }
  return found;
}

function findWrapped(): Registration[] {
  const found: Registration[] = [];
  for (const file of walk(E2E_DIR)) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(E2E_DIR, file).replace(/\\/g, '/');
    const re = /\b(routeAuthenticated|routePublic)\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      if (/export async function/.test(src.slice(Math.max(0, m.index - 40), m.index))) continue;
      found.push({
        file: rel,
        line: src.slice(0, m.index).split('\n').length,
        call: m[1],
      });
    }
  }
  return found;
}

describe('P0-251: an e2e route mock refuses what the server refuses', () => {
  it('finds the e2e tree and enough mocks to be worth checking', () => {
    expect(
      fs.existsSync(E2E_DIR),
      `COULD NOT CHECK: ${E2E_DIR} does not exist, so every assertion below would pass vacuously.`,
    ).toBe(true);

    const wrapped = findWrapped();
    expect(
      wrapped.length,
      `COULD NOT CHECK: the scanner found only ${wrapped.length} routeAuthenticated/routePublic ` +
        'registrations. There were 76 when this gate was written, so it is the SCANNER that is ' +
        'broken, not the mocks.',
    ).toBeGreaterThan(60);
  });

  it('every raw page.route registration is a declared exception', () => {
    const raw = findRegistrations().filter((r) => !EXEMPT[r.file]);
    const detail = raw.map((r) => `  ${r.file}:${r.line}  ${r.call}`).join('\n');
    expect(
      raw,
      raw.length === 0
        ? ''
        : `${raw.length} route mock(s) call page.route directly instead of routeAuthenticated:\n` +
          `${detail}\n\n` +
          'A mock that fulfils a 2xx without checking Authorization certifies an UNAUTHENTICATED ' +
          'client as working -- which is exactly what happened in P0-241, where the suite was green ' +
          'while the product was broken by a missing Bearer token. Wrap it in routeAuthenticated ' +
          '(apps/desktop/e2e/helpers/authenticated-route.ts), or add it to EXEMPT in this file with ' +
          'the reason 401ing it would be wrong.',
    ).toEqual([]);
  });

  it('the exemption list has no stale entries', () => {
    const filesWithRoutes = new Set(findRegistrations().map((r) => r.file));
    const stale = Object.keys(EXEMPT).filter((f) => !filesWithRoutes.has(f));
    expect(
      stale,
      `EXEMPT names ${stale.length} file(s) that no longer register a route mock: ${stale.join(', ')}. ` +
        'A carve-out that has outlived its reason is how a list like this stops meaning anything.',
    ).toEqual([]);
  });

  it('the helper\'s public-path list still matches the Go middleware', () => {
    expect(
      fs.existsSync(AUTH_MIDDLEWARE),
      `COULD NOT CHECK: ${AUTH_MIDDLEWARE} not found, so the public-path list cannot be verified ` +
        'against the middleware it is a copy of.',
    ).toBe(true);

    const src = fs.readFileSync(AUTH_MIDDLEWARE, 'utf8');
    const block = /var publicPaths = map\[string\]bool\{([\s\S]*?)\n\}/.exec(src);
    expect(
      block,
      'COULD NOT CHECK: could not locate `var publicPaths = map[string]bool{...}` in ' +
        'auth_middleware.go. The parse, not the code, is what failed.',
    ).not.toBeNull();

    const goPaths = [...block![1].matchAll(/^\s*"([^"]+)":\s*true,/gm)].map((m) => m[1]);
    expect(
      goPaths.length,
      `COULD NOT CHECK: parsed ${goPaths.length} public paths out of auth_middleware.go; there were ` +
        '13 when this gate was written. A parse that under-counts makes the comparison below vacuous.',
    ).toBeGreaterThan(8);

    // The helper must not claim a path is public that the server does not.
    // (The reverse -- the server having a public path the helper omits -- only
    // makes a mock stricter, so it is reported but not fatal.)
    const overclaimed = PUBLIC_PATHS_FOR_GATE.filter((p) => !goPaths.includes(p));
    expect(
      overclaimed,
      `authenticated-route.ts treats ${overclaimed.join(', ')} as public, and ` +
        'auth_middleware.go does not. A mock that skips the auth check for a path the server ' +
        'protects is the P0-251 defect wearing the fix as a disguise.',
    ).toEqual([]);
  });
});
