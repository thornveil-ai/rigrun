// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));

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
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    apiErrorStatus: (err: unknown) =>
      err instanceof Error ? (err as Error & { status?: number }).status : undefined,
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});
// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});
vi.mock('@/lib/secure-storage', () => ({
  SecureStorage: { purgeAll: vi.fn() },
  destroySecureStorage: vi.fn(),
}));
vi.mock('@/stores/contentPanelStore', () => ({
  useContentPanelStore: { getState: vi.fn().mockReturnValue({ close: vi.fn() }) },
}));
vi.mock('@/stores/researchStore', () => ({
  useResearchStore: {
    getState: vi.fn().mockReturnValue({
      reset: vi.fn(),
      snapshotForConversation: vi.fn(),
      hydrateForConversation: vi.fn(),
    }),
  },
}));
vi.mock('@rigrun/shared/sanitize', () => ({
  sanitizeTextInput: vi.fn((s: string) => s),
  // FINISH.md P0-1681: ingestMessage now filters stored message text.
  // Pass-through here -- the filter has its own tests.
  sanitizeMessageText: vi.fn((s: string) => s),
}));

import { useConversationStore } from '../conversationStore';

/**
 * FINISH.md P0-99 — picking FOUO must not stamp the conversation CONFIDENTIAL.
 *
 * FOUO is a DISSEMINATION CONTROL. CONFIDENTIAL is a NATIONAL-SECURITY
 * CLASSIFICATION LEVEL. The store mapped the first onto the second, so a user
 * chose one marking from the Privacy tab and the conversation was recorded, and
 * exported, and gated, under a different and HIGHER one -- an upgrade nobody
 * asked for, rendered in the same amber as CUI so it did not look wrong either.
 *
 * The mapping could not be corrected in this file alone while Go's
 * ValidClassifications had no `fouo` member: the client would have been sending
 * a value the server rejects. That member now exists (added on the Go side,
 * where every other layer -- ParseClassification, tools, sandbox,
 * storage/projects, routingapi -- already implemented FOUO), so this is the
 * whole of the client half.
 *
 * These assert against the body actually POSTed, not against an exported
 * helper, because the wire is where the defect was.
 */
describe('P0-99 — classification wire form', () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
    mockApiFetch.mockResolvedValue({
      id: 'conv-1',
      user_id: 'u',
      title: 'x',
      model: 'auto',
      system_prompt: '',
      classification: 'fouo',
      folder_id: null,
      project_id: null,
      pinned: false,
      archived: false,
      deleted_at: null,
      tags: [],
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      message_count: 0,
      total_tokens: 0,
      total_cost: 0,
      root_id: 'root',
      messages: [],
    });
  });

  function sentClassification(): string | undefined {
    const [, init] = mockApiFetch.mock.calls[0] as [string, { body: string }];
    return JSON.parse(init.body).classification;
  }

  it('sends FOUO as fouo, never as confidential', async () => {
    await useConversationStore
      .getState()
      .createConversation({ model: 'auto', title: 'n', classification: 'FOUO' });

    expect(sentClassification()).toBe('fouo');
    expect(sentClassification()).not.toBe('confidential');
  });

  it.each([
    ['UNCLASSIFIED', 'unclassified'],
    ['CUI', 'cui'],
    ['SECRET', 'secret'],
    ['TOP_SECRET', 'top_secret'],
  ])('leaves %s alone', async (picked, stored) => {
    await useConversationStore
      .getState()
      .createConversation({ model: 'auto', title: 'n', classification: picked as never });
    expect(sentClassification()).toBe(stored);
  });

  it('passes an unrecognised marking through lowercased rather than rewriting it', async () => {
    // The remaining half of P3-158: Go carries `confidential`, this enum does
    // not. A value the table has not been taught must reach the server as
    // itself, for the server to accept or refuse on its own terms. Substituting
    // a marking the table DOES know is the defect this row is about.
    await useConversationStore
      .getState()
            // 'CONFIDENTIAL' is not a member of the CLIENT enum -- that is the
      // remaining half of P3-158 and the cast says so out loud rather than
      // hiding it. A caller CAN reach this value (an imported conversation, a
      // marking corrected on another client), and what must not happen is the
      // table rewriting it into a level it does know.
      .createConversation({ model: 'auto', title: 'n', classification: 'CONFIDENTIAL' as never });
    expect(sentClassification()).toBe('confidential');
  });
});
