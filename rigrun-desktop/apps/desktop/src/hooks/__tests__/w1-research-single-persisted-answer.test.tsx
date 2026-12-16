// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * W1: A completed Research run must leave ONE persisted assistant answer that
 * carries the report card — never two sibling assistant messages ("2 / 2" where
 * the active copy has only summary text and no card).
 *
 * Root cause: After V3 attached the server's `persistResearchMessage` under the
 * user's question (proper parent), `useSendMessage.onComplete` STILL executed
 * `POST /conversations/{id}/messages` with the streamed summary text, creating
 * a second sibling assistant message under the same user turn. When the user
 * had switched chats during the run, `currentMsg` could also be missing or hold
 * another chat's empty researchStore state, leaving version "2 / 2" (the new
 * active child) with "Click the report panel on the right" and NO card.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { Conversation, Message } from '@rigrun/chat-engine';

const { apiFetch, streamOptions } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  streamOptions: { current: null as Record<string, (...a: unknown[]) => void> | null },
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getApiBaseLive: () => 'http://127.0.0.1:8787/api/v1',
    apiFetch,
    getToken: vi.fn().mockReturnValue('test-token'),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw not expected in W1 test');
    }),
  };
});

vi.mock('@/features/chat/useStreamingChat', () => ({
  useStreamingChat: vi.fn((opts: Record<string, (...a: unknown[]) => void>) => {
    streamOptions.current = opts;
    return {
      streamingState: 'idle' as const,
      streamingContent: '',
      streamingModel: null,
      isSpeculative: false,
      reconnectAttempt: 0,
      reconnectMax: 3,
      sendMessage: vi.fn(),
      cancelStream: vi.fn(),
      cancelAll: vi.fn(),
    };
  }),
}));

import { useConversationStore, getMessagesForConv } from '@/stores/conversationStore';
import { useResearchStore } from '@/stores/researchStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useCodegenStore } from '@/stores/codegenStore';
import { useArtifactStore } from '@/stores/artifactStore';
import { useImagegenStore } from '@/stores/imagegenStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSkillsStore } from '@/stores/skillsStore';
import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';
import { useSendMessage } from '../useSendMessage';

