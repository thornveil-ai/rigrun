// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
  };
});

import { ArtifactsGallery } from '../artifacts-gallery';
import { openArtifactInChat } from '../open-artifact';
import { useConversationStore } from '@/stores/conversationStore';
import { useArtifactStore } from '@/stores/artifactStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';

beforeEach(() => {
  mockApiFetch.mockReset();
  useConversationStore.getState().reset();
  useArtifactStore.getState().reset();
  useContentPanelStore.getState().close();
});

afterEach(() => {
  cleanup();
});

describe('B48 — an Artifacts gallery card opens its artifact in the side panel', () => {
  it('the card hands over the artifact id', async () => {
    mockApiFetch.mockImplementation(async (path: string) => {
      if (path === '/artifacts') {
        return {
          artifacts: [
            {
              id: 'art_1',
              conversation_id: 'conv_1',
              title: 'Click Counter Page',
              type: 'html',
              versions: [],
            },
          ],
        };
      }
      return {};
    });

    const spy = vi.fn();
    render(<ArtifactsGallery embedded onLeave={() => {}} onOpenConversation={spy} />);

    const card = await screen.findByRole('button', { name: /Click Counter Page/i });
    fireEvent.click(card);

    expect(spy).toHaveBeenCalledWith('conv_1', 'art_1');
  });

  it('openArtifactInChat ends with the artifact panel open', async () => {
    mockApiFetch.mockImplementation(async (path: string) => {
      if (path === '/conversations/conv_1') {
        return {
          conversation: {
            id: 'conv_1',
            title: 'Counter chat',
            model: 'auto',
            pinned: false,
            archived: false,
            message_count: 2,
            total_tokens: 0,
            total_cost: 0,
            created_at: '2026-08-01T10:00:00Z',
            updated_at: '2026-08-01T10:00:01Z',
          },
          messages: [],
        };
      }
      if (path === '/conversations/conv_1/artifacts') {
        return {
          artifacts: [
            {
              id: 'art_1',
              conversation_id: 'conv_1',
              type: 'html',
              title: 'Click Counter Page',
              current_version: 1,
              versions: [
                {
                  id: 'art_1_v1',
                  version: 1,
                  content: '<p>hi</p>',
                  title: 'Click Counter Page',
                  created_at: '2026-08-01T10:00:01Z',
                  message_id: 'msg_1',
                },
              ],
              classification: 'unclassified',
              created_at: '2026-08-01T10:00:01Z',
              updated_at: '2026-08-01T10:00:01Z',
            },
          ],
          total: 1,
        };
      }
      return {};
    });

    await openArtifactInChat('conv_1', 'art_1');

    const panel = useContentPanelStore.getState();
    expect(panel.isOpen).toBe(true);
    expect(panel.contentType).toBe('artifact');
    expect(panel.contentData).toEqual({ artifactId: 'art_1' });
  });

  it('renders two legacy chats sharing id=art_app_main without React duplicate-key warnings and routes each to its own chat', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockApiFetch.mockResolvedValueOnce({
      artifacts: [
        {
          id: 'art_app_main',
          conversation_id: 'conv_1',
          conversation_title: 'Chat One',
          title: 'Dice Roller',
          type: 'html',
          versions: [],
        },
        {
          id: 'art_app_main',
          conversation_id: 'conv_2',
          conversation_title: 'Chat Two',
          title: 'Pomodoro Timer',
          type: 'html',
          versions: [],
        },
      ],
    });

    const spy = vi.fn();
    render(<ArtifactsGallery embedded onLeave={() => {}} onOpenConversation={spy} />);

    const card1 = await screen.findByRole('button', { name: /Dice Roller/i });
    const card2 = await screen.findByRole('button', { name: /Pomodoro Timer/i });

    const keyWarnings = errSpy.mock.calls
      .map((c) => c.map(String).join(' '))
      .filter((msg) => /same key|two children with the same key/i.test(msg));
    errSpy.mockRestore();

    expect(keyWarnings).toEqual([]);

    fireEvent.click(card1);
    expect(spy).toHaveBeenLastCalledWith('conv_1', 'art_app_main');
    fireEvent.click(card2);
    expect(spy).toHaveBeenLastCalledWith('conv_2', 'art_app_main');
  });
});
