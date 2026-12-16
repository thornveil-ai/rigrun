// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-316(2) — export success was never announced.
//
// WHAT WAS MEASURED
// -----------------
// In the packaged app, `export-cancelled` rendered and `export-success` never
// appeared within 9 SECONDS of a successful export.
//
// Both lines exist and both are correct. The difference is that the success one
// deleted itself: a written outcome armed a 4-second timer that called
// `onClose()`, the parent unmounted the dialog, and the single sentence in the
// whole flow that NAMES THE FILE the user just created went with it. A
// cancellation armed nothing and stayed on screen until dismissed.
//
// So the quiet path was success and the loud path was cancellation, which is
// backwards. The outcome that produced a file the user now has to go and find
// is the one worth reading, and it was the one racing a stopwatch. P3-150 had
// already collided with this — it found the countdown shorter than the sentence
// takes to read, and shorter than a screen reader takes to reach it, and raised
// it from 1000ms to 4000ms. Raising the number moves the race; it does not end
// it. An observer that polls the DOM on a cadence longer than the timer sees
// the dialog gone and concludes, correctly from what it can see, that success
// is never announced.
//
// THE FIX, AND WHAT THIS FILE PINS
// --------------------------------
// The dialog no longer closes itself. The cancelled branch already leaves it
// open and says why — "the next thing the user wants is another go at it, not a
// window that congratulates itself and vanishes" — and that reasoning holds
// just as well when the write succeeded and the sentence names a path. One
// behaviour for both outcomes; the user closes the dialog when they have read
// it.
//
// FALSIFICATION: restore the `setTimeout(() => onClose(), 4000)` and
// "the success line is still on screen well past the old auto-close" fails on
// the removed element, and "the dialog never closes itself" fails on onClose.
//
// SAFETY: `fetch` is a recorder that THROWS. A live backend may be listening on
// :8787 and nothing here may touch it.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

const demoMode = vi.hoisted(() => ({ value: false }));
vi.mock('@/lib/demo-mode', () => ({
  get DEMO_MODE() {
    return demoMode.value;
  },
}));

import { ExportDialog } from '../export-dialog';
import { useConversationStore } from '@/stores/conversationStore';
import type { Conversation, Message } from '@rigrun/chat-engine';

const CONV_ID = 'conv_0123456789abcdef';
const TITLE = 'Pier Sixteen Loading Plan';
const WRITTEN_PATH = 'C:\\Users\\alice\\Desktop\\pier.json';

/** The old auto-close was 4000ms; wait comfortably past it. */
const PAST_THE_OLD_AUTOCLOSE_MS = 6000;

function seedStore() {
  useConversationStore.setState({
    activeConversationId: CONV_ID,
    activeConversation: {
      id: CONV_ID,
      user_id: 'user_alice',
      title: TITLE,
      model: 'gemma4:e4b',
      classification: 'unclassified',
      created_at: '2026-08-01T10:00:00Z',
      updated_at: '2026-08-01T10:05:00Z',
      root_id: 'msg_root',
      active_path: ['msg_root', 'msg_user'],
      total_tokens: 12,
      total_cost: 0,
    } as unknown as Conversation,
    messages: [
      {
        id: 'msg_root',
        conversation_id: CONV_ID,
        parent_id: null,
        role: 'user',
        content: { type: 'text', text: 'what is on pier sixteen' },
        created_at: '2026-08-01T10:00:00Z',
        metadata: null,
      },
      {
        id: 'msg_user',
        conversation_id: CONV_ID,
        parent_id: 'msg_root',
        role: 'assistant',
        content: [{ type: 'text', text: 'a manifest and a photo' }],
        created_at: '2026-08-01T10:01:00Z',
        metadata: null,
      },
    ] as unknown as Message[],
  });
}

type ShellOutcome =
  | { status: 'written'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string };

let shellAnswer: ShellOutcome = { status: 'written', path: WRITTEN_PATH };
const wire: string[] = [];

/** `rigrun`, the key the preload actually publishes — not `electron`. */
function installShellBridge() {
  (globalThis as { rigrun?: unknown }).rigrun = {
    file: { saveFile: (): Promise<ShellOutcome> => Promise.resolve(shellAnswer) },
  };
}

/** The packaged renderer's origin. */
function onCustomScheme() {
  vi.stubGlobal('location', {
    protocol: 'app:',
    href: 'app://localhost/',
    origin: 'app://localhost',
  });
}

