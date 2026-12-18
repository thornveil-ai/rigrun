// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-121, P3-149, P3-150.
//
// P3-121: there were two export dialogs three inches apart and they were
// different products. The chat header's formatted server-side, offered two
// formats, encrypted optionally at any classification and did not round-trip;
// the sidebar's formats in the renderer, shows the marking, encrypts when the
// marking demands it, is audited before it writes, and IS restorable. These
// tests drive the CHAT header's dialog and assert it now behaves as the
// sidebar's — because it IS the sidebar's.
//
// P3-149: bulk export exported nothing. Three selected, `ids[0]` taken, never
// activated, dialog inert, Download disabled at `opacity: 1` on the full accent
// background. Here three are selected and three files come out, and the
// disabled control is asserted to LOOK disabled.
//
// P3-150: no export outcome was ever announced. A MutationObserver over every
// aria-live and role=status region through a successful export recorded zero
// mutations. Asserted here with a MutationObserver, the same instrument.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';

// The audit gate (P0-103) runs before a byte is written and refuses the export
// if it fails, so it has to answer here or nothing downloads at all. Both the
// record endpoint and the conversation reads the bulk dialog performs go
// through this mock, and the calls are asserted so the gate stays proven.
const auditedExports: { path: string; body: Record<string, unknown> | undefined }[] = [];
const CONVERSATIONS: Record<string, unknown> = {};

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
    apiFetch: async (p: string) => {
      const m = /\/conversations\/([^/?]+)$/.exec(p);
      if (m && CONVERSATIONS[m[1]]) return CONVERSATIONS[m[1]];
      return {};
    },
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
  };
});

// The chat header's dialog. The whole point of P3-121 is that this import and
// the sidebar's resolve to one component.
import { ExportDialog as ChatExportDialog } from '@/features/chat/components/ExportDialog';
import { ExportDialog as SidebarExportDialog } from '../export-dialog';
import { BulkExportDialog } from '../bulk-export-dialog';
import { useConversationStore } from '@/stores/conversationStore';
import type { Conversation, Message } from '@rigrun/chat-engine';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function conversation(id: string, title: string, classification: string) {
  return {
    id,
    user_id: 'user_alice',
    title,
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
    message_count: 2,
    total_tokens: 64,
    total_cost: 0.001,
    root_id: `${id}_root`,
    active_path: [`${id}_root`, `${id}_user`],
  } as unknown as Conversation;
}

function messages(id: string): Message[] {
  return [
    {
      id: `${id}_root`,
      conversation_id: id,
      parent_id: null,
      active_child_id: `${id}_user`,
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
      id: `${id}_user`,
      conversation_id: id,
      parent_id: `${id}_root`,
      active_child_id: null,
      role: 'user',
      content: { type: 'text', text: `Question in ${id}` },
      model: null,
      tier: null,
      tokens_input: 4,
      tokens_output: null,
      cost: null,
      created_at: '2026-08-01T10:01:00Z',
      edited_at: null,
      status: 'delivered',
      metadata: null,
    },
  ] as unknown as Message[];
}

// ---------------------------------------------------------------------------
// Download capture (jsdom has no URL.createObjectURL).
// ---------------------------------------------------------------------------

let captured: { blob: Blob; filename: string }[] = [];

beforeEach(() => {
  captured = [];
  auditedExports.length = 0;
  for (const k of Object.keys(CONVERSATIONS)) delete CONVERSATIONS[k];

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
    activeConversation: null,
    activeConversationId: null,
    messages: [],
  });
});

// ---------------------------------------------------------------------------
// P3-121: one export experience
// ---------------------------------------------------------------------------

