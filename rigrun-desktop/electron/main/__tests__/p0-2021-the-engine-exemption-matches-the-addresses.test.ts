// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-2021 — `net-fetch.ts` EXEMPTED THE OLLAMA MANAGER ON A PREMISE
 * [[P0-213]] RETIRED.
 *
 * The exemption read: *"Loopback callers (the Ollama manager, the local-port
 * probe) are deliberately left on global fetch: they are plain http to
 * 127.0.0.1, no TLS is involved."* It was true when written. P0-213 then made
 * `getEngineEndpoint()` FOLLOW THE ROUTER, and `toEndpoint()` explicitly
 * accepts `https:` — so the resolved engine can be a remote HTTPS host on
 * three paths (`router-adopted`, `router-configured`, `OLLAMA_HOST`), reached
 * by undici's global fetch with no verify proc, no OS trust store and no
 * session proxy, while the comment said no TLS was involved.
 *
 * The row's acceptance is *"the stated exemption matches the addresses the
 * code can actually resolve"*, and it offered two ways: fix the comment or fix
 * the callers. Both were done — the callers choose per call from the endpoint
 * they resolved, and the comment now describes that.
 *
 * `engineFetch` is driven directly rather than through `isOllamaRunning()`,
 * because the thing under test is the CHOICE, and a test that asserts a
 * response tells you nothing about which stack produced it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// `vi.mock` is hoisted above every top-level binding, so the spy is built
// inside the factory and read back through the module afterwards.
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn(), whenReady: vi.fn() },
  net: { fetch: vi.fn(async () => new Response('{}', { status: 200 })) },
  session: { defaultSession: { setCertificateVerifyProc: vi.fn() } },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));
vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { net } from 'electron';
import { engineFetch, setRouterChatBackend } from '../ollama-manager';

const netFetch = vi.mocked(net.fetch);

const HERE = __dirname;

describe('P0-2021: the exemption matches the addresses the code can resolve', () => {
  beforeEach(() => {
    netFetch.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    delete process.env.OLLAMA_HOST;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setRouterChatBackend(null);
    delete process.env.OLLAMA_HOST;
  });

  it('keeps a loopback engine on global fetch, which is what the exemption was right about', async () => {
    setRouterChatBackend({ state: 'adopted', baseUrl: 'http://127.0.0.1:11434' });
    await engineFetch('http://127.0.0.1:11434/api/tags');
    expect(netFetch, 'a loopback call went through Chromium for no gain').not.toHaveBeenCalled();
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });

  it('sends a router-adopted HTTPS engine through the session, not past it', async () => {
    setRouterChatBackend({ state: 'adopted', baseUrl: 'https://models.example.test' });
    await engineFetch('https://models.example.test/api/tags');
    expect(
      netFetch,
      'a remote https engine was reached with undici: no verify proc, no OS trust store, no proxy',
    ).toHaveBeenCalledOnce();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('covers /api/pull, which is the other multi-gigabyte download', async () => {
    process.env.OLLAMA_HOST = 'https://models.example.test';
    setRouterChatBackend(null);
    await engineFetch('https://models.example.test/api/pull', { method: 'POST' });
    expect(netFetch).toHaveBeenCalledOnce();
  });

  it('no longer claims in net-fetch.ts that the Ollama manager is a loopback caller', () => {
    const src = fs.readFileSync(path.join(HERE, '..', 'net-fetch.ts'), 'utf8');
    expect(src).not.toMatch(/Loopback callers \(the Ollama manager/);
    expect(src).toContain('P0-2021');
    // And the three call sites are off the bare global.
    const mgr = fs.readFileSync(path.join(HERE, '..', 'ollama-manager.ts'), 'utf8');
    expect(mgr).not.toMatch(/await fetch\(`\$\{getEngineEndpoint\(\)\.url\}/);
    expect((mgr.match(/await engineFetch\(`\$\{getEngineEndpoint\(\)\.url\}/g) ?? []).length).toBe(3);
  });
});
