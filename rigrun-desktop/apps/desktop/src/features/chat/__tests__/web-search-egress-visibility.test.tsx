// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Web search egress is visible in the CLOSED composer, and an overridden
 * control says so (FINISH.md P0-94, P3-64, P3-134).
 *
 * These render the REAL RichInputContainer — the actual + menu, the actual
 * badge strip, the actual send handler — and drive it with real clicks. What
 * is asserted is what a user can see without opening anything, and what the
 * request body will carry.
 *
 * Two seams: SendMessageContext (the composer reads only `streamingModel`
 * from it, and the alternative is standing up the whole streaming stack) and
 * apiFetch (the air-gap read). Everything else is the shipping component.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn().mockResolvedValue({ paranoid_mode: false });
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
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null }),
}));

import { RichInputContainer } from '../components/rich-input-container';
import { useAttachmentStore } from '../stores/attachmentStore';
import { useConversationStore } from '@/stores/conversationStore';
import { CAP_WEB_SEARCH_KEY } from '@/lib/capability-prefs';
import { PARANOID_MODE_EVENT } from '../hooks/use-air-gapped';
import type { SendMetadata } from '../types';

/**
 * A composer is sendable with an already-uploaded attachment, which is the
 * only way to reach handleSend in jsdom: Tiptap's ProseMirror view ignores
 * synthetic key events, so typed text never sets hasContent. The send path
 * under test — the metadata it builds — is identical either way.
 */
function seedSendableAttachment(): void {
  useAttachmentStore.setState({
    attachments: [
      {
        id: 'att-1',
        file: null,
        name: 'note.txt',
        mimeType: 'text/plain',
        sizeBytes: 10,
        status: 'ready',
        progress: 100,
        previewUrl: null,
        serverFileId: 'file-1',
        thumbnailUrl: null,
      },
    ],
    isUploading: false,
    error: null,
  });
}

function setActiveClassification(classification: string | null): void {
  useConversationStore.setState({
    activeConversation: classification
      ? ({ id: 'conv-1', classification } as never)
      : null,
  });
}

function openMenu(): void {
  fireEvent.click(screen.getByTestId('toggle-menu-button'));
}

async function clickSend(): Promise<void> {
  await act(async () => {
    screen.getByTestId('send-button').click();
  });
}

/** The metadata the composer handed to onSend, or undefined if it sent none. */
function sentMetadata(onSend: ReturnType<typeof vi.fn>): SendMetadata | undefined {
  return onSend.mock.calls[0]?.[2] as SendMetadata | undefined;
}

