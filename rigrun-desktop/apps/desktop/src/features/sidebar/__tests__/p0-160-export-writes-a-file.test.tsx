// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-160 -- export wrote nothing in the packaged app and said it had
// ---------------------------------------------------------------------------
//
// Established by hand on the INSTALLED 0.2.0 artefact, not inferred:
//
//   * the packaged window loads from the custom `app://` scheme;
//   * `downloadBlob()` minted `blob:app://localhost/3b70b0c5-...`, appended an
//     `<a download>`, and clicked it;
//   * `a.click()` threw NOTHING and produced NO FILE;
//   * `will-download` never fired -- window.ts installed no handler and
//     recorded, as its reason, that "PDF downloads are handled via IPC
//     (file:savePdf)". `file:savePdf` had zero renderer callers. Every format
//     went through downloadBlob;
//   * Downloads, Desktop, Documents, the redirected profile, the install tree
//     and %TEMP% were all searched. Nothing.
//
// And the dialog auto-closed after 4s, which only happens on setSuccess(true).
//
// WHY THE SUITE DID NOT CATCH THIS, AND WHY THIS FILE IS BUILT THE WAY IT IS
//
// Every export test in this directory runs in jsdom on an `http:` origin with
// `URL.createObjectURL` stubbed and `HTMLAnchorElement.click` replaced by a
// recorder. In that environment the old code works perfectly. The bug lived
// entirely in the difference between the test environment and the shell, so a
// test that reproduces the test environment can never see it. The cases below
// therefore reproduce the SHELL: the `app:` origin, and the presence or absence
// of the `window.electron.file.saveFile` bridge.
//
// A jsdom test is still not sufficient and is not claimed to be. The
// round-trip -- export, then OPEN THE FILE -- was run against a real packaged
// build driven over CDP; see the agent report for that evidence. This file is
// the regression lock, not the proof of capability.
//
// FALSIFICATION. Restoring the old `downloadBlob` (void return, unconditional
// anchor click) fails "refuses on a custom-scheme page", "goes through the
// shell bridge", "hands the shell the real bytes" and every cancellation case.
// Changing the dialog back to `setSuccess(true)` after the await fails
// "a cancelled save is not announced as a success".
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
import {
  exportConversationLocally,
  saveBlob,
  ExportSaveError,
  ExportSaveUnsupportedError,
} from '../export-utils';
import type { ExportableConversation } from '../export-utils';
import { useConversationStore } from '@/stores/conversationStore';
import type { Conversation, Message } from '@rigrun/chat-engine';

const CONV_ID = 'conv_0123456789abcdef';
const TITLE = 'Pier Sixteen Loading Plan';

function conversationFixture(): ExportableConversation {
  return {
    id: CONV_ID,
    title: TITLE,
    model: 'gemma4:e4b',
    classification: 'unclassified',
    created_at: '2026-08-01T10:00:00Z',
    updated_at: '2026-08-01T10:05:00Z',
    root_id: 'msg_root',
    active_path: ['msg_root', 'msg_user'],
    total_tokens: 12,
    total_cost: 0,
    messages: [
      {
        id: 'msg_root',
        parent_id: null,
        active_child_id: 'msg_user',
        role: 'user',
        content: 'what is on pier sixteen',
        created_at: '2026-08-01T10:00:00Z',
      },
      {
        id: 'msg_user',
        parent_id: 'msg_root',
        active_child_id: null,
        role: 'assistant',
        content: 'a manifest and a photo',
        created_at: '2026-08-01T10:01:00Z',
      },
    ],
  } as unknown as ExportableConversation;
}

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

// --- what the product did, recorded ----------------------------------------

/** Every anchor-click download the renderer attempted. */
let clicked: { filename: string; blob: Blob }[] = [];
/** Every call that reached the (simulated) Electron save bridge. */
let bridgeCalls: { filename: string; bytes: Uint8Array }[] = [];
/** Every URL handed to fetch. Recorded, then answered 204 -- never :8787. */
let wire: string[] = [];

type ShellOutcome =
  | { status: 'written'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string };

