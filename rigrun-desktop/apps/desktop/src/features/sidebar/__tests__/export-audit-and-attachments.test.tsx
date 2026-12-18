// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-103 / P3-122, driven through the REAL <ExportDialog>.
//
// P0-103 -- every export the app performs was invisible to the tamper-evident
// audit chain, and the reason is in THIS file's subject, not the server's. The
// dialog does not ask the backend for JSON, Markdown or the encrypted archive.
// It builds them in the renderer and hands the bytes straight to the browser
// via URL.createObjectURL. No request is made, so no audit record can exist:
// the product's PRIMARY export path was structurally incapable of producing
// one. Fixing only the Go handler would have left the chain exactly as blind
// while making it look fixed.
//
// The contract asserted below is therefore fail-closed: the client posts the
// export to /conversations/{id}/export/record and waits for it to succeed
// BEFORE it writes a byte. No record, no export. That is what makes the
// deletion of the call detectable -- reverting it does not silently drop an
// audit record, it makes these tests fail on the ORDER assertion and the
// refusal assertion.
//
// P3-122 -- an attachment could not survive an export. The dialog flattened
// every non-string content to '' on its way into the exportable message, and
// the Markdown renderer never looked at attachments at all. So a conversation
// with three PDFs on it exported as a transcript with no trace that a file was
// ever there.
//
// Every test drives the real component: real store, real dialog, real Download
// button, bytes captured off URL.createObjectURL and read back with the
// product's own reader.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const apiFetchRawMock = vi.fn();

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetchRaw: (...args: unknown[]) => apiFetchRawMock(...args),
    apiFetch: (...args: unknown[]) => apiFetchRawMock(...args),
    getBackendUrl: () => 'http://localhost:8787',
  };
});

import { ExportDialog } from '../export-dialog';
import { readExportFile, type ExportableConversation } from '../export-utils';
import { formatConversationAsMarkdown } from '../export-utils';
import { useConversationStore } from '@/stores/conversationStore';
import type { Conversation, Message } from '@rigrun/chat-engine';

const CONV_ID = 'conv_0123456789abcdef';

const ATTACHMENTS = [
  {
    fileId: 'file_manifest',
    name: 'pier-manifest.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 184320,
  },
  {
    fileId: 'file_photo',
    name: 'berth-photo.png',
    mimeType: 'image/png',
    sizeBytes: 921600,
  },
];

// A conversation with (a) two files attached to the user turn, (b) an assistant
// turn whose content is an ARRAY of parts rather than a bare object, and (c) a
// real branch point -- two children under the same user turn.
function seedStore(classification = 'unclassified') {
  const conv = {
    id: CONV_ID,
    user_id: 'user_alice',
    title: 'Pier Sixteen Loading Plan',
    model: 'gemma4:e4b',
    classification,
    created_at: '2026-08-01T10:00:00Z',
    updated_at: '2026-08-01T10:05:00Z',
    root_id: 'msg_root',
    active_path: ['msg_root', 'msg_user', 'msg_a'],
    total_tokens: 512,
    total_cost: 0.0125,
  } as unknown as Conversation;

  const messages = [
    {
      id: 'msg_root',
      conversation_id: CONV_ID,
      parent_id: null,
      role: 'system',
      content: { type: 'text', text: 'You are terse.' },
      created_at: '2026-08-01T10:00:00Z',
      metadata: null,
    },
    {
      id: 'msg_user',
      conversation_id: CONV_ID,
      parent_id: 'msg_root',
      role: 'user',
      content: { type: 'text', text: 'what is in these' },
      created_at: '2026-08-01T10:01:00Z',
      metadata: { attachments: ATTACHMENTS },
    },
    {
      // Array content: the shape the dialog used to flatten to ''.
      id: 'msg_a',
      conversation_id: CONV_ID,
      parent_id: 'msg_user',
      role: 'assistant',
      content: [{ type: 'text', text: 'a manifest and a photo' }],
      created_at: '2026-08-01T10:02:00Z',
      metadata: null,
    },
    {
      id: 'msg_b',
      conversation_id: CONV_ID,
      parent_id: 'msg_user',
      role: 'assistant',
      content: { type: 'text', text: 'I cannot open files' },
      created_at: '2026-08-01T10:03:00Z',
      metadata: null,
    },
  ] as unknown as Message[];

  useConversationStore.setState({
    activeConversationId: CONV_ID,
    activeConversation: conv,
    messages,
  });
}

// ---------------------------------------------------------------------------
// Download capture. jsdom has no URL.createObjectURL, and stubbing it is how
// the test sees the bytes the product actually handed the browser -- and, just
// as importantly, WHEN it handed them over relative to the audit call.
// ---------------------------------------------------------------------------

type Event =
  | { kind: 'audit'; path: string; body: unknown }
  | { kind: 'download'; blob: Blob; filename: string };

let events: Event[] = [];

function captured(): { blob: Blob; filename: string }[] {
  return events.filter((e): e is Extract<Event, { kind: 'download' }> => e.kind === 'download');
}

function auditCalls(): Extract<Event, { kind: 'audit' }>[] {
  return events.filter((e): e is Extract<Event, { kind: 'audit' }> => e.kind === 'audit');
}

