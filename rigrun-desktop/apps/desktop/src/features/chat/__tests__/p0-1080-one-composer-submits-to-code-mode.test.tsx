// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1080 — ONE COMPOSER. The flagship instance of wave 56's
 * finding: one capability built twice.
 *
 * WHAT WAS WRONG, MEASURED
 * ------------------------
 * 2026-09-15 judgement audit (in git history), P0-802. Two live text
 * inputs of the same width, 450 px apart:
 *
 *   main composer      "Reply…"                                366 px
 *   Code Mode textarea "e.g. Add a dark mode toggle to the …"  367 px
 *
 * and "the wrong one is the one that works". The chat box held focus, had the
 * send arrow the user had already used successfully, and wore the lit
 * `</> Code` badge; the box that WAS Code Mode's front door was "announced only
 * by a 12 px grey label". The auditor typed the Code Mode panel's own suggested
 * example into the badged box and pressed Enter. It went to the chat. The panel
 * three inches away kept asking for the task it had just been given.
 *
 * WHY EVERY GATE CALLED IT GREEN
 * ------------------------------
 * "The composer accepted text, the message sent, the model responded, the panel
 * rendered, its textarea is focusable." Eighteen gates check that a control
 * EXISTS. Two of them existed. Duplication is invisible to an existence check
 * by construction — `scripts/second-front-door-gate.mjs` says so in its own
 * header and names THIS case as the one it cannot see.
 *
 * WHAT THIS DRIVES
 * ----------------
 * The REAL `RichInputContainer` — the real editor, the real send handler — with
 * the mode armed the way the ＋ menu arms it, exactly as
 * `agentic-gate-composer.test.tsx` drives the real Build row. Two seams:
 * SendMessageContext and `@/lib/api`. The assertion is not that a control
 * exists; it is WHERE ONE STRING WENT.
 *
 * The task text is the audit's own, verbatim, because the point of the finding
 * is that this exact sentence reached the wrong destination.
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
    // P0-218: `...actual` means an export nobody names here is the LIVE one,
    // and apiFetchRaw is the other function in lib/api.ts that calls fetch().
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null }),
}));

import { RichInputContainer } from '../components/rich-input-container';
import { CodeModePanel } from '../components/code-mode-panel';
import { useAttachmentStore } from '../stores/attachmentStore';
import { useCodeModeStore } from '@/stores/codeModeStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { writeDraft, clearDraft } from '../composer-draft';
import type { SendMetadata } from '../types';

/** The composer's send signature, so the doubles below are typed like the real thing. */
type SendFn = (text: string, fileIds?: string[], metadata?: SendMetadata) => void;

/** The sentence the audit typed into the wrong box. */
const THE_TASK = 'Add a dark mode toggle to the settings page';

const FROM_CONVERSATION = 'conv-before';
const TO_CONVERSATION = 'conv-under-test';

/**
 * Mount the real composer with `text` already in the real editor.
 *
 * Tiptap's ProseMirror view ignores jsdom's synthetic key events, so typed text
 * never sets `hasContent` and the send path is unreachable — which is why
 * `agentic-gate-composer.test.tsx` seeds an attachment instead. An attachment
 * is no good here (P0-1080 refuses one), so this uses the composer's OWN
 * draft-restore effect: switching conversations calls `editor.setContent(saved)`
 * and `setHasContent(true)`. No editor double, which matters in a test about two
 * boxes: a double of the box is the last thing it should introduce.
 *
 * The switch is necessary, not decoration. `TiptapEditor` is created with
 * `immediatelyRender: false`, so on the first commit `editorRef.current` is
 * null and the mount-time restore silently no-ops — the component says so in
 * its own comment. The second render is the first one with a live handle.
 */
function mountWithText(text: string, onSend: Mock<SendFn>): void {
  writeDraft(TO_CONVERSATION, text);
  const props = { onSend, isStreaming: false };
  const { rerender } = render(<RichInputContainer {...props} conversationId={FROM_CONVERSATION} />);
  act(() => {
    rerender(<RichInputContainer {...props} conversationId={TO_CONVERSATION} />);
  });
}

/** Arm Code Mode the way `handleToggleCodeMode` does, without the round trip. */
function armCodeMode(state: 'Idle' | 'Planning' | 'Review' = 'Idle'): void {
  useCodeModeStore.setState({ active: true, state, loading: false, summary: '', error: null });
  useContentPanelStore.setState({ isOpen: true, contentType: 'code-mode', contentData: null });
}

async function clickSend(): Promise<void> {
  await act(async () => {
    screen.getByTestId('send-button').click();
  });
}

