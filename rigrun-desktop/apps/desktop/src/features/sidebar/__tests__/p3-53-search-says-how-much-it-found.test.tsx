// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-53 and P4-27 -- the command palette, measured.
 *
 * P3-53. The palette is the only search in the product that works, and it was
 * capped at twenty results without ever saying so. `performSearch` sends
 * `/conversations?search=` with NO `limit`, and `handleListConversations`
 * defaults `limit` to 20 (clamped 1..100). Against a 1,594-conversation store
 * that is 20 of 241 for "Alchemist" and 20 of 1,581 for "the", with no scroll,
 * no count and no indication -- so a user searching a common project name sees
 * twenty hits and concludes those are all of them.
 *
 * The response ALREADY carries the true figure: `PaginatedResponse` has a
 * `Total` field, on the wire, on every one of those requests. The client read
 * `items` and threw `total` away. So this is not "add pagination"; it is
 * "render the number the server is already sending".
 *
 * The assertion is on the TOTAL being visible, not on the result count
 * changing. Raising the limit alone would still be a silent cap, one round
 * number further out, and would have made this test pass while leaving the
 * defect exactly as described.
 *
 * P4-27. The palette's input and `ConversationSearch`'s carried the identical
 * placeholder "Search conversations..." and the identical accessible name.
 * Two distinct controls announcing themselves the same way is an
 * accessibility defect in its own right, and it makes them indistinguishable
 * to `getByPlaceholderText` -- so a test aiming at one can silently bind the
 * other, which is how a suite goes green over the wrong surface.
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
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { CommandPalette } from '../command-palette';
import { ConversationSearch } from '@/features/chat/components/ConversationSearch';
import { __resetModalLayersForTest } from '@/hooks/use-modal-layer';

/** A page of 20 out of 241 — the shape the server actually answers with. */
const PAGE = 20;
const TOTAL = 241;

function page() {
  return {
    items: Array.from({ length: PAGE }, (_, i) => ({
      id: `conv_${i}`,
      title: `Alchemist run ${i}`,
      summary: `Alchemist run ${i}`,
      preview: 'differential equivalence',
      updated_at: '2026-08-01T10:00:00Z',
      created_at: '2026-08-01T10:00:00Z',
    })),
    total: TOTAL,
    page: 1,
    per_page: PAGE,
    total_pages: Math.ceil(TOTAL / PAGE),
  };
}

beforeEach(() => {
  apiFetchMock.mockReset();
  apiFetchMock.mockResolvedValue(page());
  __resetModalLayersForTest();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

async function searchInPalette(): Promise<void> {
  render(<CommandPalette isOpen onClose={() => {}} onSelect={() => {}} />);
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: 'Alchemist' } });
  await act(async () => {
    vi.advanceTimersByTime(400);
    await Promise.resolve();
  });
}

describe('P3-53 the palette says how much it found', () => {
  it('states the true total when it is showing a page of it', async () => {
    await searchInPalette();

    const body = document.body.textContent ?? '';
    expect(screen.getAllByRole('option').length).toBe(PAGE);
    expect(
      body,
      `twenty of ${TOTAL} results were shown and the total the server sent was never rendered`,
    ).toContain(String(TOTAL));
  });
});

describe('P4-27 the two search surfaces are distinguishable by name', () => {
  /**
   * Rendered one at a time on purpose. Mounting both together puts the
   * palette's modal layer over the sidebar box, and an inert control is
   * excluded from the accessibility tree -- so a role query would compare one
   * name against nothing and pass. Two separate mounts compare the two names
   * that a user actually meets, one in each state where it is live.
   */
  function nameOf(ui: React.ReactElement): { label: string; placeholder: string } {
    render(ui);
    const input = document.querySelector<HTMLInputElement>('input[role="combobox"]');
    expect(input, 'the surface under test rendered no search field at all').toBeTruthy();
    const out = {
      label: input!.getAttribute('aria-label') ?? '',
      placeholder: input!.placeholder,
    };
    cleanup();
    return out;
  }

  it('gives the palette and the sidebar box different accessible names', () => {
    const sidebar = nameOf(<ConversationSearch onSelect={() => {}} />);
    const palette = nameOf(<CommandPalette isOpen onClose={() => {}} onSelect={() => {}} />);

    expect(sidebar.label).not.toBe('');
    expect(palette.label).not.toBe('');
    expect(
      palette.label,
      `two distinct search controls announce themselves identically: "${palette.label}"`,
    ).not.toBe(sidebar.label);
  });

  it('gives them different placeholders, so getByPlaceholderText cannot bind the wrong one', () => {
    const sidebar = nameOf(<ConversationSearch onSelect={() => {}} />);
    const palette = nameOf(<CommandPalette isOpen onClose={() => {}} onSelect={() => {}} />);

    expect(sidebar.placeholder).not.toBe('');
    expect(palette.placeholder).not.toBe('');
    expect(
      palette.placeholder,
      `both search fields read "${palette.placeholder}"`,
    ).not.toBe(sidebar.placeholder);
  });
});
