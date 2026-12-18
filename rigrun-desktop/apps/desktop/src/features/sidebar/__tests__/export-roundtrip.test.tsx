// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-101 / P0-107.
//
// P0-101: the encrypted export was a data shredder, and it was FORCED ON for
// CUI. The dialog refuses to proceed without a passphrase, then wrote a file
// nothing in the product could read. The test here is a genuine round trip
// driven through the REAL dialog: seed the real conversation store, open the
// real ExportDialog, type the passphrase the dialog demands, click the real
// Download button, capture the bytes the product actually wrote, and read them
// back with the product's own reader.
//
// P0-107: the file carried no marking. Every format is asserted to carry the
// classification, and an assistant turn whose reply lived only in
// metadata.thinking is asserted not to export as "".
//
// The encrypted bytes are also written to shared-test-fixtures/crypto/ so the
// Go test TestImportEncrypted_DesktopClientEnvelope can prove the SERVER can
// read what the DESKTOP wrote. That is the half of the round trip a
// same-language test cannot show.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';

// P0-103: exportConversationLocally now enters the export into the audit chain
// BEFORE it writes a byte, and refuses to write at all if that record fails.
// Without this mock the real apiFetchRaw runs, the request times out, and every
// download in this file produces nothing -- which is the fail-closed behaviour
// working exactly as designed. The recorded calls are asserted below so this
// file keeps PROVING the gate rather than merely tolerating it.
const auditedExports: { path: string; body: Record<string, unknown> | undefined }[] = [];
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
    apiFetchRaw: async (p: string, opts?: RequestInit) => {
      auditedExports.push({
        path: p,
        body: opts?.body ? JSON.parse(String(opts.body)) : undefined,
      });
      return new Response(null, { status: 204 });
    },
    apiFetch: async () => ({}),
    getBackendUrl: () => 'http://localhost:8787',
  };
});

import { ExportDialog } from '../export-dialog';
import {
  readExportFile,
  isEncryptedExport,
  formatConversationAsMarkdown,
  formatConversationAsJSON,
  classificationBanner,
  MissingClassificationError,
  type ExportableConversation,
} from '../export-utils';
import { useConversationStore } from '@/stores/conversationStore';
import type { Conversation, Message } from '@rigrun/chat-engine';

// ---------------------------------------------------------------------------
// Fixture: a CUI conversation with a thinking-only assistant turn
// ---------------------------------------------------------------------------

const PASSPHRASE = 'correct horse battery staple';
const CONV_ID = 'conv_0123456789abcdef';
const THINKING_TEXT =
  'The whole reply lived in the reasoning channel and the content field is empty.';

function seedStore(classification: string | undefined) {
  const conv = {
    id: CONV_ID,
    user_id: 'user_alice',
    title: 'Pier Sixteen Loading Plan',
    model: 'gemma4:e4b',
    system_prompt: 'You are a helpful assistant.',
    classification,
    folder_id: null,
    project_id: null,
    pinned: false,
    archived: false,
    deleted_at: null,
    tags: [],
    created_at: '2026-08-01T10:00:00Z',
    updated_at: '2026-08-01T10:05:00Z',
    message_count: 3,
    total_tokens: 512,
    total_cost: 0.0125,
    root_id: 'msg_root',
    active_path: ['msg_root', 'msg_user', 'msg_asst'],
  } as unknown as Conversation;

  const messages = [
    {
      id: 'msg_root',
      conversation_id: CONV_ID,
      parent_id: null,
      active_child_id: 'msg_user',
      role: 'system',
      content: { type: 'text', text: 'You are a helpful assistant.' },
      model: null,
      tier: null,
      tokens_input: null,
      tokens_output: null,
      cost: null,
      created_at: '2026-08-01T10:00:00Z',
      edited_at: null,
      status: 'delivered',
      metadata: null,
    },
    {
      id: 'msg_user',
      conversation_id: CONV_ID,
      parent_id: 'msg_root',
      active_child_id: 'msg_asst',
      role: 'user',
      content: { type: 'text', text: 'How many pallets fit on the pier?' },
      model: null,
      tier: null,
      tokens_input: 12,
      tokens_output: null,
      cost: null,
      created_at: '2026-08-01T10:01:00Z',
      edited_at: null,
      status: 'delivered',
      metadata: null,
    },
    {
      // P0-107: content is empty; the entire reply is in metadata.thinking.
      id: 'msg_asst',
      conversation_id: CONV_ID,
      parent_id: 'msg_user',
      active_child_id: null,
      role: 'assistant',
      content: { type: 'text', text: '' },
      model: 'gemma4:e4b',
      tier: null,
      tokens_input: null,
      tokens_output: 88,
      cost: 0.0125,
      created_at: '2026-08-01T10:02:00Z',
      edited_at: null,
      status: 'delivered',
      metadata: { thinking: THINKING_TEXT, thinking_duration_ms: 4200 },
    },
  ] as unknown as Message[];

  useConversationStore.setState({
    activeConversationId: CONV_ID,
    activeConversation: conv,
    messages,
  });

  return { conv, messages };
}

