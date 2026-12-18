// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A conversation's marking can be corrected from the header (FINISH.md P0-102).
 *
 * The badge was an inert <span>. That mattered concretely, not theoretically:
 * P3-147 verified that "Start from Template" produces `unclassified` even when
 * Settings -> Privacy -> Default classification is CUI, so conversations with
 * the wrong marking already exist on users' disks -- and there was no surface
 * anywhere in the product that could change one.
 *
 * These render the REAL ConversationHeader and drive the REAL control, then
 * assert on the request the REAL store built. The only seam is apiFetch, which
 * is where the network would be. Reverting the badge to a <span>, or dropping
 * `classification` from the store's PATCH body, fails these.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';

const apiFetchMock = vi.fn();
// The classification badge is chrome for a DoD deployment (2026-09-24): a
// public AGPL build shows no marking control at all, because offering SECRET
// and TOP SECRET to whoever downloaded a local chat app is government
// paperwork rendered at a stranger. These cases are about the CONTROL, so
// they declare the posture that has one.
vi.mock('@/lib/dod-posture', () => ({
  HAS_DOD_POSTURE: true,
  CONSENT_BANNER_POSTURE: 'dod',
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    // P0-218: `...actual` means an export nobody names here is the LIVE one, and
    // apiFetchRaw is the other function in lib/api.ts that calls fetch(). Naming
    // it is what keeps the spread from trading a drift bug for a network bug.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ConversationHeader } from '../components/conversation-header';
import { useConversationStore } from '@/stores/conversationStore';

const CONV_ID = 'conv_00000000deadbeef';

function seedConversation(classification: string): void {
  act(() => {
    useConversationStore.setState({
      activeConversationId: CONV_ID,
      conversations: [
        {
          id: CONV_ID,
          title: 'Pier Sixteen Loading Plan',
          model: 'test-model',
          preview: '',
          pinned: false,
          archived: false,
          message_count: 2,
          total_tokens: 0,
          total_cost: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          classification,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      ],
      messages: [],
    });
  });
}

beforeEach(() => {
  apiFetchMock.mockReset();
  apiFetchMock.mockResolvedValue({
    id: CONV_ID,
    title: 'Pier Sixteen Loading Plan',
    model: 'test-model',
    classification: 'secret',
    pinned: false,
    archived: false,
    updated_at: new Date().toISOString(),
  });
});

afterEach(() => {
  cleanup();
});

describe('correcting a conversation classification from the header', () => {
  it('the badge is an interactive control, not a label', () => {
    seedConversation('unclassified');
    render(
      <ConversationHeader conversationId={CONV_ID} title="Pier Sixteen Loading Plan" classification="unclassified" />,
    );

    const control = screen.getByLabelText('Conversation classification');
    // A <span> has no value and cannot be changed. This is the whole defect.
    expect(control.tagName.toLowerCase()).toBe('select');
    expect((control as HTMLSelectElement).value).toBe('UNCLASSIFIED');
  });

  it('sends the corrected marking to the server in the stored lowercase form', async () => {
    seedConversation('unclassified');
    render(
      <ConversationHeader conversationId={CONV_ID} title="Pier Sixteen Loading Plan" classification="unclassified" />,
    );

    fireEvent.change(screen.getByLabelText('Conversation classification'), {
      target: { value: 'SECRET' },
    });

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());

    const [path, init] = apiFetchMock.mock.calls[0] as [string, RequestInit];
    expect(path).toBe(`/conversations/${CONV_ID}`);
    expect(init.method).toBe('PATCH');
    // Lowercase on the wire. The server's ValidClassifications is lowercase and
    // rejects "SECRET" outright, so sending the display form would make every
    // correction fail with a 400.
    expect(JSON.parse(String(init.body))).toMatchObject({ classification: 'secret' });
  });

  it('does not send a request when the marking is unchanged', async () => {
    seedConversation('unclassified');
    render(
      <ConversationHeader conversationId={CONV_ID} title="Pier Sixteen Loading Plan" classification="unclassified" />,
    );

    fireEvent.change(screen.getByLabelText('Conversation classification'), {
      target: { value: 'UNCLASSIFIED' },
    });

    // A no-op correction would still write a conversation.reclassify record
    // into the audit chain, which is noise an auditor has to read past.
    await new Promise((r) => setTimeout(r, 0));
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('an unrelated update carries no classification, so a rename cannot reclassify', async () => {
    seedConversation('secret');
    await act(async () => {
      await useConversationStore.getState().updateConversation(CONV_ID, { title: 'Renamed' });
    });

    const [, init] = apiFetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body).not.toHaveProperty('classification');
  });

  it('the corrected marking reaches the sidebar list, not just the active conversation', async () => {
    seedConversation('unclassified');
    await act(async () => {
      await useConversationStore
        .getState()
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .updateConversation(CONV_ID, { classification: 'SECRET' } as any);
    });

    // The whole point of the correction is that the badge was wrong. A list
    // that keeps rendering the old value has not been corrected.
    //
    // P3-168: this assertion is UPPERCASE and the one two tests above is
    // lowercase, and that pair IS the resolution of the row rather than an
    // inconsistency. `secret` is what goes out on the WIRE -- Go's
    // `chat.ValidClassifications` is lowercase and refuses `"SECRET"` outright.
    // `SECRET` is what the app HOLDS, because `ClassificationLevel`,
    // `CLASSIFICATION_ORDER`, `CLASSIFICATION_MARKINGS` and every rendering
    // table are keyed uppercase. Before the fix the store normalized on write
    // and never on read, so this list held the server's `'secret'` while the
    // enum said `'SECRET'`; the two ends did not agree, and each consumer
    // papered over it with a `toUpperCase()` of its own.
    const listed = useConversationStore.getState().conversations.find((c) => c.id === CONV_ID);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((listed as any).classification).toBe('SECRET');
    // Same value, same representation, in BOTH halves of the store. A list row
    // and an activeConversation that disagree about the marking of one
    // conversation is the defect in miniature.
    expect(useConversationStore.getState().activeConversation?.classification).toBe('SECRET');
  });

  it('normalizes the marking on READ, so the app never holds the wire form', async () => {
    // The read half of P3-168, driven at the boundary that is actually used:
    // `fetchConversations` ingests exactly what the server sends. Deleting the
    // `fromStoredClassification` call in `sanitizeConversationMeta` fails here.
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({
      items: [
        {
          id: CONV_ID,
          title: 'Pier Sixteen Loading Plan',
          model: 'test-model',
          preview: '',
          pinned: false,
          archived: false,
          message_count: 2,
          total_tokens: 0,
          total_cost: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          // The wire form. This is what Go stores and what Go returns.
          classification: 'cui',
        },
      ],
      next_cursor: null,
    });

    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });

    const listed = useConversationStore.getState().conversations.find((c) => c.id === CONV_ID);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((listed as any).classification).toBe('CUI');
  });

  it('an absent marking stays absent through the read boundary', async () => {
    // P3-192's shape, guarded on the client side. A conversation the server
    // never marked must arrive here UNMARKED -- not backfilled to
    // 'UNCLASSIFIED', which is the one value both egress gates permit. 33B's
    // export gate deliberately has no table entry for `""`; fabricating a
    // marking here would defeat that gate from the client.
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({
      items: [
        {
          id: CONV_ID,
          title: 'Unmarked',
          model: 'test-model',
          preview: '',
          pinned: false,
          archived: false,
          message_count: 0,
          total_tokens: 0,
          total_cost: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
      next_cursor: null,
    });

    await act(async () => {
      await useConversationStore.getState().fetchConversations();
    });

    const listed = useConversationStore.getState().conversations.find((c) => c.id === CONV_ID);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((listed as any).classification).toBeUndefined();
  });

  it('CONFIDENTIAL survives the round trip in both directions', async () => {
    // P3-158 closed the enum-membership divergence; this is the store's wire
    // table catching up. `CONFIDENTIAL` had no entry in that hand-listed
    // uppercase->lowercase map for as long as the enum lacked the member, and
    // the map is now DERIVED from the enum, so it cannot be missing one again.
    seedConversation('unclassified');
    apiFetchMock.mockResolvedValue({
      id: CONV_ID,
      title: 'Pier Sixteen Loading Plan',
      model: 'test-model',
      classification: 'confidential',
      pinned: false,
      archived: false,
      updated_at: new Date().toISOString(),
    });

    await act(async () => {
      await useConversationStore
        .getState()
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .updateConversation(CONV_ID, { classification: 'CONFIDENTIAL' } as any);
    });

    const [, init] = apiFetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ classification: 'confidential' });
    expect(useConversationStore.getState().activeConversation?.classification).toBe('CONFIDENTIAL');
  });
});
