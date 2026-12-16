// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1635 — THE SECOND TEXT BOX, ONE MENU ROW OVER FROM WHERE
 * [[P0-1080]] DELETED IT.
 *
 * THE OWNER'S COMPLAINT, AND WHERE IT ACTUALLY LIVES
 * --------------------------------------------------
 * "code mode makes a second input text box rather than using the main chat text
 * box, WHY?" At HEAD that is no longer true of Code Mode -- `code-mode-panel
 * .tsx` has zero `<textarea>`, zero `<input>` and zero contentEditable, and
 * arming it retargets the MAIN composer's placeholder. P0-1080 did that.
 *
 * It was still true of Image Gen, and this lane measured it in headed Chromium
 * at 1600x900 against the real app:
 *
 *   panel prompt field   x1217 y90   357x104   "A majestic mountain landscape
 *                                               at sunset, photorealistic, 8k..."
 *   main composer        x469  y539  542x48    placeholder unchanged:
 *                                               "How can I help you today?"
 *   send button                                 disabled: false
 *
 * THE TELL: arming Code Mode changes the composer's placeholder; arming Image
 * Gen did not. So the composer sat inviting a chat message beside a panel
 * inviting a prompt, and the only thing distinguishing them was which one the
 * user happened to guess. The audit typed the panel's OWN suggested example
 * into the composer and it went to the chat.
 *
 * WHAT IS ASSERTED HERE
 * ---------------------
 * Not that a control exists -- two of them did. WHERE ONE STRING WENT, in both
 * directions, plus the two cases that decide whether the fix is honest:
 * a generation already running (the composer must NOT claim the send), and the
 * panel's field being a VIEW of the same value rather than a second copy.
 *
 * FALSIFICATION. Mutating `composerSubmitsToImageGen` to `false` in
 * `rich-input-container.tsx` -- which is exactly HEAD's behaviour, since HEAD
 * had no such branch at all -- turns the first two cases red. Recorded in the
 * lane report with sha256 both sides.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    // P0-218. `...actual` means anything not named here is the LIVE export, and
    // apiFetchRaw is the other function in lib/api.ts that reaches fetch().
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
    getBackendUrlAsync: vi.fn(async () => 'http://127.0.0.1:0'),
  };
});
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null }),
}));

import { RichInputContainer } from '../components/rich-input-container';
import { ImagegenPromptPanel } from '../components/imagegen-prompt-panel';
import { useAttachmentStore } from '../stores/attachmentStore';
import { useImagegenStore } from '@/stores/imagegenStore';
import { useCodeModeStore } from '@/stores/codeModeStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { writeDraft, clearDraft } from '../composer-draft';
import type { SendMetadata } from '../types';

type SendFn = (text: string, fileIds?: string[], metadata?: SendMetadata) => void;

/**
 * The panel's own suggested example, verbatim. The point of the finding is that
 * THIS sentence reached the chat, so this is the sentence the test types.
 */
const THE_PROMPT = 'A majestic mountain landscape at sunset, photorealistic, 8k';

const FROM_CONVERSATION = 'conv-before';
const TO_CONVERSATION = 'conv-under-test';

/**
 * Mount the real composer with `text` already in the real editor.
 *
 * Same mechanism as `p0-1080-one-composer-submits-to-code-mode.test.tsx`, and
 * for the same reason: Tiptap's ProseMirror view ignores jsdom's synthetic key
 * events, so the composer's own draft-restore effect is what puts text in the
 * real editor. No editor double -- in a test about two boxes, a double of the
 * box is the last thing to introduce. The conversation switch is load-bearing:
 * `useEditor({ immediatelyRender: false })` leaves the handle null on the first
 * commit, so the second render is the first one that can restore anything.
 */
function mountWithText(text: string, onSend: Mock<SendFn>): void {
  writeDraft(TO_CONVERSATION, text);
  const props = { onSend, isStreaming: false };
  const { rerender } = render(<RichInputContainer {...props} conversationId={FROM_CONVERSATION} />);
  act(() => {
    rerender(<RichInputContainer {...props} conversationId={TO_CONVERSATION} />);
  });
}

/**
 * Arm Image Gen the way the product arms it: by making the Image Generator the
 * panel's occupant. `imageGenEnabled` is DERIVED from that (P0-1301) rather
 * than set, so setting it directly here would be testing a state the product
 * cannot reach.
 */
function armImageGen(): void {
  useContentPanelStore.setState({
    isOpen: true,
    contentType: 'imagegen-prompt',
    contentData: {},
  });
}

async function clickSend(): Promise<void> {
  await act(async () => {
    screen.getByTestId('send-button').click();
  });
}

function imagegen() {
  return useImagegenStore.getState();
}

describe('P0-1635 — the composer that wears the badge is the one that generates', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({});
    localStorage.clear();
    useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
    useCodeModeStore.setState({ active: false, state: 'Off', loading: false, plan: null, error: null });
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
    useImagegenStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    clearDraft(TO_CONVERSATION);
    clearDraft(FROM_CONVERSATION);
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
    useImagegenStore.getState().reset();
  });

  // -------------------------------------------------------------------------
  // The finding itself, in both directions.
  // -------------------------------------------------------------------------

  it("sends the image prompt to the Image Generator, not to the chat — the panel's own example", async () => {
    armImageGen();
    const onSend = vi.fn<SendFn>();
    mountWithText(THE_PROMPT, onSend);

    const seqBefore = imagegen().composerSubmitSeq;
    await clickSend();

    // The half that was broken: the chat did NOT get the image prompt.
    expect(onSend).not.toHaveBeenCalled();
    // The half that was missing: the Image Generator did.
    expect(imagegen().promptDraft).toBe(THE_PROMPT);
    expect(imagegen().composerSubmitSeq).toBe(seqBefore + 1);
  });

  it('still sends an ordinary message to the chat when Image Gen is off', async () => {
    const onSend = vi.fn<SendFn>();
    mountWithText('What is the capital of France?', onSend);

    await clickSend();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe('What is the capital of France?');
    expect(imagegen().promptDraft).toBe('');
    expect(imagegen().composerSubmitSeq).toBe(0);
  });

  // -------------------------------------------------------------------------
  // THE COLLISION BETWEEN THIS ROW AND [[P0-1300]], PINNED.
  //
  // This lane's first attempt put the Image Gen branch ABOVE the `/imagine`
  // guard, copying Code Mode's placement. That silently replaced P0-1300's
  // delivery contract: `/imagine a blue whale` stored the prompt as the literal
  // string "/imagine a blue whale", slash and all. P0-1300's own suite caught
  // it, which is the only reason it is not shipped.
  //
  // The two now mean different things ON PURPOSE, and this is the case that
  // says so out loud, so the next person to reorder the send path finds out
  // from a test rather than from a user with a slash in their prompt.
  // -------------------------------------------------------------------------

  it('/imagine loads the prompt WITHOUT generating, even with Image Gen armed', async () => {
    armImageGen();
    const onSend = vi.fn<SendFn>();
    mountWithText('/imagine a blue whale', onSend);

    const seqBefore = imagegen().composerSubmitSeq;
    await clickSend();

    expect(onSend).not.toHaveBeenCalled();
    // Delivered through the panel's own courier, with the command stripped.
    const data = useContentPanelStore.getState().contentData as { prefillPrompt?: string };
    expect(data.prefillPrompt).toBe('a blue whale');
    // And NOT generated: the slash is how a user stages a prompt to adjust
    // before spending the GPU on it.
    expect(imagegen().composerSubmitSeq).toBe(seqBefore);
    expect(imagegen().promptDraft).not.toContain('/imagine');
  });

  // -------------------------------------------------------------------------
  // The composer says where it sends. This is the line the audit named as the
  // difference between the two features.
  // -------------------------------------------------------------------------

  it('retargets its own placeholder when Image Gen is armed', () => {
    armImageGen();
    const onSend = vi.fn<SendFn>();
    mountWithText('', onSend);

    const editor = document.querySelector('[data-placeholder]');
    expect(editor?.getAttribute('data-placeholder')).toContain('Describe an image');
    expect(editor?.getAttribute('data-placeholder')).not.toContain('How can I help you today');
  });

  // -------------------------------------------------------------------------
  // "Armed" and "your next Enter goes there" are not the same fact while a
  // generation is running, and the composer must not say they are. Same rule
  // P0-1080 wrote for a mid-plan Code Mode.
  // -------------------------------------------------------------------------

  it('does not hijack the send while a generation is running — and says so', async () => {
    armImageGen();
    useImagegenStore.setState({
      activeGenerationId: 'gen-1',
      generations: new Map([[
        'gen-1',
        {
          id: 'gen-1',
          request: imagegen().getDefaultRequest(),
          status: 'generating' as const,
          progress: 0.5,
          currentStep: 15,
          totalSteps: 30,
          images: [],
          seed: null,
          duration: null,
          error: null,
          createdAt: Date.now(),
        },
      ]]),
    });
    const onSend = vi.fn<SendFn>();
    mountWithText('unrelated chat message', onSend);

    // The badge does not claim the send it cannot take.
    expect(document.querySelector('[data-imagegen-target]')?.getAttribute('data-imagegen-target'))
      .toBe('chat');

    const seqBefore = imagegen().composerSubmitSeq;
    await clickSend();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(imagegen().composerSubmitSeq).toBe(seqBefore);
  });

  it('refuses an attachment out loud rather than dropping it', async () => {
    armImageGen();
    useAttachmentStore.setState({
      attachments: [
        // Only the fields the composer's own `hasAttachments` / `allReady`
        // derivation reads. A fuller double would be asserting the shape of a
        // fixture rather than the behaviour of the product.
        { id: 'a1', name: 'cat.png', size: 10, mimeType: 'image/png', status: 'ready' },
      ] as never,
      isUploading: false,
      error: null,
    });
    const onSend = vi.fn<SendFn>();
    mountWithText(THE_PROMPT, onSend);

    const seqBefore = imagegen().composerSubmitSeq;
    await clickSend();

    expect(onSend).not.toHaveBeenCalled();
    expect(imagegen().composerSubmitSeq).toBe(seqBefore);
    expect(useAttachmentStore.getState().error).toContain('Image Gen takes a written prompt');
  });

  // -------------------------------------------------------------------------
  // ONE VALUE, TWO VIEWS. This is what makes the panel's field a view of the
  // prompt rather than a second box holding a different idea of it.
  // -------------------------------------------------------------------------

  it("the panel's prompt field shows what the composer sent", () => {
    useImagegenStore.setState({ promptDraft: THE_PROMPT });
    render(<ImagegenPromptPanel />);

    const field = document.querySelector<HTMLTextAreaElement>('#imagegen-prompt');
    expect(field).not.toBeNull();
    expect(field!.value).toBe(THE_PROMPT);
  });

  it("the panel's prompt field no longer advertises itself as the place to type", () => {
    render(<ImagegenPromptPanel />);

    const field = document.querySelector<HTMLTextAreaElement>('#imagegen-prompt');
    // The exact sentence the audit typed into the wrong box, as a PLACEHOLDER
    // on the box that is not the front door, is what invited the mistake.
    expect(field!.placeholder).not.toContain('A majestic mountain landscape');
    expect(field!.placeholder).toContain('message box below');
  });
});
