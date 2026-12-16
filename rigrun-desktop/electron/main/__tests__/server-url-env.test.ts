// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P5-26(1) — one environment variable, one meaning.
 *
 * `RIGRUN_BACKEND_URL` used to mean two unrelated things at once:
 *
 *   constants.ts          "where the DESKTOP finds the Go server"
 *   backend-process.ts    "where the SERVER finds its inference engine"
 *                         (handed to the spawned child, default Ollama)
 *
 * Because backend-process.ts builds the child environment from
 * `{...process.env}`, exporting the variable to reach a remote server also told
 * the spawned server that its model engine lived at that address. It listed no
 * models, every chat failed, and nothing connected the two facts.
 *
 * The desktop side is `RIGRUN_SERVER_URL` now, and the server keeps the older,
 * documented name. Two assertions, because the fix has two halves and only the
 * second one catches a "helpful" compatibility fallback being added back:
 * the new name must be read, and the old name must be IGNORED.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

// Resolved from the working directory rather than `import.meta.url`: this file
// is inside electron/tsconfig.json's `include`, and that project compiles as
// commonjs, so import.meta is a TS1343 error there — `npm run check` fails on
// the typecheck:electron gate before ever running the test. vitest runs with
// the package root as cwd. Asserted rather than assumed below, because a wrong
// cwd would make the source scan walk nothing and pass vacuously, which is a
// worse outcome than a hard failure.
const MAIN_DIR = join(process.cwd(), 'electron', 'main');

const savedServer = process.env.RIGRUN_SERVER_URL;
const savedBackend = process.env.RIGRUN_BACKEND_URL;
// FINISH.md P0-1632. constants.ts now derives its startup origin from
// RIGRUN_BACKEND_PORT as well, so an ambient value of that variable would move
// the 'http://localhost:8787' expectations below. Cleared for the same reason
// the other two are: this file is about which NAME is read, not about what the
// shell running the suite happens to export.
const savedPort = process.env.RIGRUN_BACKEND_PORT;

beforeEach(() => {
  vi.resetModules();
  delete process.env.RIGRUN_SERVER_URL;
  delete process.env.RIGRUN_BACKEND_URL;
  delete process.env.RIGRUN_BACKEND_PORT;
});

afterEach(() => {
  if (savedServer === undefined) delete process.env.RIGRUN_SERVER_URL;
  else process.env.RIGRUN_SERVER_URL = savedServer;
  if (savedBackend === undefined) delete process.env.RIGRUN_BACKEND_URL;
  else process.env.RIGRUN_BACKEND_URL = savedBackend;
  if (savedPort === undefined) delete process.env.RIGRUN_BACKEND_PORT;
  else process.env.RIGRUN_BACKEND_PORT = savedPort;
});

describe('the desktop resolves its server address from RIGRUN_SERVER_URL', () => {
  it('uses RIGRUN_SERVER_URL when it is set', async () => {
    process.env.RIGRUN_SERVER_URL = 'https://server.example:4443';
    const { getBackendBaseUrl } = await import('../constants');
    expect(getBackendBaseUrl()).toBe('https://server.example:4443');
  });

  it('falls back to the default port when nothing is set', async () => {
    const { getBackendBaseUrl } = await import('../constants');
    expect(getBackendBaseUrl()).toBe('http://localhost:8787');
  });

  it('IGNORES RIGRUN_BACKEND_URL — that name belongs to the inference engine', async () => {
    // The exact shape of the old bug: the value here is Ollama's address,
    // which is what backend-process.ts defaults the SERVER to. If the desktop
    // ever reads it again, it points itself at the model engine.
    process.env.RIGRUN_BACKEND_URL = 'http://127.0.0.1:11434';
    const { getBackendBaseUrl } = await import('../constants');
    expect(getBackendBaseUrl()).toBe('http://localhost:8787');
  });

  it('prefers RIGRUN_SERVER_URL when both are set', async () => {
    process.env.RIGRUN_SERVER_URL = 'https://server.example:4443';
    process.env.RIGRUN_BACKEND_URL = 'http://127.0.0.1:11434';
    const { getBackendBaseUrl } = await import('../constants');
    expect(getBackendBaseUrl()).toBe('https://server.example:4443');
  });
});

/**
 * The structural half.
 *
 * The behavioural tests above cover constants.ts. They say nothing about the
 * NEXT file that decides to read the variable — and the original defect was
 * exactly that: two files, each locally reasonable, reading one name for two
 * purposes. So no file under electron/main may read process.env.RIGRUN_BACKEND_URL
 * except backend-process.ts, which is where the value is legitimately handed to
 * the child process as its engine address.
 */
describe('no other main-process file reads RIGRUN_BACKEND_URL', () => {
  const ALLOWED = new Set(['backend-process.ts']);

  function sourceFiles(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) {
        if (entry === '__tests__' || entry === 'node_modules') continue;
        sourceFiles(p, out);
      } else if (extname(entry) === '.ts') {
        out.push(p);
      }
    }
    return out;
  }

  it('only backend-process.ts names it, and only to configure the child', () => {
    expect(
      existsSync(join(MAIN_DIR, 'constants.ts')),
      `${MAIN_DIR} is not the electron main directory — this scan would pass by walking nothing`,
    ).toBe(true);

    const offenders: string[] = [];
    for (const file of sourceFiles(MAIN_DIR)) {
      if (ALLOWED.has(file.slice(MAIN_DIR.length + 1))) continue;
      const text = readFileSync(file, 'utf8');
      text.split('\n').forEach((line, i) => {
        if (line.trimStart().startsWith('*') || line.trimStart().startsWith('//')) return;
        if (/process\.env(\.RIGRUN_BACKEND_URL|\[['"]RIGRUN_BACKEND_URL['"]\])/.test(line)) {
          offenders.push(`${file.slice(MAIN_DIR.length + 1)}:${i + 1}  ${line.trim()}`);
        }
      });
    }
    expect(
      offenders,
      'RIGRUN_BACKEND_URL means "where the SERVER finds its inference engine". A main-process ' +
        'file reading it for any other purpose recreates FINISH.md P5-26(1), where one variable ' +
        'silently configured the desktop and the model engine at the same time. Use ' +
        'RIGRUN_SERVER_URL.',
    ).toEqual([]);
  });
});
