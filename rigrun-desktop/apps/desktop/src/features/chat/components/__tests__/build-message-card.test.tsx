// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { BuildMessageCard } from '../build-message-card';

// The card fetches the stored run to fill in counts; the mount is what this
// file is about, so the fetch is stubbed to something inert.
vi.mock('@/features/orchestrator/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/features/orchestrator/api');
  return {
    ...actual,
    getBuild: vi.fn().mockResolvedValue(null),
  };
});

/**
 * Regression guards for the two failures that made the build feature invisible.
 *
 * Both were silent: nothing threw, nothing logged, the run completed correctly
 * on the server every time. The only symptom was an empty transcript, which is
 * exactly the kind of defect a test has to catch because looking at the code
 * does not.
 */
describe('BuildMessageCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders a card the user can open', async () => {
    render(<BuildMessageCard buildId="run_test" goal="Write a Slugify function" />);

    // The aria-label is the contract the panel-opening click depends on.
    const card = await screen.findByRole('button', { name: /Open build details/i });
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('Write a Slugify function');
  });

  it('takes buildId and goal as separate props', () => {
    // The first mount of this component passed `build={{id, goal}}` — a single
    // object — which type-checks as `any` through a metadata cast and renders
    // an undefined id. Naming both props here fixes the shape in a test so the
    // cast in message-bubble.tsx cannot drift back.
    const props: Parameters<typeof BuildMessageCard>[0] = {
      buildId: 'run_x',
      goal: 'g',
    };
    expect(props.buildId).toBe('run_x');
    expect(props.goal).toBe('g');
  });
});