/** Every `/code/mode` POST this test's seam saw, with its parsed body. */
function codeModePosts(): Array<Record<string, unknown>> {
  return apiFetchMock.mock.calls
    .filter(([path, opts]) => path === '/code/mode' && (opts as { method?: string })?.method === 'POST')
    .map(([, opts]) => JSON.parse((opts as { body: string }).body) as Record<string, unknown>);
}

describe('P0-1080 — the composer that wears the badge is the one that submits', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({ state: 'Planning', active: true, summary: 'Generating…' });
    localStorage.clear();
    useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
    useCodeModeStore.setState({ active: false, state: 'Off', loading: false, plan: null, error: null });
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
  });

  afterEach(() => {
    cleanup();
    clearDraft(TO_CONVERSATION);
    clearDraft(FROM_CONVERSATION);
    useCodeModeStore.setState({ active: false, state: 'Off', loading: false, plan: null, error: null });
    useContentPanelStore.setState({ isOpen: false, contentType: null, contentData: null });
  });

  // -------------------------------------------------------------------------
  // The finding itself.
  // -------------------------------------------------------------------------

  it('sends the coding task to Code Mode, not to the chat — the audit\'s exact string', async () => {
    armCodeMode('Idle');
    const onSend = vi.fn<SendFn>();
    mountWithText(THE_TASK, onSend);

    await clickSend();

    // The half that was broken: the chat did NOT get the coding task.
    expect(onSend).not.toHaveBeenCalled();
    // The half that was missing: Code Mode did.
    expect(codeModePosts()).toEqual([{ command: 'task', task: THE_TASK }]);
  });

  it('still sends an ordinary message to the chat when code mode is off', async () => {
    const onSend = vi.fn<SendFn>();
    mountWithText('What is the capital of France?', onSend);

    await clickSend();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe('What is the capital of France?');
    expect(codeModePosts()).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // The deletion. A send path that honours the badge while a second box still
  // exists is three front doors, not one.
  // -------------------------------------------------------------------------

  it('the Code Mode panel renders no text input of its own', () => {
    useCodeModeStore.setState({ active: true, state: 'Idle', loading: false, summary: 'Code mode active.' });
    apiFetchMock.mockResolvedValue({ state: 'Idle', active: true, summary: 'Code mode active.' });
    render(<CodeModePanel />);

    expect(document.querySelectorAll('textarea').length).toBe(0);
    expect(document.querySelectorAll('input').length).toBe(0);
    // And it points at the box that does take the task, rather than asking for
    // it "above" — the sentence P3-1017 found 550 px below a textarea.
    //
    // P3-1836 re-aimed this. The requirement here was always that the sentence
    // NAMES the box ("get started" named none, which was the whole finding);
    // it was never that the word "below" appears, and "below" was measurably
    // wrong too -- the composer is 491 px down and 190 px LEFT, in a different
    // column. The assertion now holds the naming and not the bearing, and
    // p3-1836-the-panel-points-at-a-real-place.test.tsx refuses the bearing.
    expect(document.body.textContent).toContain('chat composer');
    expect(document.body.textContent).not.toContain('Enter a task above');
  });

  // -------------------------------------------------------------------------
  // What the badge may claim. "Armed" and "your next Enter goes there" are not
  // the same fact while a run is in flight, and the composer must not say they
  // are.
  // -------------------------------------------------------------------------

  it('does not hijack the send while Code Mode is mid-plan — and says so', async () => {
    armCodeMode('Planning');
    const onSend = vi.fn<SendFn>();
    mountWithText('unrelated chat message', onSend);

    expect(screen.getByLabelText('Disable code mode').getAttribute('data-code-mode-target')).toBe('chat');

    await clickSend();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(codeModePosts()).toEqual([]);
  });

  it('marks the badge as the send target when Code Mode can take a task', () => {
    armCodeMode('Idle');
    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} conversationId={TO_CONVERSATION} />);
    expect(screen.getByLabelText('Disable code mode').getAttribute('data-code-mode-target')).toBe('code-mode');
  });

  // -------------------------------------------------------------------------
  // Refuse loudly rather than routing somewhere the badge did not promise.
  // -------------------------------------------------------------------------

  it('refuses a task with an attachment instead of quietly sending it to the chat', async () => {
    armCodeMode('Idle');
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
    const onSend = vi.fn<SendFn>();
    mountWithText(THE_TASK, onSend);

    await clickSend();

    expect(onSend).not.toHaveBeenCalled();
    expect(codeModePosts()).toEqual([]);
    const error = useAttachmentStore.getState().error ?? '';
    expect(error).toContain('Code Mode');
    // Names the way out, which is this product's house style for a refusal.
    expect(error).toContain('remove the attachment');
  });
});