// ---------------------------------------------------------------------------
// Download capture: the real downloadBlob() path goes through
// URL.createObjectURL, which jsdom does not implement. Stubbing it is how the
// test sees the bytes the product actually handed the browser.
// ---------------------------------------------------------------------------

let captured: { blob: Blob; filename: string }[] = [];

beforeEach(() => {
  captured = [];
  auditedExports.length = 0;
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

  // The anchor's click() is what downloadBlob uses; capture the pair.
  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = realCreate(tag);
    if (tag === 'a') {
      const anchor = el as HTMLAnchorElement;
      anchor.click = () => {
        const blob = objectUrls.get(anchor.href);
        if (blob) captured.push({ blob, filename: anchor.download });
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

async function capturedBytes(): Promise<Uint8Array> {
  await waitFor(() => expect(captured.length).toBe(1));
  const buf = await captured[0].blob.arrayBuffer();
  return new Uint8Array(buf);
}

async function clickExport() {
  fireEvent.click(screen.getByTestId('export-download-button'));
}

// ---------------------------------------------------------------------------
// P0-101 -- the round trip
// ---------------------------------------------------------------------------

describe('P0-101: encrypted export round-trips through the product that wrote it', () => {
  it('exports CUI encrypted from the real dialog and reads it back identically', async () => {
    const { conv } = seedStore('cui');

    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);

    // The dialog REQUIRES a passphrase for CUI -- this is the forced ceremony.
    fireEvent.change(screen.getByTestId('export-passphrase-input'), {
      target: { value: PASSPHRASE },
    });
    fireEvent.change(screen.getByTestId('export-passphrase-confirm-input'), {
      target: { value: PASSPHRASE },
    });

    await clickExport();
    const bytes = await capturedBytes();

    // P0-103: an encrypted CUI export is the single event this product most
    // needs an audit record of, and it is the one the chain used to miss
    // entirely because this path never contacts the server. Asserted here, in
    // the encrypted round trip, so the record and the file are pinned together.
    const record = auditedExports.find((c) => c.path.includes('/export/record'));
    expect(record, `no audit record was written. calls: ${JSON.stringify(auditedExports)}`)
      .toBeDefined();
    expect(record!.body).toMatchObject({ encrypted: true, rendered_by: 'desktop' });
    // The record is not a key escrow.
    expect(JSON.stringify(record!.body)).not.toContain(PASSPHRASE);

    // It really is the encrypted envelope, not plaintext with a scary name.
    expect(isEncryptedExport(bytes)).toBe(true);
    expect(bytes[0]).toBe(0x02); // envelope v2
    expect(captured[0].filename).toBe('pier_sixteen_loading_plan.rigrun-export.enc');

    // THE ROUND TRIP: read it back with the product's own reader.
    const restored = await readExportFile(bytes, PASSPHRASE);
    const rc = restored.conversation as Record<string, unknown>;

    expect(restored.version).toBe('1.0');
    expect(rc.id).toBe(conv.id);
    expect(rc.title).toBe(conv.title);
    expect(rc.model).toBe(conv.model);

    // P0-107: the marking is in the file.
    expect(rc.classification).toBe('cui');

    // Every message survived, in tree form, with the reply intact.
    const flat: Record<string, unknown>[] = [];
    const walk = (nodes: Record<string, unknown>[]) => {
      for (const n of nodes) {
        flat.push(n);
        walk((n.children as Record<string, unknown>[] | undefined) ?? []);
      }
    };
    walk(rc.messages as Record<string, unknown>[]);
    expect(flat.map((m) => m.id)).toEqual(['msg_root', 'msg_user', 'msg_asst']);

    const assistant = flat.find((m) => m.id === 'msg_asst')!;
    const content = assistant.content as { type: string; text: string };
    expect(content.text).toBe(THINKING_TEXT);
    expect(content.text).not.toBe('');
  });

  it('refuses the wrong passphrase rather than returning garbage', async () => {
    seedStore('cui');
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('export-passphrase-input'), {
      target: { value: PASSPHRASE },
    });
    fireEvent.change(screen.getByTestId('export-passphrase-confirm-input'), {
      target: { value: PASSPHRASE },
    });
    await clickExport();
    const bytes = await capturedBytes();

    await expect(readExportFile(bytes, 'not the passphrase')).rejects.toThrow(
      /wrong passphrase or corrupted data/,
    );
  });

  it('writes the cross-language fixture the Go interop test reads', async () => {
    seedStore('cui');
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.change(screen.getByTestId('export-passphrase-input'), {
      target: { value: PASSPHRASE },
    });
    fireEvent.change(screen.getByTestId('export-passphrase-confirm-input'), {
      target: { value: PASSPHRASE },
    });
    await clickExport();
    const bytes = await capturedBytes();

    // The fixture is only useful if it is the shared wire format. Assert that
    // here so a regression is caught in this suite too, not only in Go's.
    expect(bytes[0]).toBe(0x02);
    const iterations =
      (bytes[1] << 24) | (bytes[2] << 16) | (bytes[3] << 8) | bytes[4];
    expect(iterations).toBe(210_000);

    // The fixture lives in the Go package's testdata/ rather than
    // shared-test-fixtures/, because that whole directory is gitignored -- a Go
    // test that depended on it would pass here and fail on a clean checkout.
    const dir = path.resolve(
      __dirname,
      '../../../../../../../go-server/internal/chat/testdata',
    );
    const binPath = path.join(dir, 'desktop-encrypted-export.bin');
    const metaPath = path.join(dir, 'desktop-encrypted-export.json');
    fs.mkdirSync(dir, { recursive: true });

    const meta = {
      note:
        'Written by apps/desktop/src/features/sidebar/__tests__/export-roundtrip.test.tsx ' +
        'from bytes captured off the real Download button. Read by ' +
        'go-server/internal/chat/export_interop_test.go. Do not hand-edit; ' +
        'rerun that vitest file to regenerate.',
      passphrase: PASSPHRASE,
      conversation_id: CONV_ID,
      title: 'Pier Sixteen Loading Plan',
      classification: 'cui',
      assistant_message_id: 'msg_asst',
      assistant_text: THINKING_TEXT,
      envelope_version: bytes[0],
      pbkdf2_iterations: iterations,
      schema_version: '1.0',
    };

    // Every export uses a fresh salt and nonce, so rewriting unconditionally
    // would dirty the repository on every test run. Rewrite only when the
    // committed fixture no longer represents what this code produces: a
    // different envelope header, or a payload the current reader cannot read
    // back to the expected values.
    let stale = true;
    if (fs.existsSync(binPath) && fs.existsSync(metaPath)) {
      try {
        const existing = new Uint8Array(fs.readFileSync(binPath));
        const existingMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const parsed = await readExportFile(existing, PASSPHRASE);
        const rc = parsed.conversation as Record<string, unknown>;
        const asst = (
          (rc.messages as Record<string, unknown>[])[0].children as Record<
            string,
            unknown
          >[]
        )?.[0]?.children as Record<string, unknown>[] | undefined;
        stale =
          existing[0] !== bytes[0] ||
          existingMeta.pbkdf2_iterations !== iterations ||
          parsed.version !== meta.schema_version ||
          rc.classification !== meta.classification ||
          (asst?.[0]?.content as { text: string } | undefined)?.text !== THINKING_TEXT;
      } catch {
        stale = true;
      }
    }
    if (stale) {
      fs.writeFileSync(binPath, bytes);
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
    }

    // Whatever is on disk must be readable and must say what this run says.
    const onDisk = new Uint8Array(fs.readFileSync(binPath));
    const reread = await readExportFile(onDisk, PASSPHRASE);
    expect(reread.version).toBe('1.0');
    expect((reread.conversation as Record<string, unknown>).classification).toBe('cui');
  });
});

// ---------------------------------------------------------------------------
// P0-107 -- the marking, in every format
// ---------------------------------------------------------------------------

describe('P0-107: every export format carries the classification marking', () => {
  const conversation = (classification: string): ExportableConversation => ({
    id: CONV_ID,
    title: 'Pier Sixteen Loading Plan',
    model: 'gemma4:e4b',
    classification,
    created_at: '2026-08-01T10:00:00Z',
    updated_at: '2026-08-01T10:05:00Z',
    root_id: 'msg_root',
    messages: [
      {
        id: 'msg_root',
        parent_id: null,
        role: 'system',
        content: 'You are a helpful assistant.',
        created_at: '2026-08-01T10:00:00Z',
      },
      {
        id: 'msg_asst',
        parent_id: 'msg_root',
        role: 'assistant',
        content: '',
        created_at: '2026-08-01T10:02:00Z',
        metadata: { thinking: THINKING_TEXT },
      },
    ],
  });

  it.each([
    ['unclassified', 'UNCLASSIFIED'],
    ['cui', 'CUI'],
    ['confidential', 'CONFIDENTIAL'],
  ])('JSON carries %s', (stored, _banner) => {
    const json = JSON.parse(formatConversationAsJSON(conversation(stored)));
    expect(json.conversation.classification).toBe(stored);
  });

  it.each([
    ['cui', 'CUI'],
    ['confidential', 'CONFIDENTIAL'],
  ])('Markdown is banner-marked %s top and bottom', (stored, banner) => {
    const md = formatConversationAsMarkdown(conversation(stored));
    const lines = md.split('\n').filter((l) => l.trim() !== '');
    expect(lines[0]).toBe(banner);
    expect(lines[lines.length - 1]).toBe(banner);
    expect(md).toContain(`**Classification:** ${banner}`);
  });

  it('T6: Markdown omits UNCLASSIFIED banner and header line on public builds', () => {
    const md = formatConversationAsMarkdown(conversation('unclassified'));
    expect(md).not.toContain('UNCLASSIFIED');
    expect(md).not.toContain('**Classification:**');
    expect(md).toContain('# Pier Sixteen Loading Plan');
  });

  it('shows the marking on the dialog itself', () => {
    seedStore('cui');
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    expect(screen.getByTestId('export-classification-banner')).toHaveTextContent('CUI');
  });

  it('does not export an assistant turn whose reply lived in metadata.thinking as empty', () => {
    const json = JSON.parse(formatConversationAsJSON(conversation('cui')));
    const asst = json.conversation.messages[0].children[0];
    expect(asst.content.text).toBe(THINKING_TEXT);
    expect(asst.metadata.content_recovered_from).toBe('metadata.thinking');

    const md = formatConversationAsMarkdown(conversation('cui'));
    expect(md).toContain(THINKING_TEXT);
    expect(md).toContain('recovered from metadata.thinking');
  });
});

// ---------------------------------------------------------------------------
// NO FALLBACKS
// ---------------------------------------------------------------------------

describe('P0-107: an undeterminable classification fails loudly', () => {
  it('throws rather than defaulting to UNCLASSIFIED', () => {
    expect(() => classificationBanner(undefined)).toThrow(MissingClassificationError);
    expect(() => classificationBanner('')).toThrow(MissingClassificationError);
    expect(() => classificationBanner('probably fine')).toThrow(MissingClassificationError);
  });

  it('blocks the real dialog when the store has no classification', () => {
    seedStore(undefined);
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    expect(screen.getByTestId('export-download-button')).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(
      /no classification recorded/i,
    );
    expect(screen.queryByTestId('export-classification-banner')).toBeNull();
  });
});
