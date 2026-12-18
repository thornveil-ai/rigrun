// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-160 -- the main-process half of "export writes nothing and
 * reports success".
 *
 * The renderer half is apps/desktop/src/features/sidebar/__tests__/
 * p0-160-export-writes-a-file.test.tsx. This file drives the REGISTERED
 * `file:saveFile` handler -- not the helpers underneath it -- and writes to a
 * REAL temporary directory, because the whole failure mode being fixed is a
 * save path that reported success without a file at the end of it. An assertion
 * that the handler "returned written" without reading the bytes back off disk
 * would reproduce the defect in the test.
 *
 * `file:savePdf`, which this replaces, returned `Promise<string | null>` and
 * said "null" about both a cancelled dialog and a failed write. It also had
 * zero renderer callers for its entire life while window.ts cited it as the
 * reason no download handling was needed.
 *
 * FALSIFICATION. Collapsing the outcome back to a nullable path fails every
 * `status` assertion. Removing the basename reduction in
 * safeSuggestedFilename() fails the traversal cases. Returning `written`
 * without awaiting the write fails the read-back.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

type Handler = (event: unknown, ...args: never[]) => unknown;

const handlers = new Map<string, Handler>();

/** What the next showSaveDialog call answers. Set per test. */
let dialogAnswer: { canceled: boolean; filePath?: string } = { canceled: true };
/** Every options object the handler passed to showSaveDialog. */
let dialogOptions: { defaultPath?: string; filters?: { name: string; extensions: string[] }[] }[] = [];
/** When set, showSaveDialog throws it. */
let dialogThrows: Error | null = null;

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      handlers.set(channel, fn);
    },
  },
  BrowserWindow: {
    fromWebContents: (wc: unknown) => (wc === 'trusted-wc' ? { id: 1 } : null),
  },
  dialog: {
    showSaveDialog: async (
      _win: unknown,
      options: { defaultPath?: string; filters?: { name: string; extensions: string[] }[] },
    ) => {
      dialogOptions.push(options);
      if (dialogThrows) throw dialogThrows;
      return dialogAnswer;
    },
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
  app: {
    getPath: (name: string) => path.join(tmpdir(), 'rigrun-test-' + name),
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The sender check is a separate control with its own test (security.test.ts).
vi.mock('../ipc/security', () => ({ assertTrustedSender: () => {} }));

import { registerFileHandlers, safeSuggestedFilename, filtersForFilename } from '../ipc/file';

const EVENT = { sender: 'trusted-wc' };

type Outcome =
  | { status: 'written'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string };

let scratch = '';

function callSaveFile(filename: string, data: Uint8Array): Promise<Outcome> {
  const handler = handlers.get('file:saveFile');
  if (!handler) throw new Error('file:saveFile was never registered');
  return (handler as (e: unknown, f: string, d: Uint8Array) => Promise<Outcome>)(
    EVENT,
    filename,
    data,
  );
}

beforeEach(() => {
  handlers.clear();
  dialogOptions = [];
  dialogThrows = null;
  dialogAnswer = { canceled: true };
  scratch = mkdtempSync(path.join(tmpdir(), 'p0160-'));
  registerFileHandlers();
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe('P0-160: file:saveFile exists and writes an actual file', () => {
  it('is registered at all -- the channel the renderer now depends on', () => {
    expect(handlers.has('file:saveFile')).toBe(true);
  });

  it('the dead file:savePdf channel is gone, not left beside it', () => {
    // Two channels doing the same job is how the first one ended up with no
    // callers while the formats that needed it were never wired at all.
    expect(handlers.has('file:savePdf')).toBe(false);
  });

  it('writes the bytes to the chosen path and reports that path back', async () => {
    const target = path.join(scratch, 'transcript.json');
    dialogAnswer = { canceled: false, filePath: target };

    const payload = JSON.stringify({ version: '1.0', title: 'Pier Sixteen' });
    const outcome = await callSaveFile('transcript.json', new TextEncoder().encode(payload));

    expect(outcome).toEqual({ status: 'written', path: target });
    // READ IT BACK. "The handler returned written" is not the claim.
    expect(readFileSync(target, 'utf8')).toBe(payload);
    expect(JSON.parse(readFileSync(target, 'utf8')).title).toBe('Pier Sixteen');
  });

  it('writes binary intact -- a PDF still starts with %PDF- after the round trip', async () => {
    const target = path.join(scratch, 'transcript.pdf');
    dialogAnswer = { canceled: false, filePath: target };

    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0xff, 0xfe]);
    const outcome = await callSaveFile('transcript.pdf', bytes);

    expect(outcome.status).toBe('written');
    const back = new Uint8Array(readFileSync(target));
    expect(Array.from(back)).toEqual(Array.from(bytes));
  });
});

describe('P0-160: cancelled, failed and written are three different answers', () => {
  it('a dismissed dialog is cancelled -- not a success and not an error', async () => {
    dialogAnswer = { canceled: true };
    const outcome = await callSaveFile('transcript.json', new Uint8Array([1, 2, 3]));
    expect(outcome).toEqual({ status: 'cancelled' });
  });

  it('a dialog that answers with no path is also cancelled, not a silent write', async () => {
    dialogAnswer = { canceled: false, filePath: undefined };
    const outcome = await callSaveFile('transcript.json', new Uint8Array([1, 2, 3]));
    expect(outcome).toEqual({ status: 'cancelled' });
  });

  it('a write that cannot happen is failed, and carries the reason', async () => {
    // A directory that does not exist. The old handler let this reject out of
    // the ipcMain.handle callback, where the renderer saw a generic
    // "Error invoking remote method" with the cause stripped.
    dialogAnswer = { canceled: false, filePath: path.join(scratch, 'nope', 'deep', 'x.json') };
    const outcome = await callSaveFile('x.json', new Uint8Array([1]));

    expect(outcome.status).toBe('failed');
    expect((outcome as { reason: string }).reason).toMatch(/ENOENT/);
  });

  it('a dialog that throws is failed, and does not take the handler down', async () => {
    dialogThrows = new Error('no display available');
    const outcome = await callSaveFile('x.json', new Uint8Array([1]));
    expect(outcome).toEqual({ status: 'failed', reason: 'no display available' });
  });

  it('a request with no window attached is failed, not a quiet null', async () => {
    const handler = handlers.get('file:saveFile')!;
    const outcome = (await (handler as (e: unknown, f: string, d: Uint8Array) => Promise<Outcome>)(
      { sender: 'some-other-wc' },
      'x.json',
      new Uint8Array([1]),
    )) as Outcome;
    expect(outcome.status).toBe('failed');
  });

  it('bytes that are not bytes are failed, not written as an empty file', async () => {
    dialogAnswer = { canceled: false, filePath: path.join(scratch, 'x.json') };
    const outcome = (await callSaveFile('x.json', undefined as unknown as Uint8Array)) as Outcome;
    expect(outcome.status).toBe('failed');
  });
});

describe('P0-160: the suggested filename is a suggestion, not a destination', () => {
  it('reduces a traversal attempt to its basename before it reaches the dialog', () => {
    expect(safeSuggestedFilename('../../.ssh/authorized_keys')).toBe('authorized_keys');
    expect(safeSuggestedFilename('..\\..\\Windows\\System32\\drivers\\etc\\hosts')).toBe('hosts');
    expect(safeSuggestedFilename('C:\\Users\\Jesse\\secret.json')).toBe('secret.json');
    expect(safeSuggestedFilename('/etc/passwd')).toBe('passwd');
  });

  it('refuses names that are nothing but a path, or that carry control bytes', () => {
    expect(safeSuggestedFilename('..')).toBeNull();
    expect(safeSuggestedFilename('/')).toBeNull();
    expect(safeSuggestedFilename('')).toBeNull();
    expect(safeSuggestedFilename('a\u0000b.json')).toBeNull();
    expect(safeSuggestedFilename('re:port.json')).toBeNull();
    expect(safeSuggestedFilename(42 as unknown as string)).toBeNull();
  });

  it('the handler uses the reduced name, so the dialog never opens somewhere else', async () => {
    const target = path.join(scratch, 'chosen.json');
    dialogAnswer = { canceled: false, filePath: target };
    await callSaveFile('../../../evil.json', new Uint8Array([1]));

    expect(dialogOptions).toHaveLength(1);
    // P0-1201 gave `defaultPath` a real directory, so the assertion is now
    // "the BASENAME is the reduced one and nothing above it survived", which is
    // the property this case was always about. `path.basename` rather than a
    // literal, so the directory the ladder picked is not restated here; where
    // the dialog opens is p0-1201-save-dialog-opens-somewhere-real.test.ts.
    expect(path.basename(dialogOptions[0].defaultPath ?? '')).toBe('evil.json');
    expect(dialogOptions[0].defaultPath).not.toContain('..');
  });

  it('an unusable name is refused before a dialog is even shown', async () => {
    const outcome = await callSaveFile('..', new Uint8Array([1]));
    expect(outcome.status).toBe('failed');
    expect(dialogOptions).toHaveLength(0);
  });

  it('filters follow the extension, so the dialog is not PDF-shaped for every format', () => {
    expect(filtersForFilename('a.json')[0].extensions).toEqual(['json']);
    expect(filtersForFilename('a.md')[0].extensions).toEqual(['md']);
    expect(filtersForFilename('a.pdf')[0].extensions).toEqual(['pdf']);
    expect(filtersForFilename('a.rigrun-export.enc')[0].extensions).toEqual(['enc']);
    // Unknown extension still offers a working dialog rather than an empty one.
    expect(filtersForFilename('a.wat')).toEqual([{ name: 'All Files', extensions: ['*'] }]);
  });
});

describe('P0-160: the round trip a user actually performs', () => {
  it('exports a JSON transcript, then OPENS THE FILE and reads the conversation back', async () => {
    const downloads = path.join(scratch, 'Downloads');
    mkdirSync(downloads);
    const target = path.join(downloads, 'pier_sixteen_loading_plan.json');
    dialogAnswer = { canceled: false, filePath: target };

    const envelope = {
      version: '1.0',
      exported_at: '2026-08-01T10:05:00Z',
      conversation: {
        id: 'conv_0123456789abcdef',
        title: 'Pier Sixteen Loading Plan',
        classification: 'unclassified',
        messages: [{ id: 'msg_root', role: 'user', content: 'what is on pier sixteen' }],
      },
    };

    const outcome = await callSaveFile(
      'pier_sixteen_loading_plan.json',
      new TextEncoder().encode(JSON.stringify(envelope, null, 2)),
    );
    expect(outcome).toEqual({ status: 'written', path: target });

    const reopened = JSON.parse(readFileSync(target, 'utf8'));
    expect(reopened.conversation.title).toBe('Pier Sixteen Loading Plan');
    expect(reopened.conversation.classification).toBe('unclassified');
    expect(reopened.conversation.messages[0].content).toBe('what is on pier sixteen');
  });
});
