// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1900 — a conversation search that FAILED rendered
 * pixel-identical to one that matched nothing.
 *
 * `performSearch`'s catch set `setResults([])`, set no error state, and did not
 * call `setIsOpen(true)`. A 500, a dropped connection and a genuinely empty
 * result set were one indistinguishable UI — a failure wearing a success's
 * clothes, the shape of P0-1650 (`Idle` painted as Ready) and P3-280 (a frame
 * count under the label 'N tokens').
 *
 * WHY THE TWO ARMS ARE BOTH NEEDED. Arm 1 alone is satisfiable by a component
 * that shows the error text for EVERY outcome; arm 2 alone is satisfiable by
 * the unfixed component, which already renders "no results" on a throw. The
 * pair is the property the row actually asks for: the two outcomes are
 * DISTINGUISHABLE, in text, on the same surface.
 *
 * NO ERRAND. The message states what happened and stops. Per the standing rule
 * the product does not hand the user homework, so there is no "check your
 * connection" and no link — and it is inline in the dropdown rather than a
 * toast, because the dropdown is where the answer was expected.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrlAsync: async () => 'http://127.0.0.1:8080',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P3-1900: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ConversationSearch } from '../ConversationSearch';

beforeEach(() => {
  apiFetchMock.mockReset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

async function typeAndSettle(text: string) {
  const input = screen.getByPlaceholderText('Search conversations...');
  await act(async () => {
    fireEvent.change(input, { target: { value: text } });
  });
  await act(async () => {
    vi.advanceTimersByTime(400);
    await Promise.resolve();
  });
}

describe('P3-1900 a failed search is distinguishable from an empty one', () => {
  it('a search that throws opens the dropdown and says the search failed', async () => {
    apiFetchMock.mockRejectedValue(new Error('500'));
    render(<ConversationSearch onSelect={() => {}} />);
    await typeAndSettle('rust');

    const alert = screen.queryByTestId('search-error');
    expect(
      alert,
      'the search threw and the UI said nothing — a 500 renders as "no results"',
    ).not.toBeNull();
    expect(screen.queryByText('No conversations found')).toBeNull();
  });

  it('a search that genuinely matches nothing still says "No conversations found"', async () => {
    apiFetchMock.mockResolvedValue({ items: [] });
    render(<ConversationSearch onSelect={() => {}} />);
    await typeAndSettle('rust');

    expect(screen.queryByText('No conversations found')).not.toBeNull();
    expect(
      screen.queryByTestId('search-error'),
      'an empty result set must not be reported as a failure',
    ).toBeNull();
  });

  it('a later success clears the failure notice', async () => {
    apiFetchMock.mockRejectedValueOnce(new Error('500'));
    render(<ConversationSearch onSelect={() => {}} />);
    await typeAndSettle('rust');
    expect(screen.queryByTestId('search-error')).not.toBeNull();

    apiFetchMock.mockResolvedValue({ items: [] });
    await typeAndSettle('rustl');
    expect(
      screen.queryByTestId('search-error'),
      'a stale failure notice outlived the request that caused it',
    ).toBeNull();
  });
});
