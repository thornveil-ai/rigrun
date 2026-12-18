// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-156 — the gate that keeps a Playwright dev server off a real
// backend, driven against fixture trees.
// ---------------------------------------------------------------------------
//
// The claim being held here is not "the current four configs are pinned" — the
// gate says that on every `npm run check`, and a test that only re-asserted it
// would pass for as long as nobody added a fifth. The claim is about the SHAPE
// OF THE FAILURE: the exact edits somebody would plausibly make, each producing
// a finding rather than a silent pass.
//
//   - a NEW config that starts `next dev` and forgets the pin  (the real case:
//     a config is copied from the one that already existed)
//   - the pin DELETED from an existing config                  (the decay case)
//   - the pin present but pointed at a dev port, or typed as a bare number
//   - a webServer running a program the gate has never heard of
//
// Every one of those is a file somebody ADDS or EDITS without reading a header,
// which is the bypass this whole item exists to close. So they are exercised as
// files, in a temp tree, rather than described in a comment.
//
// No child process: `audit(root)` is exported for exactly this reason. A gate
// whose own test has to spawn `node` lands in the system lane (vitest.lanes.ts),
// and a safety check that is slow enough to be skipped is worth nothing.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audit, CannotCheck } from '../../../scripts/e2e-write-gate.mjs';

let root: string;

/** ports.json as the real one is shaped, trimmed to what the gate reads. */
const PORTS_JSON = {
  $comment: ['fixture'],
  app: { port: 3456, kind: 'next-dev', why: 'the app, as in the real declaration file' },
  e2e: { port: 3460, kind: 'next-dev', why: 'the default feature suite, as in the real file' },
  qaStatic: { port: 3457, kind: 'static', why: 'the static QA server, as in the real file' },
  e2eWriteGuard: { port: 8797, kind: 'write-guard', why: 'the read-only proxy, as in the real file' },
  backendIsolationStub: { port: 8796, kind: 'backend-stub', why: 'the API stub, as in the real file' },
};

function write(rel: string, body: string) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, 'utf8');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'p0156-'));
  write('tools/qa/ports.json', JSON.stringify(PORTS_JSON, null, 2));
  write('tools/qa/write-guard.mjs', '// fixture guard\n');
  write(
    'playwright.write-guard.ts',
    [
      "import PORTS from './tools/qa/ports.json';",
      'export const WRITE_GUARD_PORT = PORTS.e2eWriteGuard.port;',
      'export const WRITE_GUARD_URL = `http://127.0.0.1:${WRITE_GUARD_PORT}`;',
      'export const WRITE_GUARD_SERVER = {',
      '  command: `node tools/qa/write-guard.mjs --port ${WRITE_GUARD_PORT}`,',
      '  url: `${WRITE_GUARD_URL}/api/v1/__write_guard__`,',
      '  reuseExistingServer: true,',
      '};',
    ].join('\n'),
  );
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A config whose `next dev` entry carries `env`. */
function devConfig(envBody: string, extra = '') {
  return [
    "import { defineConfig } from '@playwright/test';",
    "import PORTS from './tools/qa/ports.json';",
    "import { WRITE_GUARD_SERVER, WRITE_GUARD_URL } from './playwright.write-guard';",
    'const PORT = PORTS.e2e.port;',
    'export default defineConfig({',
    '  webServer: [',
    extra,
    '    {',
    '      command: `npx next dev --webpack -p ${PORT}`,',
    '      url: `http://localhost:${PORT}/`,',
    `      env: { ${envBody} },`,
    '    },',
    '  ],',
    '});',
    '// referenced so the fixture compiles the same way the real one does:',
    'export const _ = [WRITE_GUARD_SERVER, WRITE_GUARD_URL];',
  ].join('\n');
}

describe('P0-156: a pinned config passes', () => {
  it('accepts next dev pointed at the declared write guard', () => {
    write(
      'playwright.config.ts',
      devConfig("NEXT_DIST_DIR: '.next-e2e', RIGRUN_SERVER_URL: WRITE_GUARD_URL", '    WRITE_GUARD_SERVER,'),
    );
    const { findings, rows } = audit(root) as { findings: string[]; rows: { verdict: string }[] };
    expect(findings).toEqual([]);
    expect(rows.map((r) => r.verdict).join(' ')).toMatch(/e2eWriteGuard:8797 \(write-guard\)/);
  });

  it('accepts next dev pointed at the declared backend stub', () => {
    write(
      'playwright.backend-isolation.config.ts',
      [
        "import { defineConfig } from '@playwright/test';",
        "import PORTS from './tools/qa/ports.json';",
        'const STUB_PORT = PORTS.backendIsolationStub.port;',
        'export const DEV_BACKEND_URL = `http://127.0.0.1:${STUB_PORT}`;',
        'export default defineConfig({',
        '  webServer: [',
        '    {',
        '      command: `npx next dev --webpack -p 3461`,',
        '      env: { RIGRUN_SERVER_URL: DEV_BACKEND_URL },',
        '    },',
        '  ],',
        '});',
      ].join('\n'),
    );
    expect(audit(root).findings).toEqual([]);
  });
});