/** What the fake shell answers. Set per test. */
let shellAnswer: ShellOutcome = { status: 'written', path: 'C:\\Users\\alice\\Desktop\\x.json' };

/**
 * Install (or remove) the preload bridge the packaged app exposes.
 *
 * The key is `rigrun`, and that is load-bearing: electron/preload/index.ts has
 * one `exposeInMainWorld` call and 'rigrun' is its name. A draft of the fix
 * read `globalThis.electron` (copied from artifactStore, which is itself dead
 * in the packaged app for this reason) and passed every case in this file while
 * resolving to undefined in the real shell. This helper is therefore written
 * against the key the preload actually publishes, not a key a test invented.
 */
function installShellBridge(present: boolean) {
  const g = globalThis as { rigrun?: unknown };
  if (!present) {
    delete g.rigrun;
    return;
  }
  g.rigrun = {
    file: {
      saveFile: (filename: string, bytes: Uint8Array): Promise<ShellOutcome> => {
        bridgeCalls.push({ filename, bytes });
        return Promise.resolve(shellAnswer);
      },
    },
  };
}

/** Pretend the page is the packaged renderer, served from the custom scheme. */
function onCustomScheme() {
  vi.stubGlobal('location', {
    protocol: 'app:',
    href: 'app://localhost/',
    origin: 'app://localhost',
  });
}

beforeEach(() => {
  clicked = [];
  bridgeCalls = [];
  wire = [];
  demoMode.value = false;
  shellAnswer = { status: 'written', path: 'C:\\Users\\alice\\Desktop\\x.json' };
  installShellBridge(false);

  // Recorded and answered 204. The audit gate (P0-103) must pass for the save
  // path to be reached at all; this is the ONLY stubbed success in the file and
  // it is not the thing under test.
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input);
    wire.push(url);
    // SAFETY: the owner may have a live backend on :8787. Never touch it.
    if (url.includes('8787')) {
      throw new Error('test tried to reach a live backend: ' + url);
    }
    void init;
    return Promise.resolve(new Response(null, { status: 204 }));
  });

  const objectUrls = new Map<string, Blob>();
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: (blob: Blob) => {
      const url = 'blob:p0160/' + objectUrls.size;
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
        if (blob) clicked.push({ filename: anchor.download, blob });
      };
    }
    return el;
  }) as typeof document.createElement);
});

