// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-116, the half its caption fix did not reach.
//
// "Delete all conversations" iterated `useConversationStore.conversations` --
// the STORE's list, which holds ONE PAGE OF 50 -- so with 63 conversations on
// the server it deleted 50, then called reset() and emptied the sidebar. It
// LOOKED complete. The remaining 13 were still on disk and came back on the
// next fetch. That is the identical defect P3-114 fixed in "Export all data"
// one control over, on a privacy control whose caption says "all".
//
// It also swallowed every failure in a bare `catch {}` and cleared the list
// regardless, so a delete the server refused was indistinguishable from one it
// performed -- the P3-115 shape, on the button a user presses when they are
// about to hand the machine to somebody else.
//
// Driven through the REAL settings tab and its REAL "Delete all" button. The
// only seam is apiFetch, which is where the network would be.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

import {
  serveConversationPage,
  fakeConversationIds,
  SERVER_CURSOR_PARAM,
} from './fake-conversation-list';

const TOTAL_CONVERSATIONS = 63;
const PAGE = 50;

const conversationIds = fakeConversationIds(TOTAL_CONVERSATIONS);

/** Conversations the fake backend refuses to delete. */
let undeletable = new Set<string>();
/** Every id the app actually asked the server to delete. */
let deleted: string[] = [];
/** Every list request the app actually issued, in order. */
let listCalls: string[] = [];

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: async (p: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        const id = /\/conversations\/([^/?]+)/.exec(p)?.[1] ?? '';
        if (undeletable.has(id)) throw new Error('conversation is locked');
        deleted.push(id);
        return undefined;
      }
      // The panel also renders sessions and API keys; neither is the subject.
      if (p.startsWith('/auth/')) return [];
      // The conversation list. FINISH.md P0-920: this used to say "paged
      // exactly as the backend pages it" above a regex for `cursor=`, which is
      // a parameter the backend has never read -- so the fixture agreed with
      // the client's spelling and the fixed loop's 63-conversation corpus
      // proved nothing. It now delegates to one fake modelled on
      // `paginateMetas`, which ignores an unread parameter exactly as Go does.
      listCalls.push(p);
      return serveConversationPage(p, conversationIds);
    },
    apiErrorStatus: () => undefined,
    getBackendUrl: () => 'http://localhost:8787',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { SettingsAccountTab } from '../settings-account-tab';
import { useConversationStore } from '@/stores/conversationStore';

/**
 * Seed the store the way the running app has it: ONE PAGE loaded. That is the
 * state the old handler read from, and reading from it is what capped the
 * delete at 50.
 */
function seedOnePageInTheStore() {
  useConversationStore.setState({
    conversations: conversationIds.slice(0, PAGE).map((id) => ({
      id,
      title: `Conversation ${id}`,
      created_at: '2026-08-01T10:00:00Z',
      updated_at: '2026-08-01T10:05:00Z',
    })) as never,
  });
}

async function pressDeleteAllTwice() {
  const button = screen.getByLabelText('Delete all conversations');
  // Two-step confirm: the first click only arms it.
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByText('Press again to confirm.')).toBeTruthy());
  fireEvent.click(button);
}

beforeEach(() => {
  deleted = [];
  listCalls = [];
  undeletable = new Set();
  localStorage.clear();
  seedOnePageInTheStore();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Delete all conversations', () => {
  it('deletes every conversation on the server, not just the page the sidebar is holding', async () => {
    render(<SettingsAccountTab />);
    await pressDeleteAllTwice();

    // Wait for the run to get at least as far as the store's one page, then let
    // it settle. Asserting the final count directly (rather than waiting for
    // it) makes a capped delete report itself as "expected 50 to be 63" instead
    // of as an opaque timeout.
    await waitFor(() => expect(deleted.length).toBeGreaterThanOrEqual(PAGE));
    await new Promise((r) => setTimeout(r, 100));

    expect(deleted.length).toBe(TOTAL_CONVERSATIONS);
    expect(new Set(deleted)).toEqual(new Set(conversationIds));
    // The specific consequence, stated as itself: the conversations past the
    // first page were the ones left behind, and they are the ones that came
    // back on the next fetch after the sidebar had reported success.
    for (const id of conversationIds.slice(PAGE)) {
      expect(deleted).toContain(id);
    }

    // FINISH.md P0-920. The consequence above is only reachable if the second
    // request named the parameter the handler reads. Asserted here as itself so
    // a regression reports "the request said cursor=" rather than a count.
    const listRequests = listCalls.filter((p) => p.startsWith('/conversations?'));
    expect(listRequests.length).toBe(2);
    expect(listRequests[1]).toContain(`${SERVER_CURSOR_PARAM}=`);
    expect(listRequests[1]).not.toContain('cursor=');
  });

  it('reports a delete it could not finish instead of clearing the list anyway', async () => {
    undeletable = new Set([conversationIds[3], conversationIds[60]]);

    render(<SettingsAccountTab />);
    await pressDeleteAllTwice();

    const alert = await screen.findByTestId('delete-all-error');
    expect(alert.textContent).toContain('2 of 63');
    expect(alert.textContent).toContain('still on this device');

    // A refusal must not also empty the sidebar. Clearing the list on failure
    // is what made a refused delete look exactly like a completed one.
    expect(useConversationStore.getState().conversations.length).toBeGreaterThan(0);
  });
});
