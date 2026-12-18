// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { isBuildInView } from '@/stores/buildRunStore';

/**
 * The composer chip and the send handler MUST agree.
 *
 * They diverged once: the chip tested "any build with results" while the send
 * handler also required a conversation match. A user asked a question about a
 * Go build, saw "replying to this build", and got an answer about C++ —
 * the message had quietly gone to the ordinary chat model. Nothing on screen
 * admitted it. Both call this function now, so a change to one is a change to
 * both.
 */

const base = {
  buildId: 'run_1',
  phase: 'done' as const,
  completed: [],
  conversationId: 'conv_a',
};

describe('isBuildInView', () => {
  it('scopes when the build belongs to the conversation on screen', () => {
    expect(isBuildInView(base, 'conv_a')).toBe(true);
  });

  // The exact bug: a build from another conversation must not capture the
  // composer, because the send handler would refuse to route to it.
  it('does not scope in a different conversation', () => {
    expect(isBuildInView(base, 'conv_b')).toBe(false);
  });

  it('does not scope when no conversation is open', () => {
    expect(isBuildInView(base, undefined)).toBe(false);
  });

  it('does not scope without a build', () => {
    expect(isBuildInView({ ...base, buildId: null }, 'conv_a')).toBe(false);
  });

  // A reattached build renders from `completed` and may not be phase 'done';
  // testing phase alone left the card visible with an unscoped composer.
  it('scopes a reattached build that has results but is not phase done', () => {
    expect(
      isBuildInView(
        {
          ...base,
          phase: 'idle',
          completed: [{ task: { id: 'T1' } }] as never,
        },
        'conv_a',
      ),
    ).toBe(true);
  });

  it('does not scope a build that has produced nothing yet', () => {
    expect(isBuildInView({ ...base, phase: 'running', completed: [] }, 'conv_a')).toBe(false);
  });

  // Builds recorded before conversation binding existed should stay usable
  // rather than becoming permanently unreachable.
  it('scopes a legacy build with no recorded conversation', () => {
    expect(isBuildInView({ ...base, conversationId: null }, 'conv_a')).toBe(true);
  });
});
