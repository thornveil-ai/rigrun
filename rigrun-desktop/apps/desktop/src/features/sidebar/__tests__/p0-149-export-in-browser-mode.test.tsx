// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-149 -- is export dead outside the Electron shell?
// ---------------------------------------------------------------------------
//
// The report was three symptoms from one click of Download in a plain browser
// under `next dev`: no download event, the P0-103 audit POST never on the wire,
// and two same-URL navigations in the main frame. Two readings were offered and
// neither could be ruled out: (1) export is silently dead in browser mode, which
// would make it a shipped feature that does nothing, or (2) the harness was
// producing the symptom, which would put every browser-mode observation of that
// effort in doubt.
//
// IT WAS THE HARNESS, AND THE PART OF IT NOBODY LOOKS AT: THE FIXTURE IDS.
//
// e2e/helpers/seed.ts minted conversations as `conv_seed_aaaaaaaaaaaa`.
// validateConversationId() accepts a UUID or /^conv_[0-9a-f]{16}$/i, and that
// string is neither hex nor sixteen characters, so sanitizeConversationIdForAPI
// threw INSIDE recordExport -- on the line ABOVE the fetch. Hence, exactly:
// no request on the wire, no file, and an id-shaped sentence nobody read. The
// ids are hex now and are gate-checked by p0-149-fixture-ids.test.ts.
//
// WHY THIS FILE EXISTS AT ALL, GIVEN export-audit-and-attachments.test.tsx
//
// That file proves the button calls apiFetchRaw. It does so with
// `vi.mock('@/lib/api')`, so it cannot see the thing under suspicion here: what
// URL browser mode RESOLVES, and whether a request is issued at all. This file
// mocks nothing below the component. It uses the real lib/api.ts, with the real
// getApiBaseLive(), and stubs global `fetch` to RECORD the URL and THROW.
//
// A stub that returned a fake success would prove nothing -- it would pass with
// the network unreachable, which is the failure mode being investigated. The
// success half of the round-trip is therefore not claimed from a stub: it was
// run for real, in Chromium, under `next dev` pointed at
// tools/qa/stub-backend.mjs, and that server's own hit log recorded
// `POST /api/v1/conversations/conv_a1b2c3d4e5f60718/export/record` followed by
// a download event for `p0149-stub-conversation.json`. Reading (1) is false.
//
// THE TWO NAVIGATIONS ARE NOT A RELOAD.
//
// Instrumented in the same run: conversationStore calls window.history.pushState
// to sync /c/{id}/, and Next's App Router patches pushState (app-router.js) and
// mirrors its own state back out with a replaceState to the SAME url a tick
// later. Playwright reports both as framenavigated. Nothing unmounts -- the
// dialog survived the click and auto-closed on success. No product defect
// there, and no reason to distrust browser-mode observation.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

// The one module substituted, and only to pick the BUILD. DEMO_MODE is a
// compile-time constant inlined from NEXT_PUBLIC_DEMO_MODE; vitest has no
// inlining step, so a getter is how a test chooses which build it is in.
// Precedent: src/components/__tests__/demo-mount.test.tsx.
const demoMode = vi.hoisted(() => ({ value: false }));
vi.mock('@/lib/demo-mode', () => ({
  get DEMO_MODE() {
    return demoMode.value;
  },
}));

import { ExportDialog } from '../export-dialog';
import { exportConversationLocally, ExportUnavailableError } from '../export-utils';
import type { ExportableConversation } from '../export-utils';
import { useConversationStore } from '@/stores/conversationStore';
import type { Conversation, Message } from '@rigrun/chat-engine';

// Hex, sixteen of them: the shape every generator in go-server mints.
const CONV_ID = 'conv_0123456789abcdef';

function seedStore() {
  const conv = {
    id: CONV_ID,
    user_id: 'user_alice',
    title: 'Pier Sixteen Loading Plan',
    model: 'gemma4:e4b',
    classification: 'unclassified',
    created_at: '2026-08-01T10:00:00Z',
    updated_at: '2026-08-01T10:05:00Z',
    root_id: 'msg_root',
    active_path: ['msg_root', 'msg_user', 'msg_a'],
    total_tokens: 512,
    total_cost: 0,
  } as unknown as Conversation;

  const messages = [
    {
      id: 'msg_root', conversation_id: CONV_ID, parent_id: null, role: 'system',
      content: { type: 'text', text: 'You are terse.' },
      created_at: '2026-08-01T10:00:00Z', metadata: null,
    },
    {
      id: 'msg_user', conversation_id: CONV_ID, parent_id: 'msg_root', role: 'user',
      content: { type: 'text', text: 'what is in these' },
      created_at: '2026-08-01T10:01:00Z', metadata: null,
    },
    {
      id: 'msg_a', conversation_id: CONV_ID, parent_id: 'msg_user', role: 'assistant',
      content: [{ type: 'text', text: 'a manifest and a photo' }],
      created_at: '2026-08-01T10:02:00Z', metadata: null,
    },
  ] as unknown as Message[];

  useConversationStore.setState({
    activeConversationId: CONV_ID,
    activeConversation: conv,
    messages,
  });
}

/** Every URL the product handed to `fetch`, in order. */
let wire: { method: string; url: string; body: string | null }[] = [];
/** Every file the product handed to the browser, in order. */
let written: { filename: string; blob: Blob }[] = [];

