// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * "That is every conversation." is an ANSWER, so it waits for the question.
 *
 * It used to render whenever `hasMoreConversations` was false -- which, for
 * most people, is always: a first page holds more conversations than they
 * have. So the line sat under a list of three forever, in every session,
 * restating what the list already showed.
 *
 * Same audit row as P3-1010, one step further. That row fixed the GRAMMAR of
 * "All 1 conversations loaded"; the sentence itself was still the wrong thing
 * to say to a new user. It earns its place at exactly one moment -- after a
 * press of "Load older conversations", when "did that get everything?" is a
 * question someone has actually asked.
 *
 * WHY THIS IS TESTED RATHER THAN JUST DONE. The gate is a ref set on the load
 * path, and a ref is invisible to every other test in this directory: nothing
 * throws if it is never set, nothing renders blank, the line simply stops
 * appearing at the one moment it is useful. Deleting the line entirely would
 * pass a test that only checked it was absent to begin with, so BOTH halves
 * are asserted here -- absent before, present after.
 */

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
    getBackendUrl: () => 'http://localhost:8787',
  };
});

import '@/lib/use-translation';
import { useConversationStore } from '@/stores/conversationStore';
import { ConversationList } from '../conversation-list';

const LINE = 'conversation-list-all-loaded';

/**
 * The props the list requires, none of which this file is about.
 *
 * Spelled out rather than cast. `as never` would compile while quietly handing
 * the component a shape it cannot render -- and vitest strips types, so the
 * first version of this file passed every assertion and failed
 * `npm run typecheck`. A green test that does not typecheck is a test running
 * against a component call the product could never make.
 */
function listProps(rows: ReturnType<typeof seed>) {
  return {
    conversations: rows,
    activeConversationId: null,
    focusedIndex: -1,
    focusOffset: 0,
    isPendingDelete: () => false,
    onSelect: () => {},
    onContextAction: () => {},
  };
}

function conversation(id: string, title: string) {
  return {
    id,
    title,
    model: 'auto',
    preview: title,
    classification: 'unclassified',
    project_id: null,
    pinned: false,
    archived: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    message_count: 1,
    total_tokens: 0,
    total_cost: 0,
  } as never;
}

/** Put the store in a state the list will render a footer for. */
function seed(opts: { hasMore: boolean }) {
  const rows = [conversation('conv_1111111111111111', 'One')];
  useConversationStore.setState({
    conversations: rows,
    hasMoreConversations: opts.hasMore,
    loadingMore: false,
    // A no-op load: this test is about what the LIST shows, not about paging.
    loadMoreConversations: async () => {
      useConversationStore.setState({ hasMoreConversations: false });
    },
  } as never);
  return rows;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the end-of-list line waits to be asked', () => {
  it('says nothing to someone who has never paged', () => {
    const rows = seed({ hasMore: false });
    render(<ConversationList {...listProps(rows)} />);

    expect(
      screen.queryByTestId(LINE),
      'the sidebar announces "that is every conversation" to someone who has three ' +
        'conversations and has never asked for more. It restates what the list shows, ' +
        'and it never goes away.',
    ).toBeNull();
  });

  // The other half. Without this, deleting the line outright would pass the
  // case above -- and the answer would be gone from the one moment the
  // question exists.
  it('answers once somebody has asked', async () => {
    const rows = seed({ hasMore: true });
    render(<ConversationList {...listProps(rows)} />);

    const loadMore = screen.getByRole('button', { name: /load .*older conversations/i });
    fireEvent.click(loadMore);

    await screen.findByTestId(LINE);
    expect(
      screen.getByTestId(LINE).textContent,
      'after "Load older conversations" the list must say whether that was all of them',
    ).toMatch(/\S/);
  });
});
