// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { tmpdir } from 'node:os';

type Handler = (event: unknown, ...args: never[]) => unknown;

const handlers = new Map<string, Handler>();
const openPathMock = vi.fn(async (_p: string) => '');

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
    showSaveDialog: async () => ({ canceled: true }),
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  },
  shell: { showItemInFolder: vi.fn(), openPath: (p: string) => openPathMock(p) },
  app: {
    getPath: (name: string) => path.join(tmpdir(), 'rigrun-test-' + name),
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../ipc/security', () => ({ assertTrustedSender: () => {} }));

import { registerFileHandlers } from '../ipc/file';

const EVENT = { sender: 'trusted-wc' };

describe('B36 — legal docs open from the install root only', () => {
  const prevResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;

  beforeEach(() => {
    handlers.clear();
    openPathMock.mockReset();
    openPathMock.mockResolvedValue('');
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath = path.join(
      tmpdir(),
      'rigrun-install',
      'resources',
    );
    registerFileHandlers();
  });

  afterEach(() => {
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath = prevResourcesPath;
  });

  it('opens only the three shipped files', async () => {
    const handler = handlers.get('file:openLegalDoc') as
      | ((e: unknown, name: unknown) => Promise<{ ok: boolean; error: string | null }>)
      | undefined;
    expect(handler, 'file:openLegalDoc handler must be registered').toBeDefined();

    const licenceRes = await handler!(EVENT, 'licence');
    expect(licenceRes).toEqual({ ok: true, error: null });
    expect(openPathMock).toHaveBeenCalledTimes(1);
    expect(openPathMock.mock.calls[0]?.[0]).toMatch(/LICENSE\.txt$/);

    const noticeRes = await handler!(EVENT, 'notice');
    expect(noticeRes).toEqual({ ok: true, error: null });
    expect(openPathMock).toHaveBeenCalledTimes(2);
    expect(openPathMock.mock.calls[1]?.[0]).toMatch(/NOTICE\.txt$/);

    const thirdPartyRes = await handler!(EVENT, 'thirdParty');
    expect(thirdPartyRes).toEqual({ ok: true, error: null });
    expect(openPathMock).toHaveBeenCalledTimes(3);
    expect(openPathMock.mock.calls[2]?.[0]).toMatch(/THIRD_PARTY_NOTICES\.txt$/);

    const bad = await handler!(EVENT, '../../x');
    expect(bad.ok).toBe(false);
    expect(openPathMock).toHaveBeenCalledTimes(3);
  });
});
