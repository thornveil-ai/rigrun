// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-155 -- share carried export's demo hole, from the same two
// causes, in a different file.
// ---------------------------------------------------------------------------
//
// P0-149 fixed this for export. The finding transferred verbatim and nobody
// had looked, because the two features share a validator and share nothing
// else:
//
//   1. The published GitHub Pages demo mints conversation ids as `demo-conv-1`
//      (lib/demo-data.ts) and `demo-${Date.now()}-${n}`
//      (lib/demo-conversation-manager.ts).
//   2. validateConversationId() accepts a UUID or `conv_` + 16 hex, and
//      sanitizeConversationIdForAPI() throws ABOVE the fetch in all three
//      share functions.
//
// So in the published demo, OPENING the share dialog -- not clicking anything
// -- put `Invalid conversation ID format: "demo-conv-1". Expected UUID or
// conv_ prefix.` in its error slot, because the open effect calls
// getShareStatus(). Generate Share Link then produced the same sentence again.
// A stranger evaluating the product met a regex.
//
// WHAT IS ASSERTED, AND WHAT IS DELIBERATELY ASSERTED NOT TO HAVE CHANGED
//
// The refusal is easy; the two REFUSALS TO FIX are the load-bearing half, and
// each has a test here that fails if a later edit takes the tempting shortcut:
//
//   - The id guard is NOT widened. `demo-conv-1` is still rejected by
//     validateConversationId(). That guard is the SIDE-H04 path-traversal
//     defence and these ids go into API URLs.
//   - No share route is STUBBED. The demo interceptor answers 501 with a
//     reason; it never returns a link. A link minted in a page that is
//     discarded on refresh addresses no server, counts no views and cannot be
//     revoked -- forging one so the button lights up is the forbidden
//     fallback.
//
// And the refusal is proven at BOTH layers, because a caller that skips the
// UI must still mint nothing:
//
//   - the dialog: the note is on screen before anything is pressed, the
//     primary action is disabled, and so is the rest of the form;
//   - the functions: createShareLink, revokeShareLink and getShareStatus all
//     reject, with NOTHING on the wire.
//
// WHY THE WIRE IS WATCHED RATHER THAN MOCKED
//
// `vi.mock('@/lib/api')` would prove the functions were not called and nothing
// about whether a request left. The thing being fixed is a request that could
// not be built; the thing being guaranteed is that no request is built now. So
// global `fetch` is stubbed to RECORD and REFUSE -- never to fabricate a
// success, which would pass with the network unreachable. Same instrument as
// p0-149-export-in-browser-mode.test.tsx, for the same reason.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

// The one module substituted, and only to pick the BUILD. DEMO_MODE is a
// compile-time constant inlined from NEXT_PUBLIC_DEMO_MODE; vitest has no
// inlining step, so a getter is how a test chooses which build it is in.
// Precedent: p0-149-export-in-browser-mode.test.tsx.
const demoMode = vi.hoisted(() => ({ value: false }));
vi.mock('@/lib/demo-mode', () => ({
  get DEMO_MODE() {
    return demoMode.value;
  },
}));

import { ShareDialog } from '../share-dialog';
import {
  createShareLink,
  revokeShareLink,
  getShareStatus,
  shareUnavailableReason,
  ShareUnavailableError,
} from '../share-utils';
import { validateConversationId } from '@/lib/classification-guard';
import { useConversationStore } from '@/stores/conversationStore';
import type { Conversation } from '@rigrun/chat-engine';

/** The id the published demo actually uses. Not a stand-in. */
const DEMO_CONV_ID = 'demo-conv-1';
/** A share-link id of the shape revokeShareLink demands, so only DEMO_MODE decides. */
const SHARE_ID = '0123456789abcdef0123456789abcdef';

/** Every URL the product handed to `fetch`, in order. */
let wire: { method: string; url: string }[] = [];

function seedStore(id: string) {
  useConversationStore.setState({
    activeConversationId: id,
    activeConversation: {
      id,
      user_id: 'demo',
      title: 'Debugging a Rust borrow checker error',
      model: 'gemma4:e4b',
      classification: 'unclassified',
      created_at: '2026-03-01T10:00:00Z',
      updated_at: '2026-03-01T10:05:00Z',
      root_id: 'demo-msg-1',
      active_path: ['demo-msg-1'],
      total_tokens: 0,
      total_cost: 0,
    } as unknown as Conversation,
    messages: [],
  });
}

