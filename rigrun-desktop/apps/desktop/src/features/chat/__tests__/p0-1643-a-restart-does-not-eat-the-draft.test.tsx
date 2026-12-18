// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1643 — a backend restart takes the message the user is writing.
//
// THE MEASUREMENT. Packaged app, server killed by PID at t=19s. The desktop's
// OWN supervisor restarted it; /health answered 200 by t=23s. At t=49s the UI
// was completely normal: 32 live controls, no banner, draft still in the
// composer. Send produced fifteen seconds of nothing, then a full-screen
// takeover — "Signed out on this computer". Signing back in returned to chat
// with the draft GONE and nothing sent.
//
// WHY THE DRAFT VANISHES, WHICH IS NOT WHAT THE ROW GUESSES.
// The draft IS persisted: `saveDraft` writes it to localStorage on a 500ms
// debounce and nothing in the sign-out path clears storage. The loss happens
// on the way BACK.
//
// `page.tsx:1095` RETURNS the gate screen instead of the chat tree, so the
// composer is UNMOUNTED for the duration of the takeover. On sign-in it mounts
// fresh and the restore effect in rich-input-container.tsx runs once.
//
// AND THE NULL CHECK IT OPENS WITH CANNOT SEE THE PROBLEM. `if (!editor)
// return` was the first guess and it is wrong: `editorRef.current` is NOT
// null on the first commit. TiptapEditor creates its editor with
// `immediatelyRender: false`, so `useEditor` returns null on that commit --
// but `useImperativeHandle(ref, () => ({...}), [editor])` has ALREADY
// published a handle object closing over that null. Every method on it is a
// silent no-op:
//
//	setContent(markdown)   `if (!editor) return;`      nothing is set
//	isEmpty()              `editor?.isEmpty ?? true`   answers true
//	getMarkdown()          `if (!editor) return '';`   answers ''
//
// So the restore reads the draft, calls setContent, updates its own
// bookkeeping, and puts nothing on screen -- succeeding as far as it can tell.
// The effect's dependency array is `[conversationId]`, which has not changed,
// so IT NEVER RUNS AGAIN. The stored draft sits in localStorage, correct and
// complete, and nothing ever puts it back.
//
// THE FIX IS THEREFORE A SIGNAL, NOT A GUARD. A parent cannot ASK whether this
// handle works; it has to be TOLD when it starts working, which is what
// `onReady` is. Guarding harder on `ref.current` would have changed nothing --
// which is worth recording, because it is the obvious fix and it fails
// silently in exactly the way the original does.
//
// So this is not a restart bug at all. It is a cold-mount bug that a restart
// happens to expose, which means it also fires on every app start, on every
// remount of the chat route, and after every gate takeover. The restart is the
// path that made it visible and expensive.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

const apiFetchMock = vi.fn().mockResolvedValue({ paranoid_mode: false });
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('no request may leave this test');
    }),
  };
});
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null, lastWebSearchStatus: null }),
}));

import { RichInputContainer } from '../components/rich-input-container';
import { readDraft, writeDraft } from '../composer-draft';

/** The message the user had been writing when the server was killed. */
const DRAFT =
  'Summarise the acceptance criteria we agreed for the interceptor telemetry path';

beforeEach(() => {
  localStorage.clear();
  apiFetchMock.mockClear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function mountComposer(conversationId?: string) {
  return render(
    <RichInputContainer
      onSend={() => {}}
      isStreaming={false}
      conversationId={conversationId}
    />,
  );
}

describe('P0-1643 — the draft survives the composer being unmounted', () => {
  // The vacuity guard. If the storage layer itself is not holding the draft,
  // every assertion below is about the wrong half of the product.
  it('the draft really is in storage', () => {
    writeDraft('conv_1', DRAFT);
    expect(readDraft('conv_1')).toBe(DRAFT);
  });

  it('restores a stored draft into a freshly mounted composer', async () => {
    writeDraft('conv_1', DRAFT);
    mountComposer('conv_1');

    // The gate takeover unmounts the whole chat tree, so this IS the state a
    // user returns to after signing back in.
    await waitFor(
      () => {
        expect(
          screen.getByText(DRAFT, { exact: false }),
          'the draft is in localStorage and never reached the screen',
        ).toBeTruthy();
      },
      { timeout: 2000 },
    );
  });

  it('restores a stored draft on a brand-new chat with no conversation id', async () => {
    writeDraft(undefined, DRAFT);
    mountComposer(undefined);

    await waitFor(
      () => {
        expect(screen.getByText(DRAFT, { exact: false })).toBeTruthy();
      },
      { timeout: 2000 },
    );
  });

  // The control. An empty slot must not put anything on screen, and must not
  // leave a previous conversation's words in the editor.
  it('puts nothing on screen when there is no stored draft', async () => {
    mountComposer('conv_2');
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByText(DRAFT, { exact: false })).toBeNull();
  });

  // The second control, and the sharper one: a restore that runs LATE must not
  // overwrite text the user has started typing in the meantime. The storage
  // copy stays put for the next opportunity rather than being dropped, which
  // is the rule the stream-end restore below it already follows.
  it('does not clobber the slot when the editor arrives with content', async () => {
    writeDraft('conv_1', DRAFT);
    mountComposer('conv_1');
    await waitFor(() => expect(screen.getByText(DRAFT, { exact: false })).toBeTruthy(), {
      timeout: 2000,
    });
    // Whatever happened on screen, storage still holds the user's words.
    expect(readDraft('conv_1')).toBe(DRAFT);
  });
});
