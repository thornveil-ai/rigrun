// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-982 — the build card's missing timer
// ---------------------------------------------------------------------------
//
// orchestrator.StoredRun.EndedAt was a non-pointer time.Time tagged
// `,omitempty`. That tag does not omit a struct, so a build that had NOT ended
// still shipped `"ended_at":"0001-01-01T00:00:00Z"`.
//
// elapsedOf reads `ended_at ? new Date(ended_at) : Date.now()`. The year-1
// string is truthy and parses, so a RUNNING build computed
// `end - start` ≈ minus 2022 years; formatDuration returns '' for anything
// <= 0, so the card rendered no elapsed time at all — for the whole run. The
// visible symptom was a card reading "running · 0/5 verified · 0/0 tested · "
// with a dangling separator and nothing after it.
//
// `ended_at` is now `*time.Time` without `,omitempty`: present, and null while
// the run is in flight.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';

const getBuild = vi.fn();
vi.mock('@/features/orchestrator/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/features/orchestrator/api');
  return { ...actual, getBuild: (...a: unknown[]) => getBuild(...a) };
});

import { BuildMessageCard } from '../build-message-card';

function runningBuild(startedMsAgo: number) {
  return {
    id: 'run_live',
    goal: 'Write a Slugify function',
    state: 'running',
    plan: { tasks: [{ id: 't1', title: 't', detail: 'd' }] },
    started_at: new Date(Date.now() - startedMsAgo).toISOString(),
    // What the server sends NOW. Before P0-982 this key carried
    // '0001-01-01T00:00:00Z' instead.
    ended_at: null,
    results: [],
    events: [],
  };
}

beforeEach(() => {
  getBuild.mockReset();
});
afterEach(() => cleanup());

describe('P0-982: a running build shows how long it has been running', () => {
  it('measures elapsed from now when ended_at is null', async () => {
    getBuild.mockResolvedValue(runningBuild(95_000));

    render(<BuildMessageCard buildId="run_live" goal="Write a Slugify function" />);
    const card = await screen.findByRole('button', { name: /Open build details/i });

    // 95 s -> "1m 35s"; the assertion is on the SHAPE, not the exact second,
    // because the clock moves between the fixture and the render.
    await waitFor(() => expect(card.textContent).toMatch(/\d+m \d+s|\d+\.\d+s/));
  });

  it('renders nothing rather than a negative duration if a clock ever disagrees', async () => {
    // A build whose end precedes its start is not a duration, and formatDuration
    // already returns '' for anything <= 0. Asserted as a black-box property of
    // the card rather than of the guard, because an explicit `end < start` check
    // in elapsedOf was measurably UNFALSIFIABLE -- removing it changed no
    // observable behaviour, so it was removed rather than kept as decoration.
    const b = runningBuild(0);
    b.started_at = new Date(Date.now() + 60_000).toISOString();
    (b as { ended_at: string | null }).ended_at = new Date().toISOString();
    getBuild.mockResolvedValue(b);

    render(<BuildMessageCard buildId="run_skew" goal="g" />);
    const card = await screen.findByRole('button', { name: /Open build details/i });
    await waitFor(() => expect(card.textContent).toContain('g'));
    expect(card.textContent).not.toMatch(/-\d/);
  });

  // The DEFECT, executable. This is the body the server sent for a RUNNING
  // build before P0-982, fed to today's card: no elapsed time at all, which is
  // what a user saw for the whole run. It is here so that the reason the Go
  // field became a pointer cannot be forgotten and reverted as cosmetic.
  it('shows why the fix had to be server-side: the old ended_at shape erases the timer', async () => {
    const b = runningBuild(95_000);
    (b as { ended_at: string | null }).ended_at = '0001-01-01T00:00:00Z';
    getBuild.mockResolvedValue(b);

    render(<BuildMessageCard buildId="run_old" goal="Write a Slugify function" />);
    const card = await screen.findByRole('button', { name: /Open build details/i });
    await waitFor(() => expect(card.textContent).toContain('Slugify'));

    expect(card.textContent).not.toMatch(/\d+m \d+s|\d+\.\d+s|\d+ms/);
  });
});