beforeEach(() => {
  wire = [];
  demoMode.value = false;

  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    wire.push({
      method: init?.method ?? 'GET',
      url: typeof input === 'string' ? input : String(input),
    });
    // Recorded, then refused. Never a fabricated success.
    return Promise.reject(new TypeError('fetch stub: recorded and refused'));
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useConversationStore.setState({
    activeConversationId: null,
    activeConversation: null,
    messages: [],
  });
});

// ---------------------------------------------------------------------------
// The refusals to fix. These fail if a later edit takes either shortcut.
// ---------------------------------------------------------------------------

describe('P0-155: the two shortcuts that were refused', () => {
  it('leaves the id guard exactly as narrow as it was', () => {
    // SIDE-H04. Widening this to let `demo-conv-1` through would light the
    // button up and put a demo-shaped string into an API path, which is the
    // trade this fix exists not to make.
    expect(validateConversationId(DEMO_CONV_ID)).toBe(false);
    expect(validateConversationId('demo-1772000000000-3')).toBe(false);
    // ...and still accepts what the backend actually mints.
    expect(validateConversationId('conv_0123456789abcdef')).toBe(true);
  });

  it('has no share fixture anywhere in the demo interceptor', async () => {
    // Read as source, because the claim is about what the module CONTAINS: a
    // handler minting `{ id, url, expires_at }` would satisfy any behavioural
    // test written against it, which is how a forged capability survives.
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../lib/demo-fetch-interceptor.ts'),
      'utf8',
    );
    expect(src).toContain("'/api/v1/conversations/:id/share'");
    // Refusal, not fixture: the share handlers are the refusal function, and
    // no share-link shape is constructed anywhere in the file.
    expect(src).toContain('demoCannotShare');
    expect(src).not.toMatch(/has_password/);
    expect(src).not.toMatch(/view_count/);
    expect(src).not.toMatch(/share_links/);
  });
});

// ---------------------------------------------------------------------------
// The real build is untouched.
// ---------------------------------------------------------------------------