afterEach(() => {
  cleanup();
  installShellBridge(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useConversationStore.setState({
    activeConversationId: null,
    activeConversation: null,
    messages: [],
  });
});

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

// ---------------------------------------------------------------------------

describe('P0-160: the packaged shell can no longer silently write nothing', () => {
  it('refuses on a custom-scheme page with no save bridge, instead of clicking a dead anchor', async () => {
    onCustomScheme();
    installShellBridge(false);

    await expect(saveBlob(new Blob(['{}']), 'x.json')).rejects.toBeInstanceOf(
      ExportSaveUnsupportedError,
    );

    // The exact shape of the old bug: an anchor was built and clicked and
    // nothing happened. Nothing may be clicked now.
    expect(clicked).toHaveLength(0);
  });

  it('names the origin in the refusal, so the next person is not left guessing', async () => {
    onCustomScheme();
    installShellBridge(false);
    await expect(saveBlob(new Blob(['{}']), 'x.json')).rejects.toThrow(/app:/);
  });

  it('exportConversationLocally propagates that refusal rather than returning', async () => {
    onCustomScheme();
    installShellBridge(false);

    await expect(exportConversationLocally(conversationFixture(), 'json')).rejects.toBeInstanceOf(
      ExportSaveUnsupportedError,
    );
    expect(clicked).toHaveLength(0);
    // The audit record is still made first -- the gate ordering is unchanged.
    expect(wire.filter((u) => u.includes('/export/record'))).toHaveLength(1);
  });
});

describe('P0-160: with the shell bridge, the bytes reach the main process', () => {
  beforeEach(() => {
    onCustomScheme();
    installShellBridge(true);
  });

  it('goes through the bridge and NOT through an anchor', async () => {
    const outcome = await exportConversationLocally(conversationFixture(), 'json');

    expect(outcome).toEqual({ status: 'written', path: 'C:\\Users\\alice\\Desktop\\x.json' });
    expect(bridgeCalls).toHaveLength(1);
    // The anchor path is what did nothing in the shell. It must not run here at
    // all -- not "as well as", not "as a fallback".
    expect(clicked).toHaveLength(0);
  });

  it('hands the shell the real bytes: they parse back as the export envelope', async () => {
    await exportConversationLocally(conversationFixture(), 'json');

    expect(bridgeCalls[0].filename).toBe('pier_sixteen_loading_plan.json');
    expect(bridgeCalls[0].bytes).toBeInstanceOf(Uint8Array);
    expect(bridgeCalls[0].bytes.length).toBeGreaterThan(0);

    // Round-trip, not a length check. A truncated or empty Uint8Array would
    // pass "bytes were sent" and fail here.
    const parsed = JSON.parse(decode(bridgeCalls[0].bytes));
    expect(parsed.version).toBe('1.0');
    expect(parsed.conversation.title).toBe(TITLE);
    expect(parsed.conversation.classification).toBe('unclassified');
    // Walk the message tree the envelope actually carries, so a file with the
    // right header and an empty body cannot pass.
    const texts: string[] = [];
    const walk = (nodes: { content?: unknown; children?: unknown }[]) => {
      for (const n of nodes ?? []) {
        texts.push(JSON.stringify(n.content));
        walk((n.children ?? []) as { content?: unknown; children?: unknown }[]);
      }
    };
    walk(parsed.conversation.messages);
    expect(texts.join(' ')).toContain('a manifest and a photo');
  });

  it('markdown goes the same way, and the file is the transcript', async () => {
    await exportConversationLocally(conversationFixture(), 'md');
    expect(bridgeCalls[0].filename).toBe('pier_sixteen_loading_plan.md');
    expect(decode(bridgeCalls[0].bytes)).toContain('a manifest and a photo');
    expect(clicked).toHaveLength(0);
  });

  it('pdf goes the same way, and the bytes are a PDF', async () => {
    await exportConversationLocally(conversationFixture(), 'pdf');
    expect(bridgeCalls[0].filename).toBe('pier_sixteen_loading_plan.pdf');
    expect(decode(bridgeCalls[0].bytes.slice(0, 5))).toBe('%PDF-');
    expect(clicked).toHaveLength(0);
  });

  it('the encrypted archive goes the same way, and starts with the v2 envelope tag', async () => {
    await exportConversationLocally(conversationFixture(), 'json', 'correct horse battery');
    expect(bridgeCalls[0].filename).toBe('pier_sixteen_loading_plan.rigrun-export.enc');
    expect(bridgeCalls[0].bytes[0]).toBe(0x02);
    expect(clicked).toHaveLength(0);
  });

  it('a cancelled save is reported as cancelled, not as a write', async () => {
    shellAnswer = { status: 'cancelled' };
    const outcome = await exportConversationLocally(conversationFixture(), 'json');
    expect(outcome).toEqual({ status: 'cancelled', path: null });
  });

  it('a failed save throws with the shell reason attached', async () => {
    shellAnswer = { status: 'failed', reason: 'EACCES: permission denied' };
    await expect(exportConversationLocally(conversationFixture(), 'json')).rejects.toBeInstanceOf(
      ExportSaveError,
    );
    await expect(exportConversationLocally(conversationFixture(), 'json')).rejects.toThrow(
      /EACCES/,
    );
  });

  it('a bridge that answers with nothing is a failure, not a success', async () => {
    (globalThis as { rigrun?: { file: { saveFile: unknown } } }).rigrun = {
      file: { saveFile: () => Promise.resolve(undefined) },
    };
    await expect(exportConversationLocally(conversationFixture(), 'json')).rejects.toBeInstanceOf(
      ExportSaveError,
    );
  });
});

describe('P0-160: the dialog reports the outcome it was given', () => {
  beforeEach(() => {
    onCustomScheme();
    installShellBridge(true);
    seedStore();
  });

  it('announces success ONLY on a write, and names the file the shell wrote', async () => {
    shellAnswer = { status: 'written', path: 'C:\\Users\\alice\\Desktop\\pier.json' };
    const onClose = vi.fn();
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('export-download-button'));

    const ok = await screen.findByTestId('export-success', {}, { timeout: 15_000 });
    // testid, not getByText: a previous effort's export assertion passed with
    // the feature deleted because getByText is case-insensitive and matched
    // JSON in the preview pane.
    expect(ok.textContent).toContain('C:\\Users\\alice\\Desktop\\pier.json');
    expect(screen.queryByTestId('export-cancelled')).toBeNull();
  });

  it('a cancelled save is NOT announced as a success and does NOT close the dialog', async () => {
    shellAnswer = { status: 'cancelled' };
    const onClose = vi.fn();
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('export-download-button'));

    await screen.findByTestId('export-cancelled', {}, { timeout: 15_000 });

    expect(screen.queryByTestId('export-success')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    // The 4s auto-close is the tell that the old code called setSuccess(true).
    // It must not be armed, so wait past it.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 4500));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId('export-success')).toBeNull();

    // And the button is live again: the next thing the user wants is another go.
    expect(screen.getByTestId('export-download-button')).not.toBeDisabled();
  });

  it('a failed save is an error, distinct from a cancellation', async () => {
    shellAnswer = { status: 'failed', reason: 'ENOSPC: no space left on device' };
    render(<ExportDialog isOpen conversationId={CONV_ID} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('export-download-button'));

    const alert = await screen.findByRole('alert', {}, { timeout: 15_000 });
    expect(alert.textContent ?? '').toMatch(/ENOSPC/);
    expect(screen.queryByTestId('export-success')).toBeNull();
    expect(screen.queryByTestId('export-cancelled')).toBeNull();
  });
});

