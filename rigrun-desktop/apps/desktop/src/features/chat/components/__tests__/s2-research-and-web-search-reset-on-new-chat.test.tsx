// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw must not be called in unit test');
    }),
    getBackendUrlAsync: vi.fn(async () => 'http://127.0.0.1:0'),
  };
});

import { RichInputContainer } from '../rich-input-container';
import { SendMessageProvider } from '@/hooks/SendMessageContext';
import { useAttachmentStore } from '../../stores/attachmentStore';
import { useCodeModeStore } from '@/stores/codeModeStore';
import { useImagegenStore } from '@/stores/imagegenStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { useConversationStore } from '@/stores/conversationStore';
import { useResearchStore } from '@/stores/researchStore';
import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';

async function openMenu(): Promise<void> {
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-testid="toggle-menu-button"]')!.click();
  });
}

async function clickRow(label: string): Promise<void> {
  const row = Array.from(document.querySelectorAll('[role="menuitemcheckbox"]')).find((r) =>
    (r.textContent || '').trim().startsWith(label),
  );
  if (!row) throw new Error(`no + menu row starting with ${label}`);
  await act(async () => {
    (row as HTMLButtonElement).click();
  });
}

async function menuState(): Promise<Record<string, string | null>> {
  await openMenu();
  const out: Record<string, string | null> = {};
  for (const r of document.querySelectorAll('[role="menuitemcheckbox"]')) {
    const label = (r.textContent || '').trim();
    if (label.startsWith('Research')) out.research = r.getAttribute('aria-checked');
    if (label.startsWith('Web search')) out.webSearch = r.getAttribute('aria-checked');
  }
  await act(async () => {
    document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  return out;
}

describe('S2 — Research and Web search do not carry into the next new chat', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({});
    localStorage.clear();
    useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
    useCodeModeStore.setState({ active: false, state: 'Off', loading: false, plan: null, error: null });
    seedStore(useContentPanelStore);
    seedStore(useImagegenStore);
    seedStore(useConversationStore);
    seedStore(useResearchStore, {}, { acknowledgeLeaks: ['snapshots'] });
    seedStore(useToolsStore);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('resets Research and Research-armed Web search when switching to another chat', async () => {
    const onSend = vi.fn();
    const { rerender } = render(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} conversationId="conv-1" />
      </SendMessageProvider>,
    );

    await openMenu();
    await clickRow('Research');
    expect(await menuState()).toEqual({ research: 'true', webSearch: 'true' });

    // Switch to a new conversation while the composer stays mounted.
    rerender(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} conversationId="conv-2" />
      </SendMessageProvider>,
    );
    expect(await menuState()).toEqual({ research: 'false', webSearch: 'false' });
  });

  it('resets manually enabled Web search when clicking New Chat (conv-1 -> undefined)', async () => {
    const onSend = vi.fn();
    const { rerender } = render(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} conversationId="conv-1" />
      </SendMessageProvider>,
    );

    await openMenu();
    await clickRow('Web search');
    expect(await menuState()).toEqual({ research: 'false', webSearch: 'true' });

    // Open a blank New Chat (conversationId becomes undefined).
    rerender(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} conversationId={undefined} />
      </SendMessageProvider>,
    );
    expect(await menuState()).toEqual({ research: 'false', webSearch: 'false' });
  });

  it('keeps toggles armed across the initial undefined -> conv-new creation edge', async () => {
    const onSend = vi.fn();
    const { rerender } = render(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} conversationId={undefined} />
      </SendMessageProvider>,
    );

    await openMenu();
    await clickRow('Web search');
    expect(await menuState()).toEqual({ research: 'false', webSearch: 'true' });

    rerender(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} conversationId="conv-created" />
      </SendMessageProvider>,
    );
    expect(await menuState()).toEqual({ research: 'false', webSearch: 'true' });
  });
});
