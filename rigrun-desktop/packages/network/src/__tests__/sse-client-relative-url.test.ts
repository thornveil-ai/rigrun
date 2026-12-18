// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-102 — a regression our own P0-61 fix caused.
//
// `SSEClient`'s constructor called `new URL(options.url)` with ONE argument.
// P0-61 made `getChatCompletionsBase()` return '' in browser mode (an absolute
// default had been silently connecting dev UIs to the developer's production
// backend), so `useStreamingChat` began building `/v1/chat/completions` -- and
// one-argument `new URL` throws on a path. Every streamed message in browser
// mode failed within three seconds with the raw DOMException string
// "Failed to construct URL: Invalid URL" beside an unactionable Retry, plain
// chat and research alike. Electron was unaffected because it keeps an absolute
// default, so the fix shipped for the dev-writes-to-production bug broke
// streaming for the one mode it was fixing. The auditor hit it before they
// could start work and had to pin `rigrun_backend_url` to proceed.
//
// SAFETY
// ------
// `fetch` is replaced with a recorder that THROWS. No stubbed success exists,
// so nothing here can rest on a fabricated answer, and no request can reach a
// live backend on :8787 (or anywhere else). The URL the client resolved is read
// off the recorder, which is the only way it is observed.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SSEClient } from '../sse-client';

let attempted: string[] = [];

function installThrowingFetch() {
  attempted = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      attempted.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      throw new Error('network blocked in tests');
    }),
  );
}

const noopEvents = { onEvent: () => {} };

beforeEach(() => { installThrowingFetch(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('SSEClient and a same-origin URL (P3-102)', () => {
  it('constructs from a RELATIVE url instead of throwing a DOMException', () => {
    // Exactly what useStreamingChat builds when getChatCompletionsBase() is ''.
    expect(
      () => new SSEClient({ url: '/v1/chat/completions', method: 'POST' }, noopEvents),
    ).not.toThrow();
  });

  it('sends the relative url, so the page origin decides where it goes', async () => {
    // The point of same-origin: the dev server's rewrites are authoritative
    // about the destination, which is the only arrangement in which
    // configuring the proxy means anything (P0-61).
    // maxReconnectAttempts: 0 so the throwing fetch fails once and `connect()`
    // resolves, rather than sleeping through the default five-attempt budget.
    const client = new SSEClient(
      { url: '/v1/chat/completions', method: 'POST', maxReconnectAttempts: 0 },
      { onEvent: () => {}, onError: () => {} },
    );
    await client.connect();
    client.disconnect();

    expect(attempted).toEqual(['/v1/chat/completions']);
  });

  it('still applies the F-32 protocol check to an absolute url', () => {
    // Resolving relative URLs must not have opened a hole: a plaintext http
    // URL to a public host is still refused, and the message still names it.
    expect(
      () => new SSEClient({ url: 'http://example.com/v1/chat/completions' }, noopEvents),
    ).toThrow(/Insecure SSE URL rejected/);
  });

  it('still permits https, localhost, Tailscale and private-network hosts', () => {
    for (const url of [
      'https://rigrun.example.org/v1/chat/completions',
      'http://localhost:8787/v1/chat/completions',
      'http://100.64.0.1:8787/v1/chat/completions',
      'http://192.168.1.20:8787/v1/chat/completions',
    ]) {
      expect(() => new SSEClient({ url }, noopEvents), url).not.toThrow();
    }
  });

  it('fails a relative url with a SENTENCE when there is no page to resolve against', () => {
    // SSR, a worker, a node runner. The URL genuinely cannot be resolved there,
    // and the whole complaint in P3-102 is that the user was shown a
    // DOMException naming nothing. The replacement names the URL and says what
    // to do.
    const realLocation = globalThis.location;
    delete (globalThis as { location?: unknown }).location;
    try {
      expect(() => new SSEClient({ url: '/v1/chat/completions' }, noopEvents)).toThrow(
        /SSE URL "\/v1\/chat\/completions" is relative and there is no page origin/,
      );
    } finally {
      Object.defineProperty(globalThis, 'location', {
        value: realLocation,
        configurable: true,
        writable: true,
      });
    }
  });
});