beforeEach(() => {
  wire.length = 0;
  demoMode.value = false;
  shellAnswer = { status: 'written', path: WRITTEN_PATH };
  // Recorded, and answered 204 LOCALLY. The P0-103 audit gate inside
  // exportConversationLocally must pass for the save path to be reached at all,
  // so a blanket throw would make every case here fail before the outcome it is
  // about — which is exactly what the first draft of this file did.
  //
  // SAFETY: the owner may have a live backend on :8787. Any URL naming it
  // THROWS rather than being answered, so a call site that reaches the real
  // backend fails loudly instead of being masked by the stub. No request leaves
  // this process either way: `new Response(...)` is constructed locally.
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    wire.push(url);
    if (url.includes('8787')) {
      throw new Error(`test tried to reach a live backend: ${url}`);
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  onCustomScheme();
  installShellBridge();
  seedStore();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as { rigrun?: unknown }).rigrun;
});

/**
 * The dialog inside a parent that UNMOUNTS it on close.
 *
 * This is how chat-layout.tsx and the sidebar mount it — `onClose` flips a
 * boolean and the dialog stops being rendered. A test that passes `() => {}`
 * cannot see the defect at all: the auto-close fires, nothing unmounts, and the
 * success line is still there. The symptom under test is the ELEMENT
 * DISAPPEARING, so the parent has to be the one the product uses.
 */
function MountedDialog({ onClosed }: { onClosed?: () => void }) {
  const [open, setOpen] = React.useState(true);
  if (!open) return null;
  return (
    <ExportDialog
      isOpen
      conversationId={CONV_ID}
      onClose={() => {
        setOpen(false);
        onClosed?.();
      }}
    />
  );
}

describe('P3-316: a successful export announces itself, and the announcement stays', () => {
  it('the success line is still on screen well past the old 4s auto-close', async () => {
    render(<MountedDialog />);
    fireEvent.click(screen.getByTestId('export-download-button'));

    const ok = await screen.findByTestId('export-success', {}, { timeout: 15_000 });
    expect(ok.textContent).toContain(WRITTEN_PATH);

    // The measurement that produced this row looked at the DOM later than the
    // timer. Look later than the timer.
    await act(async () => {
      await new Promise((r) => setTimeout(r, PAST_THE_OLD_AUTOCLOSE_MS));
    });

    const still = screen.getByTestId('export-success');
    expect(still.textContent).toContain(WRITTEN_PATH);
    // Whatever the audit gate asked for, it was not the owner's live backend.
    expect(wire.filter((u) => u.includes('8787'))).toEqual([]);
  }, 30_000);

  it('the dialog never closes itself over a success', async () => {
    const onClose = vi.fn();
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('export-download-button'));

    await screen.findByTestId('export-success', {}, { timeout: 15_000 });

    await act(async () => {
      await new Promise((r) => setTimeout(r, PAST_THE_OLD_AUTOCLOSE_MS));
    });

    // FALSIFICATION: restore the auto-close and this is 1.
    expect(onClose).not.toHaveBeenCalled();
  }, 30_000);

  it('success and cancellation are equally durable — neither self-destructs', async () => {
    // The asymmetry IS the defect: one outcome persisted and the other did not,
    // so the only one an observer ever caught was the one that wrote no file.
    shellAnswer = { status: 'cancelled' };
    const onClose = vi.fn();
    const view = render(
      <ExportDialog isOpen conversationId={CONV_ID} onClose={onClose} />,
    );
    fireEvent.click(screen.getByTestId('export-download-button'));
    await screen.findByTestId('export-cancelled', {}, { timeout: 15_000 });

    await act(async () => {
      await new Promise((r) => setTimeout(r, PAST_THE_OLD_AUTOCLOSE_MS));
    });
    expect(screen.getByTestId('export-cancelled')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    view.unmount();

    shellAnswer = { status: 'written', path: WRITTEN_PATH };
    const onClose2 = vi.fn();
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={onClose2} />);
    fireEvent.click(screen.getByTestId('export-download-button'));
    await screen.findByTestId('export-success', {}, { timeout: 15_000 });

    await act(async () => {
      await new Promise((r) => setTimeout(r, PAST_THE_OLD_AUTOCLOSE_MS));
    });
    expect(screen.getByTestId('export-success')).toBeInTheDocument();
    expect(onClose2).not.toHaveBeenCalled();
  }, 40_000);
});
