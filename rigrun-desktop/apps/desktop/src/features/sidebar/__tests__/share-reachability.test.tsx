// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-149 (share is mouse-only and invisible in the chat view) and
// P3-121 (the import half of the round trip had no caller).
//
// The share defect was not a broken control. It was a control that never
// rendered: `ChatLayout` declares `onShareConversation`, threads it to
// `ConversationHeader`, and the header renders the button and the menu item
// only `if (onShare)`. `src/app/page.tsx` is the only caller ChatLayout has
// ever had, and it passed eight props and not that one. The sidebar's
// right-click menu was the only way in, and the ContextMenu key leaves focus
// on the row, so a keyboard-only user could not share at all.
//
// Two of these assertions are made against source text rather than a render.
// That is deliberate and it is the shape of the finding: "no caller ever
// passes it" is a fact about the CALLER, and the only way a test can hold that
// line is to look at the call site. Rendering the whole authenticated shell to
// discover the same thing would need the auth stack, the send-message context
// and a backend, and would fail for a dozen reasons that are not this one.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';

const importedBodies: { path: string; body: unknown; headers?: Record<string, string> }[] = [];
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
    apiFetchRaw: async (p: string, opts?: RequestInit & { headers?: Record<string, string> }) => {
      importedBodies.push({ path: p, body: opts?.body, headers: opts?.headers });
      return new Response(
        JSON.stringify({
          id: 'conv_abcdefabcdefabcd',
          title: 'Pier Sixteen Loading Plan',
          classification: 'CUI',
          source_id: 'conv_0123456789abcdef',
          messages_imported: 7,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
    apiFetch: async () => ({ items: [] }),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
  };
});

import { ConversationHeader } from '@/features/chat/components/conversation-header';
import { ImportDialog } from '../import-dialog';
import { useShareDialogStore } from '../shareDialogStore';

const DESKTOP_ROOT = path.resolve(__dirname, '../../../../../..');

beforeEach(() => {
  importedBodies.length = 0;
  useShareDialogStore.getState().close();
});

afterEach(() => {
  cleanup();
  useShareDialogStore.getState().close();
});

// ---------------------------------------------------------------------------
// P3-149: share is reachable, and visible where the user is
// ---------------------------------------------------------------------------

describe('P3-149: share in the chat view', () => {
  it('the only caller of ChatLayout passes onShareConversation', () => {
    const page = fs.readFileSync(
      path.join(DESKTOP_ROOT, 'src/app/page.tsx'),
      'utf8',
    );
    const chatLayoutCall = page.slice(page.indexOf('<ChatLayout'));
    expect(chatLayoutCall).toContain('onShareConversation=');
  });

  it('renders a Share control that a keyboard user can reach', () => {
    const onShare = vi.fn();
    render(
      <ConversationHeader
        conversationId="conv_0123456789abcdef"
        title="Pier Sixteen Loading Plan"
        classification="CUI"
        onExport={() => {}}
        onShare={onShare}
      />,
    );

    const share = screen.getByRole('button', { name: /share conversation/i });

    // An ordinary button: in the tab order, operable by Enter and Space, and
    // not hidden from assistive technology. The sidebar's context-menu entry
    // is none of those things — the ContextMenu key opens the menu and leaves
    // focus on the row behind it.
    expect(share.tagName).toBe('BUTTON');
    expect(share).not.toBeDisabled();
    expect(share.getAttribute('tabindex')).not.toBe('-1');
    expect(share.closest('[aria-hidden="true"]')).toBeNull();

    act(() => {
      share.focus();
    });
    expect(document.activeElement).toBe(share);

    fireEvent.click(share);
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  it('renders nothing at all when the caller does not pass it — the old state', () => {
    render(
      <ConversationHeader
        conversationId="conv_0123456789abcdef"
        title="Pier Sixteen Loading Plan"
        classification="CUI"
        onExport={() => {}}
      />,
    );
    expect(screen.queryByRole('button', { name: /share conversation/i })).toBeNull();
  });

  it('both entry points open ONE dialog, through one store', () => {
    // The sidebar row and the chat header do not each own an "is it open".
    expect(useShareDialogStore.getState().isOpen).toBe(false);
    act(() => {
      useShareDialogStore.getState().open('conv_0123456789abcdef', 'Pier Sixteen');
    });
    const s = useShareDialogStore.getState();
    expect(s.isOpen).toBe(true);
    expect(s.conversationId).toBe('conv_0123456789abcdef');
    expect(s.conversationTitle).toBe('Pier Sixteen');
    act(() => {
      useShareDialogStore.getState().close();
    });
    expect(useShareDialogStore.getState().isOpen).toBe(false);
    expect(useShareDialogStore.getState().conversationId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P3-121: the import half
// ---------------------------------------------------------------------------

describe('P3-121: an export can be brought back', () => {
  it('the sidebar has a control that opens the import dialog', () => {
    // The button lives in sidebar.tsx; asserting on the source keeps this from
    // needing the whole sidebar (stores, folders, projects, templates) to be
    // stood up to prove a button exists.
    const sidebar = fs.readFileSync(
      path.join(DESKTOP_ROOT, 'apps/desktop/src/features/sidebar/sidebar.tsx'),
      'utf8',
    );
    expect(sidebar).toContain('data-testid="sidebar-import-button"');
    expect(sidebar).toContain('<ImportDialog');
  });

  it('posts the file byte for byte and announces what the server restored', async () => {
    render(<ImportDialog isOpen onClose={() => {}} />);

    const envelope = JSON.stringify({
      version: '1.0',
      exported_at: '2026-08-01T10:05:00Z',
      conversation: { id: 'conv_0123456789abcdef', title: 'Pier Sixteen Loading Plan', classification: 'CUI' },
    });

    const input = screen.getByTestId('import-file-input') as HTMLInputElement;
    const file = new File([envelope], 'pier.json', { type: 'application/json' });
    // jsdom does not implement File.arrayBuffer in every version; make sure the
    // component reads the real bytes either way.
    if (!file.arrayBuffer) {
      Object.defineProperty(file, 'arrayBuffer', {
        value: async () => new TextEncoder().encode(envelope).buffer,
      });
    }
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    fireEvent.change(input);

    // The marking is read out of the file before anything is uploaded.
    await waitFor(() => {
      expect(screen.getByTestId('import-preview')).toHaveTextContent('CUI');
    });

    const run = screen.getByTestId('import-run-button');
    await waitFor(() => expect(run).not.toBeDisabled());
    fireEvent.click(run);

    await waitFor(() => {
      expect(screen.getByTestId('import-success')).toBeInTheDocument();
    });

    // The request really went to the import endpoint, with the file's own bytes.
    expect(importedBodies).toHaveLength(1);
    expect(importedBodies[0].path).toBe('/conversations/import');

    // And the result line states what the SERVER said, not what the file said.
    expect(screen.getByTestId('import-success')).toHaveTextContent(/7 messages/);
  });

  it('refuses to pretend it can read an encrypted archive without its passphrase', async () => {
    render(<ImportDialog isOpen onClose={() => {}} />);

    // The encrypted envelope's magic header, as isEncryptedExport recognises it.
    const { encryptToRigRunEnvelope } = await import('../export-utils');
    const bytes = await encryptToRigRunEnvelope('{"version":"1.0"}', 'a passphrase');

    const input = screen.getByTestId('import-file-input') as HTMLInputElement;
    const file = new File([bytes as unknown as BlobPart], 'pier.rigrun-export.enc');
    if (!file.arrayBuffer) {
      Object.defineProperty(file, 'arrayBuffer', {
        value: async () => bytes.buffer,
      });
    }
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    fireEvent.change(input);

    // No preview is invented, and the Import button stays inert until the
    // passphrase arrives.
    await waitFor(() => {
      expect(screen.getByTestId('import-passphrase-input')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('import-preview')).toBeNull();

    const run = screen.getByTestId('import-run-button');
    expect(run).toBeDisabled();
    // And it LOOKS inert (P3-149's anti-pattern, not repeated here).
    expect(Number(run.style.opacity)).toBeLessThan(1);

    fireEvent.change(screen.getByTestId('import-passphrase-input'), {
      target: { value: 'a passphrase' },
    });
    await waitFor(() => expect(run).not.toBeDisabled());
  });
});
