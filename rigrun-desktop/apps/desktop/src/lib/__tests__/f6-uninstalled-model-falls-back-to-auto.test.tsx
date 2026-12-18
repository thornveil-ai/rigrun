// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
  };
});

import { startNewConversation } from '@/lib/new-conversation';
import { useConversationStore } from '@/stores/conversationStore';
import { useModelStore } from '@/stores/modelStore';
import { ModelSelector } from '@/features/chat/components/model-selector';

const installed = (name: string) => ({
  name,
  size: 1,
  size_human: '1 B',
  digest: `sha256:${name}`,
  modified_at: '2026-12-01T00:00:00Z',
});

describe('a kept manual model that is no longer installed', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    useConversationStore.getState().reset();
    useModelStore.setState({ localModels: [], localModelsLoaded: false, cloudModels: [], cloudModelsLoaded: false });
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/conversations' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { model?: string };
        return { id: 'conv_x', title: 'New conversation', model: body.model ?? 'auto', created_at: '', updated_at: '' };
      }
      return {};
    });
  });

  afterEach(() => {
    cleanup();
    useConversationStore.getState().reset();
  });

  it('falls back to Auto for a new chat when the installed list no longer has it', async () => {
    useModelStore.setState({ localModels: [installed('gemma3:4b')], localModelsLoaded: true });
    useConversationStore.getState().setPendingModel('local/gemma4:12b');

    const conv = await startNewConversation();

    expect(conv?.model).toBe('auto');
    expect(useConversationStore.getState().pendingModel).toBe('auto');
  });

  it('keeps a model that is still installed', async () => {
    useModelStore.setState({ localModels: [installed('gemma4:12b')], localModelsLoaded: true });
    useConversationStore.getState().setPendingModel('local/gemma4:12b');

    expect((await startNewConversation())?.model).toBe('local/gemma4:12b');
  });

  it('keeps the choice while the installed list has not loaded yet', async () => {
    useConversationStore.getState().setPendingModel('local/gemma4:12b');

    expect((await startNewConversation())?.model).toBe('local/gemma4:12b');
  });

  it('falls back to Auto when a refreshed list drops the kept model', async () => {
    useConversationStore.getState().setPendingModel('local/gemma4:12b');
    apiFetchMock.mockImplementation(async (path: string) =>
      path === '/models/local' ? { models: [installed('gemma3:4b')] } : {},
    );

    await useModelStore.getState().fetchLocalModels();

    expect(useConversationStore.getState().pendingModel).toBe('auto');
  });

  it('falls back to Auto for a cloud model that is no longer offered, keeps one that is', async () => {
    const cloud = { id: 'anthropic/claude-x', name: 'Claude X', context_length: 1, pricing: { prompt: '0', completion: '0' } };
    useModelStore.setState({ cloudModels: [cloud], cloudModelsLoaded: true, favoritedCloudModels: ['anthropic/claude-x'] });

    useConversationStore.getState().setPendingModel('cloud/anthropic/claude-x');
    expect((await startNewConversation())?.model).toBe('cloud/anthropic/claude-x');

    useConversationStore.getState().setPendingModel('cloud/anthropic/gone');
    expect((await startNewConversation())?.model).toBe('auto');
  });
});

describe('the picker before the installed list loads', () => {
  beforeEach(() => {
    cleanup();
    useModelStore.setState({ localModels: [], localModelsLoaded: false, cloudModels: [], cloudModelsLoaded: false });
  });

  it('names a local/<name> chat by its model instead of Unknown Model', () => {
    render(<ModelSelector value="local/gemma4:12b" onChange={() => {}} />);
    expect(screen.queryByText(/Unknown Model/)).toBeNull();
    expect(screen.getByText('gemma4:12b')).toBeInTheDocument();
  });
});