beforeEach(() => {
  events = [];
  apiFetchRawMock.mockReset();
  apiFetchRawMock.mockImplementation(async (path: string, opts?: RequestInit) => {
    events.push({
      kind: 'audit',
      path,
      body: opts?.body ? JSON.parse(String(opts.body)) : undefined,
    });
    return new Response(null, { status: 204 });
  });

  const objectUrls = new Map<string, Blob>();
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: (blob: Blob) => {
      const url = `blob:mock/${objectUrls.size}`;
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
        if (blob) events.push({ kind: 'download', blob, filename: anchor.download });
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

async function download(format: 'json' | 'md') {
  render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
  if (format !== 'json') {
    fireEvent.click(screen.getByTestId(`export-tab-${format}`));
  }
  fireEvent.click(screen.getByTestId('export-download-button'));
  await waitFor(() => expect(captured().length).toBe(1));
  return new Uint8Array(await captured()[0].blob.arrayBuffer());
}

// ---------------------------------------------------------------------------
// P0-103
// ---------------------------------------------------------------------------

describe('P0-103: a client-rendered export reaches the audit chain', () => {
  it('records the export to the server before it writes any bytes', async () => {
    seedStore();
    await download('json');

    const calls = auditCalls();
    const record = calls.find((c) => c.path.includes('/export/record'));
    expect(record, `no audit call was made. calls: ${JSON.stringify(calls)}`).toBeDefined();
    expect(record!.path).toContain(CONV_ID);
    expect(record!.body).toMatchObject({ format: 'json', rendered_by: 'desktop' });

    // ORDER is the whole point. A record written after the file has already
    // been handed to the browser cannot gate anything.
    const auditIndex = events.indexOf(record!);
    const downloadIndex = events.findIndex((e) => e.kind === 'download');
    expect(auditIndex).toBeGreaterThanOrEqual(0);
    expect(auditIndex).toBeLessThan(downloadIndex);
  });

  it('records the Markdown export too', async () => {
    seedStore();
    await download('md');
    const record = auditCalls().find((c) => c.path.includes('/export/record'));
    expect(record).toBeDefined();
    expect(record!.body).toMatchObject({ format: 'md' });
  });

  it('records the ENCRYPTED export, which is the one that most needs recording', async () => {
    seedStore('cui'); // CUI forces the encrypted archive
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    const pass = 'correct horse battery staple';
    fireEvent.change(screen.getByTestId('export-passphrase-input'), {
      target: { value: pass },
    });
    fireEvent.change(screen.getByTestId('export-passphrase-confirm-input'), {
      target: { value: pass },
    });
    fireEvent.click(screen.getByTestId('export-download-button'));
    await waitFor(() => expect(captured().length).toBe(1));

    const record = auditCalls().find((c) => c.path.includes('/export/record'));
    expect(record).toBeDefined();
    expect(record!.body).toMatchObject({ encrypted: true });

    // The passphrase must NOT be in the audit call. The record says an
    // encrypted file was written; it is not a key escrow.
    expect(JSON.stringify(record!.body)).not.toContain(pass);
  });

  it('writes NO file when the export cannot be recorded', async () => {
    seedStore();
    apiFetchRawMock.mockImplementation(async (path: string) => {
      events.push({ kind: 'audit', path, body: undefined });
      return new Response('audit log unavailable', { status: 503 });
    });

    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('export-download-button'));

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert').textContent ?? '').toMatch(/audit|record/i);
    // The fail-closed assertion: nothing left the product.
    expect(captured()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// P3-122
// ---------------------------------------------------------------------------

describe('P3-122: an attachment survives the export, or is named', () => {
  it('carries the attachment list into the JSON export', async () => {
    seedStore();
    const bytes = await download('json');
    const parsed = await readExportFile(bytes);

    const flat: Record<string, unknown>[] = [];
    const walk = (nodes: Record<string, unknown>[]) => {
      for (const n of nodes) {
        flat.push(n);
        walk((n.children as Record<string, unknown>[] | undefined) ?? []);
      }
    };
    walk((parsed.conversation as Record<string, unknown>).messages as Record<string, unknown>[]);

    const user = flat.find((m) => m.id === 'msg_user');
    expect(user, 'the user turn is missing from the export').toBeDefined();
    const meta = user!.metadata as { attachments?: typeof ATTACHMENTS } | undefined;
    expect(meta?.attachments).toHaveLength(2);
    expect(meta!.attachments![0].name).toBe('pier-manifest.pdf');
    expect(meta!.attachments![1].mimeType).toBe('image/png');
  });

  it('names the attachments in the Markdown export and says the bytes are absent', async () => {
    seedStore();
    const bytes = await download('md');
    const md = new TextDecoder().decode(bytes);

    expect(md).toContain('pier-manifest.pdf');
    expect(md).toContain('berth-photo.png');
    expect(md).toContain('application/pdf');
    expect(md.toLowerCase()).toContain('not included');
  });

  it('does not flatten array content to an empty string', async () => {
    seedStore();
    const bytes = await download('md');
    const md = new TextDecoder().decode(bytes);
    // msg_a's content is [{type:'text', text:'a manifest and a photo'}].
    expect(md).toContain('a manifest and a photo');
  });

  it('keeps both branches in the JSON export', async () => {
    seedStore();
    const bytes = await download('json');
    const parsed = await readExportFile(bytes);
    const json = JSON.stringify(parsed);
    expect(json).toContain('a manifest and a photo');
    expect(json).toContain('I cannot open files');
  });

  it('a conversation with no attachments carries no attachment notice', () => {
    // The warning has to be real, or it is noise that gets skimmed past.
    const plain: ExportableConversation = {
      id: CONV_ID,
      title: 'Plain',
      model: 'gemma4:e4b',
      classification: 'unclassified',
      created_at: '2026-08-01T10:00:00Z',
      updated_at: '2026-08-01T10:00:00Z',
      messages: [
        {
          id: 'm1',
          role: 'user',
          content: 'hello',
          created_at: '2026-08-01T10:00:00Z',
        },
      ],
    };
    expect(formatConversationAsMarkdown(plain).toLowerCase()).not.toContain('attachment');
  });
});
