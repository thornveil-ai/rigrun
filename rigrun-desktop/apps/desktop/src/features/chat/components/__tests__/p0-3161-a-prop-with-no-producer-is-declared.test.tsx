// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-3161 — `StreamingPhaseIndicator`'s `phase` prop has no producer
 * anywhere in the renderer, not merely no caller.
 *
 * The acceptance is "a prop with no possible producer is declared deliberately
 * or removed". It is DECLARED, and this file is what keeps the declaration
 * honest in both directions:
 *
 *   - the premise the declaration rests on is still true (there is no producer,
 *     and the component is correct with no props), so it does not become a
 *     standing excuse for a prop that later acquired one;
 *   - the declaration is actually written down where a reader of the component
 *     finds it, rather than only in the ledger.
 *
 * WHAT THIS DOES NOT DO: decide whether the MoA / entropy / verify events
 * should exist. That is a product call about a feature nobody has built, and
 * the row declined to take it for the same reason.
 */

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

import { StreamingPhaseIndicator } from '../streaming-phase-indicator';

afterEach(() => {
  cleanup();
});

function srcRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(dir, 'apps', 'desktop', 'src');
    if (fs.existsSync(path.join(candidate, 'hooks', 'use-modal-layer.ts'))) return candidate;
    dir = path.dirname(dir);
  }
  throw new Error('could not locate apps/desktop/src from the test file');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const COMPONENT = 'features/chat/components/streaming-phase-indicator.tsx';

describe('P0-3161 — the declaration rests on a premise that is still true', () => {
  it('finds no producer for any of the three phase events', () => {
    const root = srcRoot();
    const hits: string[] = [];
    for (const file of walk(root)) {
      const src = fs.readFileSync(file, 'utf8');
      for (const event of ['moa_status', 'entropy_status', 'verify_status']) {
        // The declaration's own name for the event is not a producer of it.
        if (!src.includes(event)) continue;
        const rel = path.relative(root, file).replace(/\\/g, '/');
        if (rel === COMPONENT || rel.includes('p0-3161')) continue;
        hits.push(`${rel}: ${event}`);
      }
    }

    expect(
      hits,
      'a phase event now appears in the renderer, so `phase` HAS a possible producer and the ' +
        'deliberate-zero-producer declaration in streaming-phase-indicator.tsx is stale. Wire ' +
        'it, or narrow the declaration to the props that still have no producer.',
    ).toEqual([]);
  });

  it('renders correctly with no props at all', () => {
    // The other half of the premise, and the reason deletion is not obviously
    // right: the component is not broken. Its single call site passes nothing
    // and depends on this.
    render(<StreamingPhaseIndicator />);
    const status = screen.getByRole('status');
    expect(status).toBeTruthy();
    expect(status.getAttribute('aria-live')).toBe('polite');
    // Before the two-second mark the label is deliberately absent, and the
    // accessible name says what is happening instead of asserting an activity.
    expect(status.getAttribute('aria-label')).toBe('Waiting for a response');
    expect(status.querySelectorAll('.rr-typing-dot').length).toBe(3);
  });

  it('still honours a phase when one is passed', () => {
    // The prop is kept because it WORKS, not because removing it is hard. A
    // declaration covering a prop that had quietly stopped functioning would
    // be the vacuous version of this row.
    render(<StreamingPhaseIndicator phase="recalling-memory" />);
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe('Recalling memory…');
  });

  it('carries the declaration in the component, not only in the ledger', () => {
    const src = fs.readFileSync(path.join(srcRoot(), COMPONENT), 'utf8');
    expect(
      src.includes('P0-3161'),
      'the prop is undeclared in the file a reader of the component actually opens, which is ' +
        'the state the row is about: "neither wired nor deleted", with no record of which.',
    ).toBe(true);
    for (const event of ['moa_status', 'entropy_status', 'verify_status']) {
      expect(src, `the declaration does not name ${event}, so it does not say what is missing`)
        .toContain(event);
    }
  });
});
