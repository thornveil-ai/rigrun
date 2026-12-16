// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-2020 — the one download RigRun performs for the user must go
 * through Chromium's network stack, so it is subject to the session's proxy.
 *
 * WHAT WAS MEASURED, so the reader can judge whether this file guards the right
 * thing. One Electron main process, one local proxy logging every transit, the
 * real compiled `setup:install-plan` and `setup:install-ollama` handlers driven
 * from a real webContents, two builds of the same tree:
 *
 *   | arm                                  | HEAD (`https`)     | this change      |
 *   |---|---|---|
 *   | plan, proxy pointed at a LIVE proxy  | `download`, and the proxy log was EMPTY | `download`, proxy log: CONNECT ollama.com / github.com / release-assets.githubusercontent.com |
 *   | plan, proxy pointed at a DEAD port   | `download`, sizeBytes 1569993232 | `unreachable`, sizeBytes null |
 *   | install, 9 MB then cancelled         | 0 bytes through the proxy | 9,880,550 bytes through the proxy |
 *
 * The middle row is the defect in one line: at HEAD the plan promises a 1.5 GB
 * download over a route the machine's policy forbids, and quotes a size to
 * prove it. That is not a slow download, it is a confident wrong answer.
 *
 * WHAT THIS FILE CANNOT SEE, stated rather than left to be discovered. It does
 * not drive a real proxy — that needs a live Electron process and is recorded
 * above instead. It asserts the two properties that a revert would have to
 * break: that the transport is issued on Chromium's stack on a session of its
 * own, and that redirects are still handed to the caller hop by hop so
 * `ipc/setup.ts` can keep refusing a non-https one.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';

// ---------------------------------------------------------------------------
// A minimal `electron` double. `net.request` records what it was asked for and
// hands back a fake ClientRequest whose events the test drives.
// ---------------------------------------------------------------------------
interface FakeRequest {
  listeners: Record<string, ((...args: unknown[]) => void) | undefined>;
  on(event: string, cb: (...args: unknown[]) => void): FakeRequest;
  end: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  followRedirect: ReturnType<typeof vi.fn>;
}

const state: {
  requests: Array<Record<string, unknown>>;
  lastRequest: FakeRequest | null;
  partitions: Array<{ name: string; options: unknown }>;
} = { requests: [], lastRequest: null, partitions: [] };

const SESSION_TOKEN = { iAmTheComponentDownloadSession: true };

vi.mock('electron', () => ({
  net: {
    request: vi.fn((options: Record<string, unknown>) => {
      state.requests.push(options);
      const req: FakeRequest = {
        listeners: {},
        on(event, cb) {
          this.listeners[event] = cb;
          return this;
        },
        end: vi.fn(),
        abort: vi.fn(),
        followRedirect: vi.fn(),
      };
      state.lastRequest = req;
      return req;
    }),
  },
  session: {
    fromPartition: vi.fn((name: string, options: unknown) => {
      state.partitions.push({ name, options });
      return SESSION_TOKEN;
    }),
  },
}));

import {
  componentRequestUrl,
  componentGet,
  componentDownloadSession,
  COMPONENT_DOWNLOAD_PARTITION,
  __resetComponentDownloadSessionForTests,
} from '../component-net';

beforeEach(() => {
  state.requests.length = 0;
  state.partitions.length = 0;
  state.lastRequest = null;
  __resetComponentDownloadSessionForTests();
});

afterEach(() => {
  __resetComponentDownloadSessionForTests();
});

