// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => ({ ok: true, json: async () => ({}) })),
  };
});

vi.mock('@/hooks/useSendMessage', () => ({
  useSendMessage: () => ({
    sendMessage: async () => {},
    regenerateResponse: async () => {},
    isSpeculative: false,
    cancel: () => {},
    streamingModel: null,
    lastWebSearchStatus: null,
    lastModelUpgrade: null,
  }),
}));

import { SendMessageProvider } from '@/hooks/SendMessageContext';
import { RichInputContainer } from '../rich-input-container';
import { CAP_CODE_EXEC_KEY } from '@/lib/capability-prefs';
import { useToolsStore } from '@/stores/toolsStore';

describe('M5 — Tools toggle persists as a standing preference across chats and restarts', () => {
  beforeEach(() => {
    localStorage.clear();
    useToolsStore.setState({ toolsEnabled: false });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    useToolsStore.setState({ toolsEnabled: false });
  });

  it('keeps Tools enabled after unmount/remount (restart + new chat) and remembers turning it off', async () => {
    const onSend = vi.fn();
    render(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} conversationId="conv-1" />
      </SendMessageProvider>,
    );

    fireEvent.click(screen.getByTestId('toggle-menu-button'));
    const toolsItem = await screen.findByRole('menuitemcheckbox', { name: /Tools/i });
    expect(toolsItem.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toolsItem);
    expect(localStorage.getItem(CAP_CODE_EXEC_KEY)).toBe('true');
    expect(useToolsStore.getState().toolsEnabled).toBe(true);

    // Simulate app restart + opening a fresh conversation
    cleanup();
    useToolsStore.setState({ toolsEnabled: false });

    render(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} conversationId="conv-2" />
      </SendMessageProvider>,
    );
    await waitFor(() => {
      expect(useToolsStore.getState().toolsEnabled).toBe(true);
    });
    fireEvent.click(screen.getByTestId('toggle-menu-button'));
    const toolsAfterRestart = await screen.findByRole('menuitemcheckbox', { name: /Tools/i });
    expect(toolsAfterRestart.getAttribute('aria-checked')).toBe('true');

    // Turning it off persists across the next restart too
    fireEvent.click(toolsAfterRestart);
    expect(localStorage.getItem(CAP_CODE_EXEC_KEY)).toBe('false');

    cleanup();
    useToolsStore.setState({ toolsEnabled: false });

    render(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} conversationId="conv-3" />
      </SendMessageProvider>,
    );
    fireEvent.click(screen.getByTestId('toggle-menu-button'));
    const toolsAfterDisable = await screen.findByRole('menuitemcheckbox', { name: /Tools/i });
    expect(toolsAfterDisable.getAttribute('aria-checked')).toBe('false');
  });
});