describe('web search egress visibility', () => {
  beforeEach(() => {
    apiFetchMock.mockClear();
    apiFetchMock.mockResolvedValue({ paranoid_mode: false });
    localStorage.clear();
    setActiveClassification(null);
    useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
  });

  afterEach(() => {
    cleanup();
    setActiveClassification(null);
  });

  // -------------------------------------------------------------------------
  // P3-64 / P3-134 — the default, and the indicator
  // -------------------------------------------------------------------------

  it('is OFF by default on a fresh install, and sends no web_search', async () => {
    const onSend = vi.fn();
    seedSendableAttachment();
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    expect(screen.queryByTestId('web-search-pill')).toBeNull();
    openMenu();
    expect(screen.getByTestId('toggle-web-search').getAttribute('aria-checked')).toBe('false');

    fireEvent.keyDown(document, { key: 'Escape' });
    await clickSend();
    expect(sentMetadata(onSend)?.webSearch).toBeUndefined();
  });

  it('honours a stored preference of ON, and then SAYS SO in the closed composer', async () => {
    localStorage.setItem(CAP_WEB_SEARCH_KEY, 'true');
    const onSend = vi.fn();
    seedSendableAttachment();
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    // The whole finding: with the menu shut, the user can see that this send
    // will reach the network.
    const pill = screen.getByTestId('web-search-pill');
    expect(pill.textContent).toContain('Web search');
    expect(pill.getAttribute('title')).toContain('external search engine');

    await clickSend();
    expect(sentMetadata(onSend)?.webSearch).toBe(true);
  });

  it('turning it on from the + menu makes the pill appear without reopening anything', () => {
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    expect(screen.queryByTestId('web-search-pill')).toBeNull();

    openMenu();
    fireEvent.click(screen.getByTestId('toggle-web-search'));

    // The menu closed itself on toggle; the pill is what is left on screen.
    expect(screen.queryByTestId('toggle-web-search')).toBeNull();
    expect(screen.getByTestId('web-search-pill')).toBeTruthy();
  });

  it('the pill turns egress off in one click', () => {
    localStorage.setItem(CAP_WEB_SEARCH_KEY, 'true');
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    fireEvent.click(screen.getByTestId('web-search-pill'));
    expect(screen.queryByTestId('web-search-pill')).toBeNull();
  });

  // -------------------------------------------------------------------------
  // P3-134 — air-gapped mode overrides the control, and the control says so
  // -------------------------------------------------------------------------

  it('air-gapped mode: the + menu reports UNCHECKED, disabled, and names the policy', async () => {
    localStorage.setItem(CAP_WEB_SEARCH_KEY, 'true');
    const onSend = vi.fn();
    seedSendableAttachment();
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    await act(async () => {
      window.dispatchEvent(new CustomEvent(PARANOID_MODE_EVENT, { detail: true }));
    });

    // Closed composer: the blocked pill, carrying the reason.
    expect(screen.queryByTestId('web-search-pill')).toBeNull();
    const blocked = screen.getByTestId('web-search-blocked-pill');
    expect(blocked.textContent).toContain('air-gapped');

    // The + menu: this is the exact disagreement the row records — it used to
    // read aria-checked="true", disabled=false, while the backend logged
    // WEB_SEARCH_BLOCKED | reason=paranoid_mode.
    openMenu();
    const row = screen.getByTestId('toggle-web-search') as HTMLButtonElement;
    expect(row.getAttribute('aria-checked')).toBe('false');
    expect(row.disabled).toBe(true);
    expect(row.textContent).toContain('air-gapped');

    // And clicking it cannot re-arm it.
    fireEvent.click(row);
    expect(row.getAttribute('aria-checked')).toBe('false');

    fireEvent.keyDown(document, { key: 'Escape' });
    await clickSend();
    expect(sentMetadata(onSend)?.webSearch).toBeUndefined();
  });

  it('air-gapped mode: Research is UNCHECKED, disabled, and names the policy', async () => {
    const onSend = vi.fn();
    seedSendableAttachment();
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    // Arm Research first while online / not air-gapped.
    openMenu();
    fireEvent.click(screen.getByText('Research'));

    await act(async () => {
      window.dispatchEvent(new CustomEvent(PARANOID_MODE_EVENT, { detail: true }));
    });

    openMenu();
    const row = screen.getByTestId('toggle-research') as HTMLButtonElement;
    expect(row.getAttribute('aria-checked')).toBe('false');
    expect(row.disabled).toBe(true);
    expect(row.textContent).toContain('air-gapped');

    fireEvent.keyDown(document, { key: 'Escape' });
    await clickSend();
    expect(sentMetadata(onSend)?.researchMode).toBeUndefined();
  });

  it('an air-gap read that FAILS does not claim egress is blocked', async () => {
    localStorage.setItem(CAP_WEB_SEARCH_KEY, 'true');
    apiFetchMock.mockRejectedValue(new Error('backend unreachable'));
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    await act(async () => { await Promise.resolve(); });

    // Not knowing is not the same as knowing it is off. The warning stands.
    expect(screen.getByTestId('web-search-pill')).toBeTruthy();
    expect(screen.queryByTestId('web-search-blocked-pill')).toBeNull();
  });

  // -------------------------------------------------------------------------
  // P0-94 — the CUI footer's guarantee and the control beneath it
  // -------------------------------------------------------------------------

  it('CUI: the control that contradicts the footer reports itself blocked', async () => {
    localStorage.setItem(CAP_WEB_SEARCH_KEY, 'true');
    const onSend = vi.fn();
    seedSendableAttachment();
    setActiveClassification('CUI');
    render(<RichInputContainer onSend={onSend} isStreaming={false} />);

    const blocked = screen.getByTestId('web-search-blocked-pill');
    expect(blocked.textContent).toContain('CUI');

    openMenu();
    const row = screen.getByTestId('toggle-web-search') as HTMLButtonElement;
    expect(row.getAttribute('aria-checked')).toBe('false');
    expect(row.disabled).toBe(true);
    expect(row.textContent).toContain('CUI');

    fireEvent.keyDown(document, { key: 'Escape' });
    await clickSend();
    expect(sentMetadata(onSend)?.webSearch).toBeUndefined();
  });

  it('lowercase markings from the backend block just as hard as uppercase ones', () => {
    localStorage.setItem(CAP_WEB_SEARCH_KEY, 'true');
    // conversationStore maps UPPERCASE to lowercase on write and never
    // normalizes on read, so "cui" is what the store actually holds.
    setActiveClassification('cui');
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    expect(screen.queryByTestId('web-search-pill')).toBeNull();
    expect(screen.getByTestId('web-search-blocked-pill')).toBeTruthy();
  });

  it('the pill survives the EMPTY state, which is where the first message is typed', () => {
    localStorage.setItem(CAP_WEB_SEARCH_KEY, 'true');
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} isEmpty />);
    // The badge row below the composer carries `isEmpty ? 'hidden'`, which is
    // why this indicator does not live there: a fresh install's very first
    // send happens on the landing screen.
    expect(screen.getByTestId('web-search-pill')).toBeTruthy();
  });

  it('UNCLASSIFIED does not block — the gate is a marking, not a mood', () => {
    localStorage.setItem(CAP_WEB_SEARCH_KEY, 'true');
    setActiveClassification('UNCLASSIFIED');
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    expect(screen.getByTestId('web-search-pill')).toBeTruthy();
    expect(screen.queryByTestId('web-search-blocked-pill')).toBeNull();
  });
});