describe('P0-155: the installed app still shares', () => {
  it('reports no reason, so nothing is disabled', () => {
    expect(shareUnavailableReason()).toBeNull();
  });

  it('still reaches the wire, same-origin and never to :8787', async () => {
    seedStore('conv_0123456789abcdef');
    await expect(
      createShareLink('conv_0123456789abcdef', { expiry: '7d' }),
    ).rejects.toBeTruthy();

    expect(wire).toHaveLength(1);
    expect(wire[0].method).toBe('POST');
    // P0-61: relative, so the dev server's rewrites decide the destination.
    expect(wire[0].url).not.toContain('8787');
    expect(wire[0].url).toContain('/conversations/conv_0123456789abcdef/share');
  });

  it('renders no refusal note and leaves the button live', () => {
    seedStore('conv_0123456789abcdef');
    render(
      <ShareDialog
        isOpen
        conversationId="conv_0123456789abcdef"
        conversationTitle="Debugging a Rust borrow checker error"
        onClose={() => {}}
      />,
    );
    expect(screen.queryByTestId('share-unavailable')).toBeNull();
    expect(screen.getByTestId('share-generate-button')).not.toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// The demo refuses, at both layers, with a stated reason.
// ---------------------------------------------------------------------------

describe('P0-155: the demo build refuses sharing instead of offering it', () => {
  beforeEach(() => {
    demoMode.value = true;
    seedStore(DEMO_CONV_ID);
  });

  it('says so before anything is clicked, and never shows the regex sentence', async () => {
    render(
      <ShareDialog
        isOpen
        conversationId={DEMO_CONV_ID}
        conversationTitle="Debugging a Rust borrow checker error"
        onClose={() => {}}
      />,
    );

    const note = screen.getByTestId('share-unavailable');
    const said = note.textContent ?? '';
    expect(said).toMatch(/demo/i);
    // It has to name the REASON, not just decline. "Not available" is the dead
    // button with a label on it; the reason is that a share link needs a server
    // to serve, count and revoke it, and this build has none.
    expect(said).toMatch(/server/i);
    expect(said).toMatch(/revoke/i);

    // And it must not be the developer sentence the id guard used to produce --
    // anywhere in the dialog, including the error slot the open effect filled.
    const dialog = screen.getByTestId('share-dialog');
    expect(dialog.textContent ?? '').not.toMatch(
      /conversation ID format|UUID|conv_ prefix/i,
    );

    // The open effect asked nothing. There was nothing to ask.
    await waitFor(() => expect(wire).toHaveLength(0));
  });

  it('does not send anyone to a terminal or a website', () => {
    // The owner's standing rule: RigRun does its own setup and does not hand
    // out homework. The sentence describes what the real app does; it does not
    // dispatch the reader to go and do something elsewhere.
    const said = shareUnavailableReason() ?? '';
    expect(said).not.toMatch(/https?:\/\//);
    expect(said).not.toMatch(/\bdownload\b|\bnpm\b|\bterminal\b|\bcommand line\b|\.dev\b|\.com\b/i);
    // ...and it does say what RigRun itself does with this button.
    expect(said).toMatch(/RigRun/);
  });

  it('disables the primary action AND the rest of the form', () => {
    render(
      <ShareDialog
        isOpen
        conversationId={DEMO_CONV_ID}
        conversationTitle="Debugging a Rust borrow checker error"
        onClose={() => {}}
      />,
    );

    // P3-149's rule: a dead control must not look live, and the whole form is
    // dead here -- not just the button at the end of it.
    expect(screen.getByTestId('share-generate-button')).toBeDisabled();
    expect(screen.getByTestId('share-expiry-select')).toBeDisabled();
    expect(screen.getByTestId('share-password-toggle')).toBeDisabled();
  });

  it('mints nothing when the button is driven anyway', async () => {
    render(
      <ShareDialog
        isOpen
        conversationId={DEMO_CONV_ID}
        conversationTitle="Debugging a Rust borrow checker error"
        onClose={() => {}}
      />,
    );

    // `disabled` stops a real user. It does not stop a script, and it is not
    // the layer this is defended at.
    fireEvent.click(screen.getByTestId('share-generate-button'));

    await waitFor(() => expect(wire).toHaveLength(0));
    // No link row appeared -- nothing was fabricated locally either.
    expect(screen.queryByText(/Active Links/i)).toBeNull();
  });

  it('refuses at the functions too, so a caller that skips the UI writes nothing', async () => {
    await expect(createShareLink(DEMO_CONV_ID, { expiry: '7d' })).rejects.toBeInstanceOf(
      ShareUnavailableError,
    );
    await expect(revokeShareLink(DEMO_CONV_ID, SHARE_ID)).rejects.toBeInstanceOf(
      ShareUnavailableError,
    );
    // getShareStatus throws rather than answering `{ is_shared: false }`. That
    // shape is a claim about a server nobody asked, and its `local_only: false`
    // reads as "a link WOULD leave this computer".
    await expect(getShareStatus(DEMO_CONV_ID)).rejects.toBeInstanceOf(ShareUnavailableError);

    // NO FALLBACK, and the id guard is NOT what stopped them: all three refuse
    // before sanitizeConversationIdForAPI runs, so the message is the reason
    // and not a regex.
    for (const fn of [
      () => createShareLink(DEMO_CONV_ID, { expiry: '7d' }),
      () => revokeShareLink(DEMO_CONV_ID, SHARE_ID),
      () => getShareStatus(DEMO_CONV_ID),
    ]) {
      await fn().then(
        () => expect.unreachable('a share function resolved in the demo build'),
        (err: Error) => {
          expect(err.message).not.toMatch(/conversation ID format/i);
          expect(err.message).toMatch(/demo/i);
        },
      );
    }

    expect(wire).toHaveLength(0);
  });

  it('refuses a conversation minted at run time, not just the seeded ones', async () => {
    // demoManager.createConversation() mints `demo-${Date.now()}-${n}`, so a
    // fix keyed on the literal `demo-conv-N` ids would leave every conversation
    // a visitor starts themselves still throwing the regex sentence.
    const minted = `demo-${Date.now()}-4`;
    await expect(createShareLink(minted, { expiry: 'never' })).rejects.toBeInstanceOf(
      ShareUnavailableError,
    );
    expect(wire).toHaveLength(0);
  });
});