describe('P3-121: the chat header and the sidebar open the same export dialog', () => {
  it('is literally one component, not two that happen to agree', () => {
    // The old chat dialog was a separate 349-line implementation with its own
    // hook, its own formats and its own filenames. Reverting this makes these
    // two different function objects again.
    expect(ChatExportDialog).toBe(SidebarExportDialog);
  });

  it('the chat header offers the marking and the passphrase BEFORE the click (P3-150)', async () => {
    const conv = conversation('conv_00000000000000c1', 'CUI thread', 'cui');
    useConversationStore.setState({
      activeConversation: conv,
      activeConversationId: conv.id,
      messages: messages(conv.id),
    });

    render(
      <ChatExportDialog conversationId={conv.id} isOpen onClose={() => {}} />,
    );

    // The marking is on the dialog. The chat dialog never showed one.
    expect(screen.getByTestId('export-classification-banner')).toHaveTextContent(/CUI/i);

    // The passphrase fields are on screen with nothing clicked. The chat
    // dialog waited until Export was pressed and then said "Encryption is
    // required for exporting classified content. Please provide a passphrase."
    // with no passphrase field anywhere.
    expect(screen.getByTestId('export-passphrase-input')).toBeInTheDocument();
    expect(screen.getByTestId('export-passphrase-confirm-input')).toBeInTheDocument();

    // And the format is pinned to the restorable archive (P0-101), which the
    // chat dialog did not do either.
    expect(screen.getByTestId('export-tab-md')).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// P3-150: a completed export is announced
// ---------------------------------------------------------------------------

describe('P3-150: a completed export is announced', () => {
  it('mutates a live region on success — measured the way the finding was', async () => {
    const conv = conversation('conv_00000000000000d1', 'Unclassified thread', 'unclassified');
    useConversationStore.setState({
      activeConversation: conv,
      activeConversationId: conv.id,
      messages: messages(conv.id),
    });

    render(<SidebarExportDialog conversationId={conv.id} isOpen onClose={() => {}} />);

    // The same instrument the audit used: watch every aria-live / role=status
    // region in the document and count mutations through a successful export.
    const liveRegions = Array.from(
      document.querySelectorAll('[aria-live], [role="status"]'),
    );
    expect(liveRegions.length).toBeGreaterThan(0);

    let mutations = 0;
    const observer = new MutationObserver((records) => {
      mutations += records.length;
    });
    for (const region of liveRegions) {
      observer.observe(region, { childList: true, subtree: true, characterData: true });
    }

    fireEvent.click(screen.getByTestId('export-download-button'));

    await waitFor(() => {
      expect(captured.length).toBe(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId('export-success')).toBeInTheDocument();
    });

    // Let the observer drain.
    await act(async () => {
      await Promise.resolve();
    });
    observer.disconnect();

    expect(mutations).toBeGreaterThan(0);

    // And the announcement is inside a region assistive technology watches.
    const status = screen.getByTestId('export-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toContainElement(screen.getByTestId('export-success'));
  });
});

// ---------------------------------------------------------------------------
// P3-149: bulk export
// ---------------------------------------------------------------------------

describe('P3-149: bulk export exports the selection', () => {
  const IDS = [
    'conv_1111111111111111',
    'conv_2222222222222222',
    'conv_3333333333333333',
  ];

  function seedThree() {
    IDS.forEach((id, i) => {
      CONVERSATIONS[id] = {
        ...conversation(id, `Thread ${i + 1}`, 'unclassified'),
        messages: messages(id),
      };
    });
  }

  it('writes one file per selected conversation', async () => {
    seedThree();
    render(<BulkExportDialog isOpen conversationIds={IDS} onClose={() => {}} />);

    // The dialog names the whole selection, not the first of it. The old path
    // opened a dialog titled "Export Conversation", singular.
    await screen.findByText(/Export 3 conversations/i);

    // Every selected conversation is listed and cleared for export.
    await waitFor(() => {
      for (const id of IDS) {
        expect(screen.getByTestId(`bulk-export-row-${id}`)).toBeInTheDocument();
      }
    });

    const run = screen.getByTestId('bulk-export-run-button');
    await waitFor(() => expect(run).not.toBeDisabled());
    fireEvent.click(run);

    await waitFor(() => {
      expect(captured.length).toBe(3);
    });

    // Three DIFFERENT conversations, not the first one three times.
    const bodies = await Promise.all(captured.map((c) => c.blob.text()));
    for (const id of IDS) {
      expect(bodies.some((b) => b.includes(id))).toBe(true);
    }

    // And each was entered into the audit chain before it was written.
    const records = auditedExports.filter((r) => r.path.includes('/export/record'));
    expect(records.length).toBe(3);

    // The outcome is announced.
    await screen.findByTestId('bulk-export-summary');
  });

  it('refuses a SECRET conversation by name and still exports the rest', async () => {
    seedThree();
    CONVERSATIONS[IDS[1]] = {
      ...conversation(IDS[1], 'Secret thread', 'secret'),
      messages: messages(IDS[1]),
    };

    render(<BulkExportDialog isOpen conversationIds={IDS} onClose={() => {}} />);

    await waitFor(() => {
      expect(screen.getByTestId(`bulk-export-state-${IDS[1]}`)).toHaveTextContent(/refused/i);
    });

    const run = screen.getByTestId('bulk-export-run-button');
    await waitFor(() => expect(run).not.toBeDisabled());
    fireEvent.click(run);

    await waitFor(() => expect(captured.length).toBe(2));
    const bodies = await Promise.all(captured.map((c) => c.blob.text()));
    expect(bodies.some((b) => b.includes(IDS[1]))).toBe(false);
  });

  it('a disabled primary action LOOKS disabled', async () => {
    // A CUI conversation requires a passphrase, so the button starts disabled
    // with the form on screen — the exact state the audit measured as
    // `disabled: true` with `opacity: 1` and the full accent background.
    CONVERSATIONS[IDS[0]] = {
      ...conversation(IDS[0], 'CUI thread', 'cui'),
      messages: messages(IDS[0]),
    };

    render(<BulkExportDialog isOpen conversationIds={[IDS[0]]} onClose={() => {}} />);

    const run = await screen.findByTestId('bulk-export-run-button');
    await waitFor(() => expect(run).toBeDisabled());

    expect(run.style.opacity).not.toBe('1');
    expect(run.style.backgroundColor).not.toBe('var(--c-accent)');
    expect(Number(run.style.opacity)).toBeLessThan(1);
  });
});
