// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import type { Message } from '@rigrun/chat-engine';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      if (path === '/health') return { air_gapped: true };
      if (path === '/models/local') {
        return {
          models: [],
          gpu: { detected: true, name: 'AMD Radeon RX 9070 XT', totalVramMb: 16384, availableVramMb: 16384 },
        };
      }
      if (path === '/models/local/status') {
        return {
          ollamaHealthy: true,
          ollamaUrl: 'http://127.0.0.1:11434',
          modelCount: 0,
          gpu: { detected: true, name: 'AMD Radeon RX 9070 XT', totalVramMb: 16384, availableVramMb: 16384 },
        };
      }
      if (path === '/models/recommend') {
        return { model: 'qwen2.5:7b', tier: 'standard', displayName: 'Qwen 2.5 7B', reason: 'Fits 16 GB', estimatedVramGb: 5, availableVramGb: 16 };
      }
      if (path === '/models/cloud') return { models: [], favorites: [] };
      return {};
    }),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
    getBackendUrl: () => 'http://localhost:8787',
  };
});

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: (i: number) => number }) => {
    let start = 0;
    const items = Array.from({ length: count }, (_, index) => {
      const size = estimateSize(index);
      const row = { index, key: index, start, size, end: start + size, lane: 0 };
      start += size;
      return row;
    });
    return {
      getVirtualItems: () => items,
      getTotalSize: () => start,
      scrollToIndex: () => {},
      measureElement: () => {},
    };
  },
}));

import { ResearchCard } from '../research-card';
import { ContentPanelResearch } from '../content-panel-research';
import { MessageList } from '../message-list';
import { SettingsModelsTab } from '@/features/sidebar/settings-models-tab';
import { SendMessageProvider } from '@/hooks/SendMessageContext';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useResearchStore } from '@/stores/researchStore';
import { useConversationStore } from '@/stores/conversationStore';

beforeEach(() => {
  useContentPanelStore.getState().close();
  useResearchStore.getState().reset();
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  }
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('R4 polish items from live re-drive', () => {
  it('clicking a completed ResearchCard with reportMarkdown opens the report panel directly, and Preview Report sits near the top of ContentPanelResearch', () => {
    render(
      <ResearchCard
        research={{
          id: 'res-gguf',
          phase: 'complete',
          title: 'GGUF vs Safetensors',
          totalSources: 33,
          elapsedSeconds: 42,
          reportMarkdown: '# GGUF vs Safetensors\n\nDetailed findings.',
          sources: [{ id: 1, title: 'GGUF Spec', url: 'https://huggingface.co/docs/hub/gguf', domain: 'huggingface.co' }],
        }}
      />,
    );

    fireEvent.click(screen.getByText('GGUF vs Safetensors'));
    expect(useContentPanelStore.getState().isOpen).toBe(true);
    expect(useContentPanelStore.getState().contentType).toBe('report');

    cleanup();

    useResearchStore.setState({
      activeResearchId: 'res-gguf',
      phase: 'complete',
      title: 'GGUF vs Safetensors',
      query: 'Compare GGUF vs safetensors',
      totalSources: 33,
      queriesTotal: 4,
      queriesCompleted: 4,
      reportMarkdown: '# GGUF vs Safetensors\n\nDetailed findings.',
      plan: {
        title: 'GGUF vs Safetensors',
        totalQueries: 4,
        subTopics: [{ agentIndex: 0, name: 'GGUF History', queries: ['q1'] }],
      },
      subTopics: [{ agentIndex: 0, name: 'GGUF History', status: 'complete', sourceCount: 33 }],
    });

    const { container } = render(<ContentPanelResearch />);
    const fullText = container.textContent ?? '';
    const previewIdx = fullText.indexOf('Preview Report');
    const planIdx = fullText.indexOf('Research Plan');
    expect(previewIdx).toBeGreaterThan(-1);
    expect(planIdx).toBeGreaterThan(-1);
    expect(previewIdx).toBeLessThan(planIdx);
  });

  it('renders N4 Air-gapped download reason as visible text on Settings > Models', async () => {
    render(<SettingsModelsTab />);

    await waitFor(() => {
      expect(
        screen.getByText(/Air-gapped is on, so RigRun will not download models/i),
      ).toBeInTheDocument();
    });
  });

  it('keeps horizontal px-4 padding on absolute-positioned MessageList rows so narrow 1280px split view never touches the sidebar', () => {
    useConversationStore.setState({
      activeConversationId: 'conv-1',
      activeConversation: { id: 'conv-1', title: 'Lighthouse' } as never,
      hasMoreMessages: false,
      loadingMoreMessages: false,
    });

    const messages: Message[] = [
      {
        id: 'm-1',
        conversationId: 'conv-1',
        role: 'assistant',
        content: { type: 'text', text: 'Here is the click counter page.' },
        createdAt: '2026-11-17T18:00:00Z',
        parentId: null,
        childrenIds: [],
      } as unknown as Message,
    ];

    const { container } = render(
      <SendMessageProvider>
        <MessageList messages={messages} />
      </SendMessageProvider>,
    );
    const rowEl = container.querySelector('[data-message-id="m-1"]');
    expect(rowEl).not.toBeNull();
    expect(rowEl?.className).toContain('px-4');
  });
});