describe('P0-2020: the installer transport is Chromium, on its own session', () => {
  it('issues on a named partition that is NOT the default session', () => {
    componentRequestUrl('https://ollama.com/download/OllamaSetup.exe', { method: 'HEAD' }, () => {});

    expect(state.partitions).toHaveLength(1);
    expect(state.partitions[0].name).toBe(COMPONENT_DOWNLOAD_PARTITION);
    // Not `session.defaultSession`. cert-pinning.ts installs its verify proc
    // there, and its pins describe the user's REMOTE RIGRUN BACKEND -- measured,
    // that proc is asked about ollama.com, github.com and
    // release-assets.githubusercontent.com for this transfer, so issuing here
    // would refuse the vendor CDN for every user who configured a pin.
    expect(state.requests[0].session).toBe(SESSION_TOKEN);
  });

  it('caches the session rather than creating one per request', () => {
    componentDownloadSession();
    componentDownloadSession();
    expect(state.partitions).toHaveLength(1);
  });

  it('does not let Chromium follow redirects for it', () => {
    componentRequestUrl('https://ollama.com/download/OllamaSetup.exe', { method: 'GET' }, () => {});
    // `ipc/setup.ts` refuses a hop that is not https and caps the chain at
    // MAX_REDIRECTS. Both checks need the hops to be visible, and they are only
    // visible under 'manual'.
    expect(state.requests[0].redirect).toBe('manual');
  });

  it('hands a redirect to the caller as a 3xx carrying Location, and does NOT follow it', () => {
    const seen: Array<{ statusCode: number; location: string | undefined }> = [];
    componentGet('https://ollama.com/download/OllamaSetup.exe', (res) => {
      seen.push({ statusCode: res.statusCode, location: res.headers.location });
    });

    state.lastRequest?.listeners.redirect?.(307, 'GET', 'https://github.com/ollama/x.exe');

    expect(seen).toEqual([{ statusCode: 307, location: 'https://github.com/ollama/x.exe' }]);
    expect(state.lastRequest?.followRedirect).not.toHaveBeenCalled();
  });

  it('normalises an array-valued header to the single string the caller reads', () => {
    let got: Record<string, string | undefined> | null = null;
    componentRequestUrl('https://ollama.com/x', { method: 'HEAD' }, (res) => {
      got = res.headers;
    });

    state.lastRequest?.listeners.response?.({
      statusCode: 200,
      // Electron types these as `string | string[]`; Node's `https` gave a bare
      // string, and `probeInstallerSize` does `typeof raw === 'string'`. An
      // array here would silently become "the server did not say".
      headers: { 'Content-Length': ['1569993232'] },
      on: () => undefined,
      resume: () => undefined,
    });

    expect(got).not.toBeNull();
    expect((got as unknown as Record<string, string>)['content-length']).toBe('1569993232');
  });

  it('reports a transport error once, and stays quiet after an outcome was delivered', () => {
    const errors: Error[] = [];
    let responses = 0;
    const handle = componentRequestUrl('https://ollama.com/x', { method: 'HEAD' }, () => {
      responses += 1;
    });
    handle.on('error', (e) => errors.push(e));

    state.lastRequest?.listeners.response?.({
      statusCode: 200,
      headers: {},
      on: () => undefined,
      resume: () => undefined,
    });
    // Aborting a settled request raises ERR_ABORTED. Reporting that as a
    // network failure would turn a delivered 200 into "nothing answered".
    state.lastRequest?.listeners.error?.(new Error('net::ERR_ABORTED'));

    expect(responses).toBe(1);
    expect(errors).toEqual([]);
  });

  it('fires the caller timeout and aborts, exactly as `req.setTimeout` did', () => {
    vi.useFakeTimers();
    try {
      let timedOut = false;
      const handle = componentRequestUrl('https://ollama.com/x', { method: 'HEAD' }, () => {});
      handle.setTimeout(15_000, () => { timedOut = true; });
      vi.advanceTimersByTime(15_001);
      expect(timedOut).toBe(true);
      expect(state.lastRequest?.abort).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('P0-2020: the call sites moved with it', () => {
  /**
   * A source assertion, and it is labelled as one. It cannot tell you the
   * download works; what it CAN tell you is that the file went back to a
   * transport that bypasses the session, which is the revert this row exists to
   * prevent and which every behavioural test above would still pass.
   */
  it('ipc/setup.ts does not import Node http or https', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'ipc', 'setup.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+'node:https?'/);
    expect(src).not.toMatch(/^import\s+https?\s+from\s+'https?'/m);
    expect(src).not.toMatch(/\bhttps\.(get|request)\(/);
    expect(src).toContain("from '../component-net'");
  });
});