describe('P0-156: the edits a person actually makes', () => {
  it('fails a NEW config that starts next dev and forgets the pin', () => {
    // The real shape of this: somebody copies the config that already works
    // and trims the parts they do not understand. No header is read, no comment
    // is defied — and before this gate, nothing said a word.
    write('playwright.config.ts', devConfig("NEXT_DIST_DIR: '.next-e2e', RIGRUN_SERVER_URL: WRITE_GUARD_URL", '    WRITE_GUARD_SERVER,'));
    write(
      'playwright.newthing.config.ts',
      [
        "import { defineConfig } from '@playwright/test';",
        'export default defineConfig({',
        '  webServer: { command: `npx next dev --webpack -p 3499`, url: `http://localhost:3499/` },',
        '});',
      ].join('\n'),
    );
    const { findings } = audit(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/playwright\.newthing\.config\.ts/);
    expect(findings[0]).toMatch(/without RIGRUN_SERVER_URL/);
    // It names the damage, not just the rule. "Add an env var" teaches nothing.
    expect(findings[0]).toMatch(/8787/);
    expect(findings[0]).toMatch(/audit chain/i);
  });

  it('fails when the pin is DELETED from a config that had one', () => {
    write('playwright.config.ts', devConfig("NEXT_DIST_DIR: '.next-e2e'", '    WRITE_GUARD_SERVER,'));
    const { findings } = audit(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/without RIGRUN_SERVER_URL/);
  });

  it('fails a pin that has been COMMENTED OUT', () => {
    // This case is here because it is how the first version of this gate was
    // caught: `/RIGRUN_SERVER_URL/.test(envObjectSourceText)` matched the
    // commented line, and the gate reported the repo clean while the default
    // config's `next dev` pointed straight back at :8787. It is also the most
    // likely way the pin ever actually disappears — somebody bisecting.
    write(
      'playwright.config.ts',
      devConfig("NEXT_DIST_DIR: '.next-e2e' /* RIGRUN_SERVER_URL: WRITE_GUARD_URL */"),
    );
    const { findings } = audit(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/without RIGRUN_SERVER_URL/);
  });

  it('does not mistake a URL for a comment', () => {
    // The other half of that fix. A naive line-comment strip eats `//` out of
    // `http://127.0.0.1:8797`, which turns a correctly pinned config into a
    // finding — and a gate that fails honest code is a gate people switch off.
    write('playwright.config.ts', devConfig('RIGRUN_SERVER_URL: WRITE_GUARD_URL'));
    expect(audit(root).findings).toEqual([]);
  });

  it('fails a pin aimed at a port that is not a guard or a stub', () => {
    write('playwright.config.ts', devConfig('RIGRUN_SERVER_URL: `http://127.0.0.1:${PORTS.app.port}`'));
    const { findings } = audit(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/PORTS\.app \(next-dev\)/);
  });

  it('fails a hardcoded address, including the one that caused this', () => {
    // RULE 2. A number typed here is P4-8's defect, and 8787 is that defect
    // with the worst available value — it would pass a "is it set" check.
    write('playwright.config.ts', devConfig("RIGRUN_SERVER_URL: 'http://localhost:8787'"));
    const { findings } = audit(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/does not resolve to any/);
  });

  it('fails a webServer running a program it has never heard of', () => {
    // RULE 3, default-deny. A proxy, a mock or a tunnel could forward anything
    // anywhere, and "it is not next dev" is not a reason to wave it through.
    write(
      'playwright.config.ts',
      [
        "import { defineConfig } from '@playwright/test';",
        'export default defineConfig({',
        "  webServer: { command: 'node tools/qa/my-new-proxy.mjs', url: 'http://localhost:4000/' },",
        '});',
      ].join('\n'),
    );
    const { findings } = audit(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/not a declared harness program/);
  });

  it('fails a webServer entry imported from somewhere it cannot read', () => {
    write(
      'playwright.config.ts',
      [
        "import { defineConfig } from '@playwright/test';",
        "import { SOME_SERVER } from 'a-package';",
        'export default defineConfig({ webServer: [SOME_SERVER] });',
      ].join('\n'),
    );
    const { findings } = audit(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/could not be resolved/);
  });
});

describe('P0-156: the gate says "could not check" rather than "clean"', () => {
  it('refuses to pass when ports.json declares no guard', () => {
    // Otherwise removing the guard would make every config pass RULE 1
    // vacuously — a green gate certifying the absence of the thing it checks.
    const noGuard = { ...PORTS_JSON } as Record<string, unknown>;
    delete noGuard.e2eWriteGuard;
    write('tools/qa/ports.json', JSON.stringify(noGuard, null, 2));
    write('playwright.config.ts', devConfig("RIGRUN_SERVER_URL: 'x'"));
    expect(() => audit(root)).toThrow(CannotCheck);
  });

  it('refuses to pass when the guard program is missing', () => {
    fs.rmSync(path.join(root, 'tools/qa/write-guard.mjs'));
    write('playwright.config.ts', devConfig('RIGRUN_SERVER_URL: WRITE_GUARD_URL'));
    expect(() => audit(root)).toThrow(CannotCheck);
  });

  it('refuses to pass when it found no config at all', () => {
    // A walk that enumerated nothing has not found the suite clean. This is the
    // failure mode where a glob breaks and the gate reports success forever.
    expect(() => audit(root)).toThrow(CannotCheck);
  });
});

describe('P0-156: the real repo', () => {
  it('has every next dev server pinned', () => {
    // The live assertion, so a config added by anyone fails `npm run test` as
    // well as `npm run check`.
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const { configs, findings } = audit(repoRoot);
    expect(configs.length).toBeGreaterThan(3);
    expect(findings).toEqual([]);
  });
});