describe('P0-160: browser mode is not regressed (P0-149 still holds)', () => {
  it('still downloads through the anchor when there is no bridge on an http origin', async () => {
    // jsdom serves an http: origin, which is the browser case.
    expect(location.protocol).toBe('http:');
    installShellBridge(false);

    const outcome = await exportConversationLocally(conversationFixture(), 'json');

    expect(clicked).toHaveLength(1);
    expect(clicked[0].filename).toBe('pier_sixteen_loading_plan.json');
    expect(bridgeCalls).toHaveLength(0);
    // The browser does not report where its download went, and this says so
    // rather than inventing a path.
    expect(outcome).toEqual({ status: 'written', path: null });
  });

  it('the demo build still refuses before any of this is reached', async () => {
    demoMode.value = true;
    await expect(exportConversationLocally(conversationFixture(), 'json')).rejects.toThrow(/demo/i);
    expect(clicked).toHaveLength(0);
    expect(bridgeCalls).toHaveLength(0);
    expect(wire).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------

describe('P0-160: the bridge key this code binds to is the one the preload publishes', () => {
  it('reads window.rigrun.file.saveFile -- a bridge under any other name is not found', async () => {
    onCustomScheme();

    // The near-miss that the packaged run caught: the bridge present under the
    // WRONG key must not be treated as present. If saveBlob went looking for
    // `globalThis.electron` again, this passes silently and the shipped app
    // writes nothing.
    (globalThis as { electron?: unknown }).electron = {
      file: { saveFile: () => Promise.resolve({ status: 'written', path: '/decoy' }) },
    };
    try {
      await expect(saveBlob(new Blob(['{}']), 'x.json')).rejects.toBeInstanceOf(
        ExportSaveUnsupportedError,
      );
    } finally {
      delete (globalThis as { electron?: unknown }).electron;
    }

    // And the right key IS found.
    installShellBridge(true);
    await expect(saveBlob(new Blob(['{}']), 'x.json')).resolves.toEqual({
      status: 'written',
      path: 'C:\\Users\\alice\\Desktop\\x.json',
    });
  });
});