/**
 * How the stubbed fetch answers. 'refuse' is the default and the honest one:
 * it records the attempt and then fails the way an unreachable backend fails.
 */
let fetchMode: 'refuse' | 'record-ok' = 'refuse';

beforeEach(() => {
  wire = [];
  written = [];
  fetchMode = 'refuse';
  demoMode.value = false;

  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    wire.push({
      method: init?.method ?? 'GET',
      url: typeof input === 'string' ? input : String(input),
      body: init?.body ? String(init.body) : null,
    });
    if (fetchMode === 'record-ok') return Promise.resolve(new Response(null, { status: 204 }));
    // Recorded, then refused. Never a fabricated success.
    return Promise.reject(new TypeError('fetch stub: recorded and refused'));
  });

  const objectUrls = new Map<string, Blob>();
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: (blob: Blob) => {
      const url = 'blob:p0149/' + objectUrls.size;
      objectUrls.set(url, blob);
      return url;
    },
    revokeObjectURL: () => {},
  });

  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = realCreate(tag);
    if (tag === 'a') {
      const anchor = el as HTMLAnchorElement;
      anchor.click = () => {
        const blob = objectUrls.get(anchor.href);
        if (blob) written.push({ filename: anchor.download, blob });
      };
    }
    return el;
  }) as typeof document.createElement);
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

const recordCalls = () => wire.filter((c) => c.url.includes('/export/record'));

describe('P0-149: browser mode reaches the audit chain', () => {
  it('is the browser branch, not Electron', () => {
    // The whole question is which branch lib/api.ts takes when the preload
    // bridge is absent. If jsdom ever grew a window.rigrun, this file would be
    // measuring the Electron path while claiming the other one.
    expect('rigrun' in window).toBe(false);
  });

  it('POSTs export/record to the wire, same-origin and never to :8787', async () => {
    seedStore();
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('export-download-button'));

    await waitFor(() => expect(recordCalls().length).toBe(1), { timeout: 15_000 });

    const call = recordCalls()[0];
    expect(call.method).toBe('POST');
    // Relative, so the dev server's rewrites decide the destination. P0-61: a
    // hardcoded host leaking into this branch is the defect that cost a
    // developer's real backend. An absolute URL fails both properties.
    expect(call.url).toBe('/api/v1/conversations/' + CONV_ID + '/export/record');
    expect(call.url).not.toContain('8787');
    expect(call.url).not.toMatch(/^https?:/);
    expect(JSON.parse(call.body!)).toMatchObject({ format: 'json', rendered_by: 'desktop' });
  });

  it('writes nothing and SAYS so when the record cannot be made', async () => {
    seedStore();
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('export-download-button'));

    const alert = await screen.findByRole('alert', {}, { timeout: 15_000 });
    expect(alert.textContent ?? '').toMatch(/audit/i);
    // Fail-closed: the gate ran and nothing left the product.
    expect(written).toHaveLength(0);
  });

  it('writes the file once the record is accepted, and not before', async () => {
    // The ordering half. The success of the round-trip itself is evidence from
    // the live Chromium run described in this file's header, not from this stub.
    fetchMode = 'record-ok';
    seedStore();
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('export-download-button'));

    await waitFor(() => expect(written.length).toBe(1), { timeout: 15_000 });
    expect(written[0].filename).toBe('pier_sixteen_loading_plan.json');
    expect(recordCalls()).toHaveLength(1);
  });
});

describe('P0-149: the demo build refuses export instead of offering it', () => {
  beforeEach(() => {
    demoMode.value = true;
  });

  it('disables Download and states why, before anything is clicked', () => {
    seedStore();
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);

    expect(screen.getByTestId('export-download-button')).toBeDisabled();

    const note = screen.getByTestId('export-unavailable');
    const said = note.textContent ?? '';
    expect(said).toMatch(/demo/i);
    // It has to name the REASON. "Not available" is the dead button with a
    // label on it; the reason is that there is no server to record the export
    // to, and that is what makes the refusal honest rather than arbitrary.
    expect(said).toMatch(/audit/i);
    // And it must not be the developer sentence the id guard used to produce.
    expect(said).not.toMatch(/conversation ID format|UUID|conv_ prefix/i);
  });

  it('refuses at the function too, so a caller that skips the button writes nothing', async () => {
    const conversation = {
      id: CONV_ID,
      title: 'Pier Sixteen Loading Plan',
      model: 'gemma4:e4b',
      classification: 'unclassified',
      created_at: '2026-08-01T10:00:00Z',
      updated_at: '2026-08-01T10:05:00Z',
      root_id: 'msg_root',
      active_path: ['msg_root'],
      total_tokens: 0,
      total_cost: 0,
      messages: [
        {
          id: 'msg_root',
          parent_id: null,
          active_child_id: null,
          role: 'user',
          content: 'hi',
          created_at: '2026-08-01T10:00:00Z',
        },
      ],
    } as unknown as ExportableConversation;

    await expect(exportConversationLocally(conversation, 'json')).rejects.toBeInstanceOf(
      ExportUnavailableError,
    );

    // NO FALLBACK: it did not quietly write a file, and it did not quietly skip
    // the audit call and write one anyway.
    expect(written).toHaveLength(0);
    expect(wire).toHaveLength(0);
  });
});
