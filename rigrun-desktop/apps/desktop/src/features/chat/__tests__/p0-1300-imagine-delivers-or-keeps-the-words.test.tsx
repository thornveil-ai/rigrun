// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1300 / P0-1301 — image generation is NOT the Code Mode shape,
 * and the fix that fits it is a different one.
 *
 * WHAT WAS MEASURED FIRST, BECAUSE THE POINT WAS NOT TO ASSUME
 * ------------------------------------------------------------
 * Wave 57 deleted Code Mode's second composer and named image generation as
 * "the same shape, unfixed". It is not the same shape, on three counts:
 *
 *   * Code Mode had TWO submits. Image generation has ONE — `handleGenerate`
 *     inside `imagegen-prompt-panel.tsx`. `useSendMessage` cannot generate an
 *     image at all, so there is no second front door here to delete.
 *   * Code Mode's panel textarea rendered only at `state === 'Idle'` and
 *     carried one string, which the composer could express. The image panel
 *     carries nine more values it cannot: sampler, steps, CFG scale, seed,
 *     width, height, batch size, model, provider — plus the negative prompt.
 *     Moving those into the composer would BUILD a second front door rather
 *     than remove one.
 *   * The busy semantics differ. A Code Mode run is held by its panel; an
 *     image generation runs inside `imagegenStore.generateImages`, whose SSE
 *     reader lives in the store and whose output lands in the server file
 *     store (`restoreGenerations` reads it back after a restart). Evicting the
 *     image panel costs a VIEW, not work — so `imagegen-prompt` is
 *     deliberately NOT added to `BUSY_OCCUPANT`. An entry there asserts
 *     "replacing this destroys work", and here that assertion would be false.
 *
 * WHAT WAS ACTUALLY BROKEN — three ways for typed text to go nowhere, which is
 * P0-1080's family reached from the other side, plus a toggle that gated
 * nothing.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { render, screen, act, cleanup, waitFor } from '@testing-library/react';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    // P0-218: `...actual` means an export nobody names here is the LIVE one.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null }),
}));

import { RichInputContainer } from '../components/rich-input-container';
import { useCodeModeStore } from '@/stores/codeModeStore';
import { useContentPanelStore, type ImagegenPromptContentData } from '@/stores/contentPanelStore';
import { useImagegenStore } from '@/stores/imagegenStore';
import { useAttachmentStore } from '../stores/attachmentStore';
import { writeDraft, readDraft, clearDraft } from '../composer-draft';
import type { SendMetadata } from '../types';

type SendFn = (text: string, fileIds?: string[], metadata?: SendMetadata) => void;

const FROM_CONVERSATION = 'conv-before';
const TO_CONVERSATION = 'conv-under-test';

/**
 * Mount the real composer with `text` already in the real editor.
 *
 * Tiptap's ProseMirror view ignores jsdom's synthetic key events, so typed text
 * never sets `hasContent` and the send path is unreachable. This is the seam
 * `p0-1080-one-composer-submits-to-code-mode.test.tsx` established: the
 * composer's OWN draft-restore effect, driven by a conversation switch. No
 * editor double — a double of the box is the last thing a test about boxes
 * should introduce.
 */
function mountWithText(text: string, onSend: Mock<SendFn>): void {
  writeDraft(TO_CONVERSATION, text);
  const props = { onSend, isStreaming: false };
  const { rerender } = render(<RichInputContainer {...props} conversationId={FROM_CONVERSATION} />);
  act(() => {
    rerender(<RichInputContainer {...props} conversationId={TO_CONVERSATION} />);
  });
}

async function clickSend(): Promise<void> {
  await act(async () => {
    screen.getByTestId('send-button').click();
  });
}

function resetAll(): void {
  localStorage.clear();
  useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
  useCodeModeStore.setState({ active: false, state: 'Off', loading: false, plan: null, error: null });
  useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
  useImagegenStore.setState({ imageGenEnabled: false });
}

