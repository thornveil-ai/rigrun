// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-240 — ONE CLOCK, NOT TWO.
 *
 * Field report: on `gemma4:e4b` a Code Mode plan lands at ~26 s, "and when it
 * crosses 30 s the user is told 'try again' while the plan arrives anyway via
 * polling". That is one request with two deadlines — the desktop's
 * DEFAULT_TIMEOUT_MS (30 s) and the server's own planning budget — and whenever
 * the client's is the smaller of the two, the user gets two answers to one
 * question.
 *
 * This is a CROSS-MODULE assumption: a number in this TypeScript file has to
 * stay at or above a number in a Go file. Per WAVES doctrine, an accepted
 * compromise is gated against the thing it assumes, so this test reads the Go
 * source and fails when the assumption expires — including when someone raises
 * the server budget and forgets this file.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const GO_HANDLER = join(
  __dirname,
  '..', '..', '..', '..', '..', '..',
  'go-server', 'internal', 'server', 'codemode_handlers.go',
);

const STORE = join(__dirname, '..', 'codeModeStore.ts');

/** Parses `const CodeModePlanningBudget = 180 * time.Second` into milliseconds. */
function serverBudgetMs(source: string): number {
  const m = source.match(
    /const\s+CodeModePlanningBudget\s*=\s*(\d+)\s*\*\s*time\.(Second|Minute|Millisecond)/,
  );
  if (!m) {
    throw new Error(
      'CodeModePlanningBudget not found in codemode_handlers.go — the gate cannot check, which is a defect in the gate, not a pass',
    );
  }
  const n = Number(m[1]);
  switch (m[2]) {
    case 'Millisecond':
      return n;
    case 'Second':
      return n * 1000;
    default:
      return n * 60_000;
  }
}

/** Parses `const PLAN_GENERATION_TIMEOUT_MS = 190_000;` */
function clientBudgetMs(source: string): number {
  const m = source.match(/const\s+PLAN_GENERATION_TIMEOUT_MS\s*=\s*([\d_]+)/);
  if (!m) {
    throw new Error(
      'PLAN_GENERATION_TIMEOUT_MS not found in codeModeStore.ts — plan generation is back on the default 30 s timeout',
    );
  }
  return Number(m[1].replace(/_/g, ''));
}

describe('P0-240: the Code Mode plan request has one deadline', () => {
  it('gives the client at least as long as the server will spend planning', () => {
    const server = serverBudgetMs(readFileSync(GO_HANDLER, 'utf-8'));
    const client = clientBudgetMs(readFileSync(STORE, 'utf-8'));

    expect(server).toBeGreaterThan(0);
    expect(client).toBeGreaterThanOrEqual(server);
  });

  it('applies that budget to plan generation only, not to every command', () => {
    const store = readFileSync(STORE, 'utf-8');
    // The timeout is applied conditionally on `task`, so approve / pause /
    // cancel keep the normal fast timeout and a hung backend still fails fast.
    expect(store).toMatch(/task\s*\?\s*\{\s*timeoutMs:\s*PLAN_GENERATION_TIMEOUT_MS\s*\}/);
  });

  it('carries the server-reported failure of a finished run into the panel', () => {
    // The panel polls status-only; `last_error` is the only field that can
    // carry "the run you approved died, and here is why".
    const store = readFileSync(STORE, 'utf-8');
    expect(store).toMatch(/error:\s*status\.last_error\s*\?\?\s*null/);
  });
});
