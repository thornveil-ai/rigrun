// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// P1-42. Nobody ran the generator.
//
// packages/shared/src/generated/api-types.ts is produced from
// go-server/openapi.yaml by `npm run generate:api`. It is checked in, and it
// is re-exported by src/index.ts, so every type in it is importable by the
// desktop. When it was last measured it was 667 diff-lines behind its own
// source spec: /v1/routing/explain and the whole /v1/skills family had been
// added to the spec and never regenerated.
//
// The staleness is invisible without this test. The file compiles, the types
// resolve, `npx tsc --noEmit` is clean — it is simply describing a server from
// some earlier week. That is the same class of defect as P1-39 (a spec that
// described fields no handler returns): a contract nobody checks.
//
// So the check is the generator itself, run against the same spec, compared
// byte for byte with what is committed. There is no second implementation to
// drift, and the failure message is a command the reader can run.
//
// It runs the CLI's JS entry point through process.execPath rather than the
// .bin shim so the test behaves the same on Windows, where the shim is a .cmd.

const here = path.dirname(fileURLToPath(import.meta.url));
// packages/shared/src/__tests__ -> rigrun-desktop
const desktopRoot = path.resolve(here, '..', '..', '..', '..');
const specPath = path.resolve(desktopRoot, '..', 'go-server', 'openapi.yaml');
const committedPath = path.resolve(here, '..', 'generated', 'api-types.ts');
const cli = path.resolve(desktopRoot, 'node_modules', 'openapi-typescript', 'bin', 'cli.js');

// The generator writes LF. Git may check the file out with CRLF on Windows, and
// that difference is not drift in the contract.
const normalize = (s: string) => s.replace(/\r\n/g, '\n');

describe('generated API types', () => {
  it('are what the generator produces from openapi.yaml right now', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rigrun-apitypes-'));
    const out = path.join(dir, 'api-types.ts');
    try {
      execFileSync(process.execPath, [cli, specPath, '-o', out], {
        cwd: desktopRoot,
        stdio: 'pipe',
      });

      const fresh = normalize(readFileSync(out, 'utf8'));
      const committed = normalize(readFileSync(committedPath, 'utf8'));

      if (fresh !== committed) {
        const freshLines = fresh.split('\n');
        const committedLines = committed.split('\n');
        let firstDiff = 0;
        while (
          firstDiff < freshLines.length &&
          firstDiff < committedLines.length &&
          freshLines[firstDiff] === committedLines[firstDiff]
        ) {
          firstDiff++;
        }
        throw new Error(
          'packages/shared/src/generated/api-types.ts is stale against go-server/openapi.yaml.\n' +
            `First difference at line ${firstDiff + 1}:\n` +
            `  committed: ${committedLines[firstDiff] ?? '<end of file>'}\n` +
            `  generated: ${freshLines[firstDiff] ?? '<end of file>'}\n` +
            'Run `npm run generate:api` and commit the result.',
        );
      }
      expect(fresh).toEqual(committed);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
