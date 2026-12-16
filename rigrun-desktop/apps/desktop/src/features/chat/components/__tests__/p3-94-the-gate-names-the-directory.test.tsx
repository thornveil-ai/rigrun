// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-94 -- the review gate named no directory, and the one statement
// that addressed the directory was wrong in the frightening direction.
//
// Measured for the row: with a real path set in the composer, at the moment the
// user clicks "Run N tasks on the stack",
// `document.body.innerText.includes('my-thesis')` was FALSE. Nothing on the
// card named the target directory and the plan's own per-task `files` array was
// never rendered either. The only sentence anywhere about that directory was a
// `title` tooltip on a 10px field reading "Absolute path to a project this
// build should CHANGE".
//
// That tooltip is not merely thin, it is BACKWARDS. `stageRepoBaseline`
// (go-server/internal/server/orchestrator_api.go) loads the repository and
// materialises it into `buildWorkDir(id)`, a per-run directory. The build reads
// the project and writes into a copy. So the genuinely reassuring fact about
// this feature was stated nowhere, and the one place that addressed it said the
// opposite.
//
// WHAT THIS FILE DOES NOT COVER, and the row keeps both:
//   - Code Mode's approval surface, which shows `Step N: <description>` for an
//     executor holding write_file / edit_file / execute_command, and has no
//     path field at all.
//   - the per-task `files` array, still unrendered.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
    getBackendUrl: () => 'http://127.0.0.1:1',
    getBackendUrlAsync: async () => 'http://127.0.0.1:1',
  };
});

import { BuildPlanReview } from '../build-plan-review';
import { useBuildRunStore } from '@/stores/buildRunStore';

const PLAN = {
  goal: 'Add a dark mode toggle',
  tasks: [
    { id: 't1', title: 'Add the toggle', description: 'A switch in Settings', files: ['a.tsx'], acceptance: ['it toggles'] },
    { id: 't2', title: 'Persist it', description: 'Remember the choice', files: ['b.ts'], acceptance: ['it survives a reload'] },
  ],
};

const REPO = 'C:\\Users\\Jesse\\my-thesis';

beforeEach(() => {
  act(() => {
    useBuildRunStore.setState({ phase: 'review', plan: PLAN as never, repoRoot: REPO, error: null });
  });
});

afterEach(() => {
  cleanup();
  act(() => {
    useBuildRunStore.setState({ phase: 'idle', plan: null, repoRoot: '', error: null });
  });
  vi.clearAllMocks();
});

describe('P3-94 -- the review gate names the directory it will operate on', () => {
  it('puts the target path on the card, where the approval happens', () => {
    render(<BuildPlanReview />);

    // The row's own measurement, inverted: this string was absent.
    expect(document.body.textContent).toContain('my-thesis');

    const line = screen.getByTestId('build-plan-target');
    expect(line.textContent).toContain(REPO);
  });

  it('says the project is READ and the build happens in a copy', () => {
    render(<BuildPlanReview />);
    const text = screen.getByTestId('build-plan-target').textContent ?? '';
    // Not an assertion about exact copy -- an assertion that the direction is
    // stated at all, because the tooltip it replaces stated the opposite.
    expect(text.toLowerCase()).toMatch(/copy/);
    expect(text.toLowerCase()).toMatch(/not changed|never changed/);
  });

  it('says so when there is no project, rather than saying nothing', () => {
    act(() => {
      useBuildRunStore.setState({ repoRoot: '' });
    });
    render(<BuildPlanReview />);
    const text = screen.getByTestId('build-plan-target').textContent ?? '';
    expect(text.trim()).not.toBe('');
    expect(text.toLowerCase()).toMatch(/no project/);
  });
});
