// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-286 — a rejected attachment vanished without a word
//
// `attachmentStore.error` is set by the only path that can reject a file, and
// the `role="alert"` banner that renders it was mounted behind TWO guards on
// the same data, either of which alone was enough to hide it:
//
//   1. `attachment-preview-strip.tsx:44` — `if (attachments.length === 0)
//      return null;` sat ABOVE the `{error && ...}` block.
//   2. `rich-input-container.tsx:871` — `{hasAttachments &&
//      <AttachmentPreviewStrip />}`, so the component was not even mounted.
//
// GUARD 2 IS THE ONE THE ROW MISSED, and it is why "move the early return"
// would have been filed as done and not worked — the trigger lived OUTSIDE the
// element the predicate matched, which is [[P3-435]]'s exact shape. A test
// that only mounted the strip directly would have gone green on a fix that
// changed nothing a user could see.
//
// So this file mounts the REAL composer and drives the REAL store action. It
// never sets `error` by hand: `addFiles` is the product's own path, and if it
// stops setting the field these tests should go red too.
//
// TWO SCENARIOS, FALSIFIED SEPARATELY (the [[P3-449]] template), because they
// fail for different reasons:
//
//   A. NOTHING WAS EVER ATTACHED. Sync validation refuses every file, so
//      `addFiles` returns before the list is touched. `attachments.length`
//      has always been 0.
//   B. THE LAST ATTACHMENT WAS TAKEN AWAY. The file passes sync validation,
//      appears as a thumbnail, and the detached magic-byte check then removes
//      it and sets `error` IN THE SAME `set()`. The list empties at the exact
//      instant the explanation arrives — so an error owned by the list dies
//      with the list. This is the live one: the user watched the file appear.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// Same shape as p3-88's mock, for the same reason: spread the real module and
// replace only the network, so a new export cannot silently go unmocked.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ items: [], results: [] })),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/v1',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null }),
  SendMessageProvider: ({ children }: { children: React.ReactNode }) => children,
}));

import { RichInputContainer } from '../rich-input-container';
import { useAttachmentStore } from '../../stores/attachmentStore';

/** A 1x1 PNG, magic bytes and all. Passes both sync and signature checks. */
const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44,
  0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
  0x60, 0x82,
]);

function file(name: string, type: string, bytes: Uint8Array | string): File {
  const body = typeof bytes === 'string' ? [bytes] : [bytes];
  return new File(body as BlobPart[], name, { type });
}

function renderComposer() {
  render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
}

beforeEach(() => {
  useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
});

afterEach(() => {
  cleanup();
  useAttachmentStore.setState({ attachments: [], isUploading: false, error: null });
  vi.clearAllMocks();
});

describe('P0-286 A — a file refused outright still produces a visible reason', () => {
  it('shows the alert when NOTHING is attached', async () => {
    renderComposer();

    // Preconditions, asserted rather than assumed: no banner, no strip.
    expect(screen.queryByTestId('attachment-error')).toBeNull();
    expect(screen.queryByTestId('attachment-preview-strip')).toBeNull();

    act(() => {
      useAttachmentStore
        .getState()
        .addFiles([file('payload.exe', 'application/x-msdownload', 'MZ')]);
    });

    // THE MUTATION APPLIED: the store really did refuse the file and record a
    // reason. If this is null the test proves nothing about the renderer.
    expect(useAttachmentStore.getState().error).toBeTruthy();
    expect(useAttachmentStore.getState().attachments).toHaveLength(0);

    const banner = await screen.findByTestId('attachment-error');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('payload.exe');

    // And the strip itself stays absent — the banner is NOT smuggled inside a
    // `role="region" aria-label="Attachments"` that holds no attachments.
    expect(screen.queryByTestId('attachment-preview-strip')).toBeNull();
  });

  it('the alert can be dismissed, because nothing else can clear it', async () => {
    // With an empty list neither `removeAttachment` nor `clearAll` — the two
    // actions that used to null `error` — is reachable from the UI at all.
    const user = userEvent.setup();
    renderComposer();

    act(() => {
      useAttachmentStore
        .getState()
        .addFiles([file('payload.exe', 'application/x-msdownload', 'MZ')]);
    });
    await screen.findByTestId('attachment-error');

    await user.click(screen.getByTestId('attachment-error-dismiss'));

    await waitFor(() => {
      expect(screen.queryByTestId('attachment-error')).toBeNull();
    });
    expect(useAttachmentStore.getState().error).toBeNull();
  });
});