describe('P0-1300 — /imagine delivers, or it keeps the words', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({});
    resetAll();
  });

  afterEach(() => {
    cleanup();
    clearDraft(TO_CONVERSATION);
    clearDraft(FROM_CONVERSATION);
    resetAll();
  });

  // -------------------------------------------------------------------------
  // DEFECT 1 — the delivery was dropped when the panel was already the
  // occupant. The panel seeds `prompt` with `useState(data?.prefillPrompt)`,
  // which runs once, and `content-panel.tsx` gives the element no `key`.
  // -------------------------------------------------------------------------
  it('re-opening the Image Generator carries a NEW prompt into it', async () => {
    const onSend = vi.fn<SendFn>();
    // The panel is already the occupant, holding an earlier prompt.
    useContentPanelStore.setState({
      isOpen: true,
      contentType: 'imagegen-prompt',
      contentData: { prefillPrompt: 'a red fox' },
    });
    mountWithText('/imagine a blue whale', onSend);

    await clickSend();

    expect(onSend).not.toHaveBeenCalled();
    const after = useContentPanelStore.getState();
    expect(after.contentType).toBe('imagegen-prompt');
    expect((after.contentData as ImagegenPromptContentData).prefillPrompt).toBe('a blue whale');
  });

  it('the delivery is a NEW object every time, which is what the panel keys its effect on', () => {
    const panel = useContentPanelStore.getState();
    panel.open('imagegen-prompt', { prefillPrompt: 'a red fox' });
    const first = useContentPanelStore.getState().contentData;
    panel.open('imagegen-prompt', { prefillPrompt: 'a red fox' });
    const second = useContentPanelStore.getState().contentData;

    // `open` is the only writer of contentData and builds a fresh object per
    // call, so identity IS the delivery stamp. If a future change starts
    // reusing the object, the panel's `[data]` effect stops firing and the
    // silent drop comes back — this is the assertion that would catch it.
    expect(second).not.toBe(first);
  });

  // -------------------------------------------------------------------------
  // DEFECT 2 — a REFUSED open cleared the composer anyway.
  // -------------------------------------------------------------------------
  it('keeps the typed words when the panel refuses to open', async () => {
    // P0-1081: a live Code Mode run holds the panel and `open()` refuses.
    useCodeModeStore.setState({ active: true, state: 'Planning', loading: false });
    useContentPanelStore.setState({ isOpen: true, contentType: 'code-mode', contentData: null });
    const onSend = vi.fn<SendFn>();
    mountWithText('/imagine a red fox', onSend);

    await clickSend();

    // The panel stayed with Code Mode ...
    expect(useContentPanelStore.getState().contentType).toBe('code-mode');
    // ... the words were NOT sent to the model as a chat turn ...
    expect(onSend).not.toHaveBeenCalled();
    // ... and they were not thrown away either. `clearDraft` runs only on the
    // delivered path, so a surviving draft is the composer still holding them.
    expect(readDraft(TO_CONVERSATION)).toBe('/imagine a red fox');
  });

  // -------------------------------------------------------------------------
  // DEFECT 3 — a bare `/imagine` reached the model as a chat message, because
  // the old guard demanded a trailing space AND a non-empty remainder.
  // -------------------------------------------------------------------------
  it('opens the panel for a bare /imagine instead of sending it to the model', async () => {
    const onSend = vi.fn<SendFn>();
    mountWithText('/imagine', onSend);

    await clickSend();

    expect(onSend).not.toHaveBeenCalled();
    expect(useContentPanelStore.getState().contentType).toBe('imagegen-prompt');
    expect(
      (useContentPanelStore.getState().contentData as ImagegenPromptContentData).prefillPrompt,
    ).toBeUndefined();
  });

  it('still sends an ordinary message to the chat', async () => {
    const onSend = vi.fn<SendFn>();
    mountWithText('What is the capital of France?', onSend);

    await clickSend();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe('What is the capital of France?');
    expect(useContentPanelStore.getState().contentType).toBeNull();
  });
});

describe('P0-1301 — armed and on screen are one fact for Image Gen', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({});
    resetAll();
  });

  afterEach(() => {
    cleanup();
    clearDraft(TO_CONVERSATION);
    clearDraft(FROM_CONVERSATION);
    resetAll();
  });

  it('lights the badge while the Image Generator is the occupant', async () => {
    useContentPanelStore.setState({ isOpen: true, contentType: 'imagegen-prompt', contentData: {} });

    await act(async () => {
      render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    });

    await waitFor(() => {
      expect(screen.getByLabelText('Disable image generation')).toBeTruthy();
    });
    expect(useImagegenStore.getState().imageGenEnabled).toBe(true);
  });

  it('P3-1023: turning Image Gen off closes the panel, the way Code Mode does', async () => {
    useContentPanelStore.setState({ isOpen: true, contentType: 'imagegen-prompt', contentData: {} });

    await act(async () => {
      render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    });
    const badge = await screen.findByLabelText('Disable image generation');

    await act(async () => {
      badge.click();
    });

    // The audit measured the opposite: the badge went, and the panel — all 25
    // controls and the doubled refusal — stayed on screen.
    expect(useContentPanelStore.getState().isOpen).toBe(false);
    expect(useContentPanelStore.getState().contentType).toBeNull();
    await waitFor(() => {
      expect(screen.queryByLabelText('Disable image generation')).toBeNull();
    });
  });

  it('disarms rather than outliving a panel that is no longer the Image Generator', async () => {
    useImagegenStore.setState({ imageGenEnabled: true });
    useContentPanelStore.setState({
      isOpen: true,
      contentType: 'artifact',
      contentData: { artifactId: 'art_darkmode_toggle_001' },
    });

    await act(async () => {
      render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    });

    await waitFor(() => {
      expect(useImagegenStore.getState().imageGenEnabled).toBe(false);
    });
    expect(screen.queryByLabelText('Disable image generation')).toBeNull();
  });

  it('a refused open does not light a badge over a panel that never appeared', async () => {
    useCodeModeStore.setState({ active: true, state: 'Planning', loading: false });
    useContentPanelStore.setState({ isOpen: true, contentType: 'code-mode', contentData: null });

    await act(async () => {
      render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    });

    await act(async () => {
      useContentPanelStore.getState().open('imagegen-prompt', {});
    });

    expect(useContentPanelStore.getState().contentType).toBe('code-mode');
    await waitFor(() => {
      expect(useImagegenStore.getState().imageGenEnabled).toBe(false);
    });
    expect(screen.queryByLabelText('Disable image generation')).toBeNull();
  });
});
