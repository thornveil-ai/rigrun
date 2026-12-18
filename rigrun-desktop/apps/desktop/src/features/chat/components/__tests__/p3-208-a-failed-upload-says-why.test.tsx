// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-208 -- the 'silent' half of [[P3-83]], and FINISH.md P0-292 --
// a store four strangers wrote to.
//
// The server contract half of P3-83 was fixed at wave 36: an 11.5 MB upload
// reassembles byte-exact and an oversized one is refused with its ceiling
// named. The client half was not. `rich-input-container.tsx` read:
//
//     const allUploaded = store.attachments.every((a) => a.status === 'ready');
//     if (!allUploaded) return; // some failed
//
// No toast, no banner, no reason -- and the Send button stays enabled and
// teal. So an upload that failed for any reason OTHER than size produced a
// dead button and nothing else, which is precisely the defect the row was
// opened for, surviving inside the fix for it.
//
// And the reason was not merely unshown, it was DISCARDED: `uploadAll` caught
// the error, used its message only to recognise a cancellation, and dropped
// it. `failureReason` on the item is what makes the sentence below possible.
//
// P0-292's half is the mechanism rather than the message. Four call sites
// outside `attachmentStore.ts` wrote `error` with `useAttachmentStore
// .setState(...)`, and one of them carried a comment saying a first-class
// action belonged in the store. The third case here is that assertion, and it
// is a SOURCE arm on purpose: the subject genuinely is whether a name appears
// outside a file (WAVES.md checklist item 8), and a render test can only ever
// reach the sites it happens to mount.
//
// WHAT THIS FILE CANNOT SEE
// -------------------------
//   - whether the sentence is good copy in Arabic. Key parity is i18n-gate's.
//   - the three-live-regions half of P0-292. That is an announcement PRIORITY
//     problem across three independent siblings and it is not addressed here.
//   - a real network failure. `uploadFile` is mocked so the failure is
//     deterministic; the real XHR path is file-upload-service's own subject.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, act, waitFor } from '@testing-library/react';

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

const UPLOAD_FAILURE = 'Upload failed: the server closed the connection.';

// Spread the real module and replace only the network call, so a new export
// cannot silently go unmocked.
vi.mock('../../services/file-upload-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/file-upload-service')>();
  return {
    ...actual,
    uploadFile: vi.fn(async () => {
      throw new Error(UPLOAD_FAILURE);
    }),
  };
});

import { RichInputContainer } from '../rich-input-container';
import { SendMessageProvider } from '@/hooks/SendMessageContext';
import { useAttachmentStore } from '../../stores/attachmentStore';

/** A 1x1 PNG, magic bytes and all, so it clears both validation passes. */
const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44,
  0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
  0x60, 0x82,
]);

const EMPTY = { attachments: [], isUploading: false, error: null };

beforeEach(() => {
  useAttachmentStore.setState(EMPTY);
});

afterEach(() => {
  cleanup();
  useAttachmentStore.setState(EMPTY);
  vi.clearAllMocks();
});

describe('P3-208 -- an upload that fails states its reason', () => {
  it('keeps the reason on the item instead of discarding it', async () => {
    act(() => {
      useAttachmentStore
        .getState()
        .addFiles([new File([PNG_1X1], 'holiday.png', { type: 'image/png' })]);
    });
    await waitFor(() => {
      expect(useAttachmentStore.getState().attachments).toHaveLength(1);
    });

    await act(async () => {
      await useAttachmentStore.getState().uploadAll();
    });

    const [item] = useAttachmentStore.getState().attachments;
    expect(item.status, 'the mutation did not apply: the upload did not fail').toBe('failed');
    expect(item.failureReason).toBe(UPLOAD_FAILURE);
  });

  it('puts a reason on screen when Send is pressed and the upload fails', async () => {
    const onSend = vi.fn();
    // THE REAL PROVIDER, not a hand-written double. `vi.mock` of a
    // first-party context is P0-225's class and `ratchet-gate` counts it; a
    // double can invent a shape the product then calls, which is the defect
    // rather than the inconvenience. The composer reads one field off this
    // context and `@/lib/api` is already stubbed above, so the real provider
    // costs nothing here.
    render(
      <SendMessageProvider>
        <RichInputContainer onSend={onSend} isStreaming={false} />
      </SendMessageProvider>,
    );

    act(() => {
      useAttachmentStore
        .getState()
        .addFiles([new File([PNG_1X1], 'holiday.png', { type: 'image/png' })]);
    });
    await waitFor(() => {
      expect(useAttachmentStore.getState().attachments).toHaveLength(1);
      expect(useAttachmentStore.getState().attachments[0].signatureChecked).toBe(true);
    });

    // Preconditions, asserted rather than assumed.
    expect(screen.queryByTestId('attachment-error')).toBeNull();

    // Driven through the REAL Send button rather than by typing into the
    // editor. `canSend` is `(hasContent || hasAttachments)`, so an attachment
    // alone arms it -- and writing into the contenteditable makes prosemirror
    // scroll its selection into view, which throws `getClientRects is not a
    // function` in jsdom and lands as an unhandled error beside a green file.
    // The button is also what a user presses.
    const send = await screen.findByTestId('send-button');
    expect((send as HTMLButtonElement).disabled, 'Send is disabled, so this drives nothing')
      .toBe(false);
    await act(async () => {
      send.click();
    });

    // THE BEHAVIOUR THE ROW IS ABOUT: the send is abandoned AND the user is
    // told why. Before this, only the first half happened.
    const banner = await screen.findByTestId('attachment-error');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('holiday.png');
    expect(banner.textContent).toContain(UPLOAD_FAILURE);
    expect(onSend, 'the message was sent without its attachment').not.toHaveBeenCalled();
  });
});

describe('P0-292 -- the attachment banner is written by its own store', () => {
  it('exposes setError and dismissError as actions', () => {
    const s = useAttachmentStore.getState();
    expect(typeof s.setError).toBe('function');
    expect(typeof s.dismissError).toBe('function');

    act(() => s.setError('a reason'));
    expect(useAttachmentStore.getState().error).toBe('a reason');
    act(() => useAttachmentStore.getState().dismissError());
    expect(useAttachmentStore.getState().error).toBeNull();
  });

  it('no non-test source writes attachmentStore.error from outside', () => {
    const CHAT = path.resolve(__dirname, '..', '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === '__tests__' || e.name === 'node_modules') continue;
          walk(p);
          continue;
        }
        if (!/\.tsx?$/.test(e.name)) continue;
        const src = fs.readFileSync(p, 'utf8');
        // The shape, not the identifier: `useAttachmentStore.setState(` with
        // `error` anywhere in the same call. Assigning `error` through the
        // store's own actions does not match, and neither does a setState that
        // resets the list.
        for (const m of src.matchAll(/useAttachmentStore\.setState\(([^;]*)\)/g)) {
          if (/\berror\b/.test(m[1])) offenders.push(path.relative(CHAT, p));
        }
      }
    };
    walk(CHAT);

    // Non-vacuity: the walk must have read something.
    expect(fs.existsSync(path.join(CHAT, 'stores', 'attachmentStore.ts'))).toBe(true);
    expect(offenders, 'these reach into attachmentStore from outside; use setError/dismissError')
      .toEqual([]);
  });
});