describe('P0-286 B — a file removed by the signature check says why', () => {
  it('the banner survives the list emptying underneath it', async () => {
    renderComposer();

    // Disguised executable: a .png name and an image/png type, so it clears
    // every synchronous check and is really added to the list.
    act(() => {
      useAttachmentStore
        .getState()
        .addFiles([file('disguised.png', 'image/png', 'MZ-this-is-a-DOS-header-not-a-png')]);
    });

    // THE MUTATION APPLIED, part 1: it genuinely got in, and the strip is up.
    //
    // BOTH ASSERTIONS ARE SYNCHRONOUS ON PURPOSE. `findByTestId` here was a
    // real flake and it failed for a real reason: `addFiles` kicks off the
    // magic-byte check as a detached promise, `await` hands the microtask
    // queue over, and under suite load the check finished — removing the
    // attachment and unmounting the strip — BEFORE the first poll. The strip
    // had been there and gone. `act()` has already flushed React by this
    // line, so reading the DOM without yielding is both deterministic and a
    // fair description of what the user saw.
    expect(useAttachmentStore.getState().attachments).toHaveLength(1);
    expect(screen.getByTestId('attachment-preview-strip')).toBeInTheDocument();

    // THE MUTATION APPLIED, part 2: the detached check then takes it away and
    // records the reason in the same update.
    await waitFor(() => {
      expect(useAttachmentStore.getState().attachments).toHaveLength(0);
      expect(useAttachmentStore.getState().error).toBeTruthy();
    });

    // The strip is gone — `hasAttachments` is false again — and the reason is
    // still on screen. Before P0-286 both disappeared together.
    await waitFor(() => {
      expect(screen.queryByTestId('attachment-preview-strip')).toBeNull();
    });
    const banner = screen.getByTestId('attachment-error');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('disguised.png');
  });

  it('a good file still attaches and raises no alert', async () => {
    // The negative control. A banner that is always on is not a fix.
    renderComposer();

    act(() => {
      useAttachmentStore.getState().addFiles([file('good.png', 'image/png', PNG_1X1)]);
    });

    expect(await screen.findByTestId('attachment-preview-strip')).toBeInTheDocument();
    await waitFor(() => {
      expect(useAttachmentStore.getState().attachments[0]?.signatureChecked).toBe(true);
    });
    expect(useAttachmentStore.getState().error).toBeNull();
    expect(screen.queryByTestId('attachment-error')).toBeNull();
  });
});

describe('P0-286 — the banner is not inside the strip any more', () => {
  it('exactly one role="alert" carries the attachment error, with an attachment present', async () => {
    // Two nodes rendering one store field would double-announce to a screen
    // reader. Both the strip and the composer once wanted to own this.
    renderComposer();

    act(() => {
      useAttachmentStore.getState().addFiles([file('good.png', 'image/png', PNG_1X1)]);
    });
    await screen.findByTestId('attachment-preview-strip');

    act(() => {
      useAttachmentStore
        .getState()
        .addFiles([file('payload.exe', 'application/x-msdownload', 'MZ')]);
    });

    const banners = await screen.findAllByTestId('attachment-error');
    expect(banners).toHaveLength(1);
    // …and it is a SIBLING of the strip, not a descendant of it.
    const strip = screen.getByTestId('attachment-preview-strip');
    expect(strip.contains(banners[0])).toBe(false);
  });
});
