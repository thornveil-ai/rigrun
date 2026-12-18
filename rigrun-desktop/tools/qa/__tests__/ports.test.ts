// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-8 — two servers cannot claim one port.
//
// The incident: tools/qa/serve-static.mjs defaulted to 3459, the port
// playwright.reachability.config.ts gives the `surfaces` dev server. Playwright
// starts webServers with `reuseExistingServer`, which means "if anything
// answers, that is the server" — so a QA static server left over from an
// earlier session became the subject of the surfaces tests, and they spent a
// session measuring a static export built before the change under test. A
// planted crash "did not reproduce". No error, no warning, no port conflict:
// one server had it, the other never tried to bind.
//
// The port numbers now live in tools/qa/ports.json and this test is the thing
// that makes that a single source of truth rather than a fifth copy: it fails
// if two entries collide, if a config or script hardcodes a number instead of
// reading the file, and if the static server would agree to bind a dev port.
//
// The runtime half — that the server which ANSWERED is the kind expected — is
// tools/qa/warm-dev.mjs, which cannot be unit-tested against a live dev server
// here. Its decision procedure, `identify`, is tested below against fakes.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
// Plain ESM helper, typed by JSDoc in ports.mjs so both the .mjs tooling and
// this test see the same signatures.
import { PORTS, duplicatePorts, owner, assertMayBind, identify, STATIC_SERVER_HEADER } from '../ports.mjs';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

type Entry = { port: number; kind: string; why: string };
const entries = Object.entries(PORTS as Record<string, Entry>);

