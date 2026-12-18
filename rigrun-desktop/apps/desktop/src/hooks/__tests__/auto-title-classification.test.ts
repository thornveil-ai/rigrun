// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The auto-title call carries the marking of the message it was derived from
 * (FINISH.md P0-94).
 *
 * The lead in the row: immediately after a CUI conversation was correctly
 * refused a cloud tier —
 *
 *   ROUTE_V2 | tier=Local ... reason="Classification CUI blocks cloud routing"
 *
 * — the backend logged, for the SAME content:
 *
 *   ROUTE_DECISION | model=auto tier=GPT-4o classification=UNCLASSIFIED
 *
 * That second line is this function. It POSTs the user's message and the
 * assistant's reply to /v1/chat/completions with no X-Classification, so the
 * server has nothing to route on but the text. Cloud happened to be
 * unconfigured, so nothing left the machine; the marking was still being
 * dropped on the way out, on the same screen whose footer promises "Stays on
 * this device — never sent to the cloud".
 *
 * Both directions are asserted: present when known, ABSENT when not. No
 * `?? 'UNCLASSIFIED'` here either — see the orchestrator's
 * classification-header.test.ts for why an invented marking is worse than none.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const updateConversation = vi.fn().mockResolvedValue(undefined);
const conversationsMock: Array<{ id: string; title: string }> = [];
vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: Object.assign(vi.fn(), {
    getState: () => ({ updateConversation, conversations: conversationsMock }),
  }),
  updateMessagesForConv: vi.fn(),
  getMessagesForConv: vi.fn().mockReturnValue([]),
}));
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    // P0-218: spread the real module so an export added to lib/api.ts cannot
    // silently vanish from this double. P3-372 is the cost of that: an export
    // nobody names is now the LIVE one, so both fetch-calling functions are
    // overridden below -- apiFetchRaw explicitly, even though nothing here
    // calls it today.
    ...actual,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    // P0-205: the SYNCHRONOUS seed useSendMessage now uses for its initial
    // `apiUrl` state. It used to be `typeof window !== 'undefined' ?
    // 'http://localhost:8787' : '/api'`, which handed every browser the
    // absolute default P0-61 removed. '' is what the real getBackendUrl()
    // returns outside Electron with no override: same origin, relative paths.
    getBackendUrl: vi.fn(() => ''),
    apiFetch: vi.fn().mockResolvedValue({}),
    getToken: vi.fn().mockReturnValue('test-token'),
    getApiBaseLive: () => 'http://127.0.0.1:8787/api/v1',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { generateAutoTitle } from '../useSendMessage';
import { useModelStore } from '@/stores/modelStore';

function titleResponse(title: string): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: title } }] }),
  } as unknown as Response;
}

/** Headers the auto-title POST actually went out with. */
function sentHeaders(fetchMock: ReturnType<typeof vi.fn>): Record<string, string> {
  return fetchMock.mock.calls[0][1].headers as Record<string, string>;
}

describe('auto-title carries the conversation classification', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    updateConversation.mockClear();
    conversationsMock.length = 0;
    fetchMock = vi.fn().mockResolvedValue(titleResponse('Base Access Question'));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends X-Classification for a CUI conversation', async () => {
    await generateAutoTitle(
      'conv-1',
      'user text',
      'assistant reply',
      'http://127.0.0.1:8787',
      'tok',
      'gemma4:e4b',
      'CUI',
    );
    expect(sentHeaders(fetchMock)['X-Classification']).toBe('CUI');
    // and the call is still the same call it was
    expect(sentHeaders(fetchMock)['Authorization']).toBe('Bearer tok');
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:8787/v1/chat/completions');
  });

  it('sends the marking verbatim, including the lowercase form the store holds', async () => {
    await generateAutoTitle(
      'conv-1', 'u', 'a', 'http://127.0.0.1:8787', 'tok', 'm', 'cui',
    );
    expect(sentHeaders(fetchMock)['X-Classification']).toBe('cui');
  });

  it('sends NO marking when the conversation has none — not a fabricated UNCLASSIFIED', async () => {
    await generateAutoTitle(
      'conv-1', 'u', 'a', 'http://127.0.0.1:8787', 'tok', 'm', null,
    );
    const headers = sentHeaders(fetchMock);
    expect(headers['X-Classification']).toBeUndefined();
    expect(JSON.stringify(headers)).not.toContain('UNCLASSIFIED');
  });

  it('omits it when the argument is not supplied at all', async () => {
    await generateAutoTitle('conv-1', 'u', 'a', 'http://127.0.0.1:8787', 'tok', 'm');
    expect(sentHeaders(fetchMock)['X-Classification']).toBeUndefined();
  });

  it('sends the backend model id, not the composite id', async () => {
    useModelStore.setState({
      localModels: [
        {
          name: 'qwen2.5:7b',
          size: 0,
          size_human: '0 B',
          digest: '',
          modified_at: '',
        },
      ],
    });
    await generateAutoTitle(
      'conv-1',
      'user text',
      'assistant reply',
      'http://127.0.0.1:8787',
      'tok',
      'local/qwen2.5:7b',
    );
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as { model: string };
    expect(sent.model).toBe('qwen2.5:7b');
  });

  it('a failed title request does not replace an existing fallback title', async () => {
    conversationsMock.push({ id: 'conv-1', title: 'Earlier first question...' });
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => ({}),
    } as unknown as Response);

    await generateAutoTitle(
      'conv-1',
      'Second follow-up question that is completely different',
      'assistant reply',
      'http://127.0.0.1:8787',
      'tok',
      'qwen2.5:7b',
    );
    expect(updateConversation).not.toHaveBeenCalled();
  });
});