describe('W1: completed research run leaves strictly one persisted assistant answer with its report card', () => {
  const CONV_RESEARCH = 'conv_research_w1';
  const CONV_OTHER = 'conv_other_w1';
  const USER_MSG_ID = 'msg_user_w1';
  const SERVER_RESEARCH_MSG_ID = 'msg_srv_research_w1';

  const makeConv = (id: string, title: string, rootId?: string) => ({
    id,
    title,
    model: 'auto',
    preview: '',
    created_at: '2026-11-28T22:00:00Z',
    updated_at: '2026-11-28T22:00:00Z',
    classification: 'UNCLASSIFIED',
    message_count: 0,
    ...(rootId ? { root_id: rootId } : {}),
  } as Conversation & { preview: string });

  const serverPersistedResearchMessages: Message[] = [
    {
      id: 'msg_root_w1',
      conversation_id: CONV_RESEARCH,
      parent_id: null,
      active_child_id: USER_MSG_ID,
      role: 'system',
      content: { type: 'text', text: '' },
      created_at: '2026-11-28T22:00:00Z',
      status: 'delivered',
      metadata: null,
    } as unknown as Message,
    {
      id: USER_MSG_ID,
      conversation_id: CONV_RESEARCH,
      parent_id: 'msg_root_w1',
      active_child_id: SERVER_RESEARCH_MSG_ID,
      role: 'user',
      content: { type: 'text', text: 'Compare heat pumps and gas furnaces' },
      created_at: '2026-11-28T22:00:01Z',
      status: 'delivered',
      metadata: null,
    } as unknown as Message,
    {
      id: SERVER_RESEARCH_MSG_ID,
      conversation_id: CONV_RESEARCH,
      parent_id: USER_MSG_ID,
      active_child_id: null,
      role: 'assistant',
      content: {
        type: 'text',
        text: 'Research complete (50 sources, 6m 24s). Click the report panel on the right to read the full analysis.',
      },
      metadata: {
        research: {
          id: 'res_w1_1',
          phase: 'complete',
          title: 'Heat Pumps vs. Gas Furnaces',
          reportMarkdown: '## Heat Pumps vs. Gas Furnaces\n\nDetailed analysis [^cite:1].',
          totalSources: 50,
          totalQueries: 20,
          pdfUrl: '/research/pdf/res_w1_1',
          responseId: 'res_w1_1',
        },
      },
      created_at: '2026-11-28T22:06:25Z',
      status: 'delivered',
    } as unknown as Message,
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    seedStore(useToolsStore, { isAgenticActive: false });
    seedStore(useResearchStore, {}, { acknowledgeLeaks: ['snapshots'] });
    seedStore(useContentPanelStore);
    seedStore(useCodegenStore);
    seedStore(useArtifactStore);
    seedStore(useImagegenStore);
    seedStore(useProjectStore);
    seedStore(useSkillsStore);
    const convResearch = makeConv(CONV_RESEARCH, 'New conversation', 'msg_root_w1');
    const convOther = makeConv(CONV_OTHER, 'Other chat');
    seedStore(useConversationStore, {
      activeConversationId: CONV_RESEARCH,
      activeConversation: convResearch,
      conversations: [convResearch, convOther],
      messages: [],
    });

    // Simulate a real backend conversation store: persistResearchMessage has
    // already written SERVER_RESEARCH_MSG_ID under USER_MSG_ID; any extra POST
    // from the client would create a second sibling assistant message ("2 / 2").
    apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path === `/conversations/${CONV_RESEARCH}` && (!init?.method || init.method === 'GET')) {
        return {
          id: CONV_RESEARCH,
          title: 'Heat Pumps vs. Gas Furnaces',
          messages: serverPersistedResearchMessages,
        };
      }
      if (path === `/conversations/${CONV_RESEARCH}/messages` && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body));
        const id = parsed.role === 'user' ? USER_MSG_ID : 'msg_dup_client_w1';
        return {
          id,
          conversation_id: CONV_RESEARCH,
          parent_id: parsed.parent_id ?? 'msg_root_w1',
          active_child_id: null,
          role: parsed.role,
          content: parsed.content,
          metadata: parsed.metadata ?? null,
          created_at: '2026-11-28T22:06:26Z',
          status: 'delivered',
        };
      }
      return {};
    });
  });

  it('does not POST a duplicate assistant message when a background Research run completes after switching chats', async () => {
    const { result } = renderHook(() => useSendMessage());

    await act(async () => {
      await result.current.sendMessage(
        'Compare heat pumps and gas furnaces',
        undefined,
        undefined,
        { researchMode: true, researchDepth: 'standard' },
      );
    });

    // User switches to another chat during the 6-minute Standard research run,
    // and the research chat is even evicted from the 3-slot client cache.
    useConversationStore.setState({
      activeConversationId: CONV_OTHER,
      activeConversation: makeConv(CONV_OTHER, 'Other chat'),
      messages: [],
    });

    await act(async () => {
      streamOptions.current?.onResearchEvent?.(
        'research_complete',
        {
          title: 'Heat Pumps vs. Gas Furnaces',
          total_sources: 50,
          total_queries: 20,
          elapsed_seconds: 384,
          digests: [],
          pdf_url: '/research/pdf/res_w1_1',
          response_id: 'res_w1_1',
          report_markdown: '## Heat Pumps vs. Gas Furnaces\n\nDetailed analysis [^cite:1].',
        } as never,
        { conversationId: CONV_RESEARCH, messageId: 'streaming-res' } as never,
      );
      streamOptions.current?.onResearchEvent?.(
        'research_report',
        {
          report_markdown: '## Heat Pumps vs. Gas Furnaces\n\nDetailed analysis [^cite:1].',
          pdf_url: '/research/pdf/res_w1_1',
          response_id: 'res_w1_1',
          message_id: SERVER_RESEARCH_MSG_ID,
        } as never,
        { conversationId: CONV_RESEARCH, messageId: 'streaming-res' } as never,
      );
      streamOptions.current?.onComplete?.({
        id: 'chat-msg-1',
        role: 'assistant',
        content:
          'Research complete (50 sources, 6m 24s). Click the report panel on the right to read the full analysis.',
        model: 'qwen2.5:7b',
        timestamp: Date.now(),
      } as never);
    });

    const assistantPostCalls = apiFetch.mock.calls.filter(([path, init]) => {
      if (path !== `/conversations/${CONV_RESEARCH}/messages`) return false;
      if ((init as { method?: string } | undefined)?.method !== 'POST') return false;
      const body = JSON.parse(String((init as { body?: string }).body ?? '{}'));
      return body.role === 'assistant';
    });

    // Strictly ZERO duplicate assistant POSTs from the client.
    expect(assistantPostCalls).toHaveLength(0);

    // Reconciled conversation holds strictly one assistant message carrying the report card.
    await waitFor(() => {
      const reconciled = getMessagesForConv(CONV_RESEARCH);
      const assistants = reconciled.filter((m) => m.role === 'assistant');
      expect(assistants).toHaveLength(1);
      expect(assistants[0].id).toBe(SERVER_RESEARCH_MSG_ID);
      const researchMeta = (assistants[0].metadata as { research?: { reportMarkdown?: string; phase?: string } })?.research;
      expect(researchMeta?.phase).toBe('complete');
      expect(researchMeta?.reportMarkdown).toContain('Heat Pumps vs. Gas Furnaces');
    });
  });

  it('also does not POST a duplicate assistant message when staying in the Research chat', async () => {
    const { result } = renderHook(() => useSendMessage());

    await act(async () => {
      await result.current.sendMessage(
        'Compare heat pumps and gas furnaces',
        undefined,
        undefined,
        { researchMode: true, researchDepth: 'standard' },
      );
    });

    await act(async () => {
      streamOptions.current?.onResearchEvent?.('research_report', {
        report_markdown: '## Heat Pumps vs. Gas Furnaces\n\nDetailed analysis [^cite:1].',
        pdf_url: '/research/pdf/res_w1_1',
        response_id: 'res_w1_1',
        message_id: SERVER_RESEARCH_MSG_ID,
      } as never);
      streamOptions.current?.onComplete?.({
        id: 'chat-msg-2',
        role: 'assistant',
        content: 'Research complete. Click the report panel on the right.',
        model: 'qwen2.5:7b',
        timestamp: Date.now(),
      } as never);
    });

    const assistantPostCalls = apiFetch.mock.calls.filter(([path, init]) => {
      if (path !== `/conversations/${CONV_RESEARCH}/messages`) return false;
      if ((init as { method?: string } | undefined)?.method !== 'POST') return false;
      const body = JSON.parse(String((init as { body?: string }).body ?? '{}'));
      return body.role === 'assistant';
    });
    expect(assistantPostCalls).toHaveLength(0);
  });

  it('control: normal non-research chat still persists its assistant reply via POST', async () => {
    const { result } = renderHook(() => useSendMessage());

    await act(async () => {
      await result.current.sendMessage('What is 2 + 2?');
    });
    await act(async () => {
      streamOptions.current?.onComplete?.({
        id: 'chat-msg-3',
        role: 'assistant',
        content: '4',
        model: 'gemma3:4b',
        timestamp: Date.now(),
      } as never);
    });

    const assistantPostCalls = apiFetch.mock.calls.filter(([path, init]) => {
      if (path !== `/conversations/${CONV_RESEARCH}/messages`) return false;
      if ((init as { method?: string } | undefined)?.method !== 'POST') return false;
      const body = JSON.parse(String((init as { body?: string }).body ?? '{}'));
      return body.role === 'assistant';
    });
    expect(assistantPostCalls).toHaveLength(1);
  });
});