describe('port declarations (P4-8)', () => {
  it('declares each port exactly once', () => {
    expect(duplicatePorts()).toEqual([]);
  });

  it('gives every port an owner, a kind and a reason', () => {
    expect(entries.length).toBeGreaterThan(2);
    for (const [name, e] of entries) {
      expect(Number.isInteger(e.port), `${name} has no integer port`).toBe(true);
      // 'backend-stub' joined the two originals with P0-61: a port answered by
      // an API fixture, which is neither a dev server nor an export and must
      // not be claimable by either. Kinds are enumerated here rather than left
      // free-form because assertMayBind's whole decision is a kind comparison —
      // a typo'd kind would silently permit every binding it exists to refuse.
      // 'write-guard' joined with P0-156: a read-only proxy every harness
      // `next dev` server is pointed at, so no spec can write into the
      // developer's real backend. Fourth kind, same argument as the third —
      // assertMayBind's whole decision is a kind comparison.
      //
      // 'real-backend' joined with P0-1658, and it is the only kind that is
      // an ACTUAL rigrun-server.exe rather than a fixture standing in for one.
      // It exists because the rule "never bind an unregistered port" is
      // unusable until the registry names one a lane MAY bind: 61F needed a
      // backend, found no entry for one, chose :8799 — and the registry cannot
      // refuse what it has never heard of. tools/qa/start-backend.mjs is its
      // only reader and asserts the bind from the server's own BOOT_BOUND line.
      expect(
        ['next-dev', 'static', 'backend-stub', 'write-guard', 'real-backend'],
        `${name} has an unknown kind`,
      ).toContain(e.kind);
      // The reason is what tells the next person whether they may take the
      // port. A bare number is how four copies of one got out of step.
      expect(e.why.length, `${name} has no reason recorded`).toBeGreaterThan(20);
    }
  });

  it('refuses to start a static server on a port declared for next dev', () => {
    const dev = entries.find(([, e]) => e.kind === 'next-dev');
    expect(dev, 'no next-dev port declared to test against').toBeTruthy();
    let exited: number | null = null;
    assertMayBind(dev![1].port, 'static', (code: number) => {
      exited = code;
      return code;
    });
    expect(exited, `binding a static server to ${dev![0]} was allowed`).toBe(1);
  });

  it('allows an undeclared port', () => {
    // Someone experimenting on 4000 is not the failure mode. Answering a dev
    // server's port with a stale export is.
    expect(owner(4000)).toBeNull();
    let exited: number | null = null;
    assertMayBind(4000, 'static', (code: number) => {
      exited = code;
      return code;
    });
    expect(exited).toBeNull();
  });

  it('is the only place the ports are written', () => {
    // A hardcoded number in a config is how this defect happened: four files
    // each held their own copy and none could see the others. Searching for
    // the literals is crude and it is exactly the check that would have caught
    // it.
    const consumers = [
      'playwright.reachability.config.ts',
      'playwright.qa.config.ts',
      'tools/qa/serve-static.mjs',
      'tools/qa/warm-dev.mjs',
      // FINISH.md P0-1651. A SPEC is a consumer too, and leaving the list to
      // configs alone is the scope limit that read as coverage: qa-capture
      // seeded `rigrun_backend_url` with a literal for waves and nothing here
      // looked at it.
      'apps/desktop/e2e/qa-capture.spec.ts',
    ];
    const numbers = entries.map(([, e]) => String(e.port));
    const offences: string[] = [];
    for (const rel of consumers) {
      const src = read(rel);
      // Strip comments: the files explain the incident, and the explanation
      // names the numbers.
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|#)/.test(l))
        .join('\n');
      for (const n of numbers) {
        if (new RegExp(`(?<![\\d.])${n}(?![\\d.])`).test(code)) {
          offences.push(`${rel} hardcodes ${n} — read it from tools/qa/ports.json instead`);
        }
      }
    }
    expect(offences, offences.join('\n')).toEqual([]);
  });

  // FINISH.md P0-1651 — A FIXTURE NAMING AN ADDRESS NOBODY DECLARED IS
  // MEASURING WHOEVER HAPPENS TO BE THERE.
  //
  // `qa-capture.spec.ts` seeded `rigrun_backend_url = http://localhost:8099`
  // with the comment "Point at the backend that is actually running." Nothing
  // in this repository binds 8099 and it is absent from ports.json. Measured on
  // the owner's box: 8099 is held by `com.docker.backend.exe` and answers 200
  // `{"service":"development-service","status":"healthy"}` — so the screenshot
  // pass that produces this project's visual evidence had its readiness probe
  // answered by Docker Desktop. On a stranger's box it is a closed port and the
  // comment is false in the other direction.
  //
  // The rule above only catches a DECLARED number appearing in a consumer. It
  // cannot catch an UNDECLARED one, which is the direction this failed in, so
  // that is the direction asserted here.
  it('every backend address a spec seeds into the app is a declared port', () => {
    // EVERY file under e2e/ that seeds the address, found rather than listed.
    //
    // This was the single literal 'apps/desktop/e2e/qa-capture.spec.ts'. When
    // the seed moved into helpers/qa-backend.ts so qa-dead-controls could use
    // it too, the new seed site was outside the list and therefore unscanned --
    // a gate narrowing itself silently, which is the shape of defect this whole
    // file exists to catch. Derived from the directory, so the next file that
    // starts seeding is scanned the day it lands.
    const E2E = path.join(ROOT, 'apps', 'desktop', 'e2e');
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory()
          ? walk(path.join(dir, d.name))
          : /\.(ts|mts|mjs)$/.test(d.name)
            ? [path.relative(ROOT, path.join(dir, d.name)).split(path.sep).join('/')]
            : [],
      );
    const SPECS = walk(E2E).filter((rel) => read(rel).includes('rigrun_backend_url'));

    /**
     * Does this file's address trace back to the declaration?
     *
     * Directly, by importing ports.json -- or through ONE local import that
     * does. The hop is resolved and READ, never inferred from the name: a
     * helper called `ports-something` that reads a literal would pass a
     * name-based check and is exactly the thing being guarded against.
     */
    const readsPortsJson = (rel: string, depth = 0): boolean => {
      let src: string;
      try {
        src = read(rel);
      } catch {
        return false;
      }
      if (/from '.*tools\/qa\/ports\.json'/.test(src)) return true;
      if (depth > 0) return false;
      const dir = path.dirname(path.join(ROOT, rel));
      for (const m of src.matchAll(/from '(\.[^']+)'/g)) {
        const base = path.relative(ROOT, path.resolve(dir, m[1])).split(path.sep).join('/');
        for (const ext of ['.ts', '.mts', '.mjs', '']) {
          if (readsPortsJson(base + ext, depth + 1)) return true;
        }
      }
      return false;
    };
    const declared = new Set(entries.map(([, e]) => e.port));

    // THE ONE ADDRESS THAT IS NOT A FIXTURE'S: the product's own default.
    //
    // helpers/chat-backend.ts pins it so its route mocks intercept exactly
    // what the app reaches for unprompted. P0-1651 is about a spec naming a
    // port NOBODY declared and thereby measuring whoever happens to answer;
    // an address the product declares itself is the opposite case.
    //
    // Read out of the product rather than written here. A literal 8787 in
    // this file would be the fifth copy of a number, which is what ports.json
    // exists to prevent -- and it would keep passing after the product's
    // default moved, which is the failure mode that matters.
    const productDefault = read('apps/desktop/src/lib/api.ts').match(
      /DEFAULT_BACKEND_URL\s*=\s*'([^']+)'/,
    )?.[1];
    expect(
      productDefault,
      "could not read DEFAULT_BACKEND_URL out of apps/desktop/src/lib/api.ts, so this " +
        'gate cannot tell the product default from an invented address. Teach it the ' +
        'new shape rather than deleting the check.',
    ).toBeTruthy();
    const productDefaultPort = Number(new URL(productDefault as string).port);
    const offences: string[] = [];
    let seedSites = 0;

    for (const rel of SPECS) {
      const src = read(rel);

      // EVERY http address this file spells out, wherever it spells it.
      //
      // This used to check only the seed's own ARGUMENT, and only when that
      // argument was a quoted literal; a computed one was waved through on the
      // strength of the file importing ports.json somewhere. That is a
      // statement about an import, not about an address, and it has a hole you
      // can drive the original incident through: a file may read ports.json and
      // seed an invented literal on the next line.
      //
      // PROVED RATHER THAN REASONED. With `pointAppAtQaBackend` edited to seed
      // 'http://localhost:9099' -- a port nothing in this repo declares, which
      // is P0-1651 again with a different number -- this file reported 10
      // passed. So the address is what is checked now, in every scanned file.
      for (const m of src.matchAll(/['"`](https?:\/\/[^'"`$\s]+)['"`]/g)) {
        const url = m[1];
        let port: number;
        try {
          port = Number(new URL(url).port || (url.startsWith('https') ? 443 : 80));
        } catch {
          continue; // not an address this gate can reason about
        }
        if (port === productDefaultPort || declared.has(port)) continue;
        offences.push(
          `${rel} names ${url}, and ${port} is neither declared in tools/qa/ports.json ` +
            `nor the product's own default (${productDefault}). Whatever is listening there ` +
            "becomes the subject of the pass, and on the owner's box that was " +
            'com.docker.backend.exe answering 200 {"service":"development-service"}.',
        );
      }

      // And the seed itself still has to come from somewhere traceable -- a
      // file that names no address at all reads its value from a module, and
      // that module must be ports.json, directly or one import away.
      for (const m of src.matchAll(/rigrun_backend_url['"]\s*,\s*([^)]+?)\s*\)/g)) {
        seedSites += 1;
        const arg = m[1].trim();
        const isLiteral = /^['"`]https?:\/\//.test(arg);
        if (isLiteral) continue; // already judged by the address scan above
        const namesAnAddress = /['"`]https?:\/\//.test(src);
        if (!readsPortsJson(rel) && !namesAnAddress) {
          offences.push(
            `${rel} seeds rigrun_backend_url from \`${arg}\`, names no address of its own, ` +
              'and neither it nor any module it imports reads tools/qa/ports.json. The ' +
              'address it points the app at is not traceable to any declaration.',
          );
        }
      }
    }

    // Positive control: if the seed moves to a shape this scan does not match,
    // it must fail HERE rather than pass over a spec it never read.
    expect(
      seedSites,
      'no rigrun_backend_url seed was found under apps/desktop/e2e (scanned: ' +
        (SPECS.join(', ') || 'nothing') +
        '). ' +
        '. Either the seed moved — teach this scan its new shape — or it was removed, in ' +
        'which case remove this case with it.',
    ).toBeGreaterThan(0);
    expect(offences, offences.join('\n')).toEqual([]);
  });
});

describe('identify() (P4-8)', () => {
  const res = (headers: Record<string, string>, ok = true, status = 200) => ({
    ok,
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    text: async () => '',
  });

  it('is certain when our own static server answers', async () => {
    const fake = async () => res({ [STATIC_SERVER_HEADER]: 'serving out-qa' });
    const r = await identify(3999, fake);
    expect(r.what).toBe('static');
  });

  it('reads a dev server from the unhashed entry chunk', async () => {
    const fake = async (url: string) =>
      url.endsWith('main-app.js') ? res({}) : res({});
    const r = await identify(3999, fake);
    expect(r.what).toBe('next-dev');
  });

  it('says "other", not "wrong", when its own probe stops working', async () => {
    // P4-9's rule applied here: the dev-server signal is INFERRED from a
    // filename Next does not promise. If that filename changes, this must
    // report that it could not tell — never that the server is wrong.
    const fake = async (url: string) =>
      url.endsWith('main-app.js') ? res({}, false, 404) : res({});
    const r = await identify(3999, fake);
    expect(r.what).toBe('other');
    expect(r.how).toContain('404');
  });

  it('reports nothing listening as nothing, not as a wrong server', async () => {
    const fake = async () => {
      throw new Error('ECONNREFUSED');
    };
    const r = await identify(3999, fake);
    expect(r.what).toBe('nothing');
  });
});
