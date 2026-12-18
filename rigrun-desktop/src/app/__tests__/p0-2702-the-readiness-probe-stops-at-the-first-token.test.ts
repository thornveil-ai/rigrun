// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2702 / P0-2760 -- the Ready step's probe is bounded, not budgeted.
//
// It used to post `stream: false, max_tokens: 1` and wait for the completion.
// `max_tokens` is ignored for a native-thinking model on purpose
// (`generation_options.go:47`), and `gemma4:e4b` -- the model this product
// recommends -- is one, so the wizard asked for one token and paid for a whole
// reasoning generation: 18.74 / 30.32 / 37.60 / 61.16 s for the same prompt
// against the same warm model. A 45 s deadline sits inside that spread, which
// is why widening the number was not a fix.
//
// THE SECOND TEST IS THE ONE THAT MATTERS. Its stream yields one chunk and
// then never yields again. An implementation that drains the response -- which
// is what waiting for the completion means -- cannot return from it, and the
// case fails on the runner's own timeout. A test that merely asserted
// `stream: true` in the request body would pass against a probe that still
// waited for the last token.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { probeChatAnswers } from '../onboarding';

const realFetch = globalThis.fetch;

type Captured = { url: string; body: Record<string, unknown> };
let captured: Captured | null = null;
let cancelled = 0;

/**
 * A response whose body yields `first`, then stalls forever. `cancel` is
 * counted, because "stopped generating" is the behaviour under test and a
 * probe that walks away without cancelling leaves the model running.
 */
function stallingStream(first: string): ReadableStream<Uint8Array> {
  let served = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!served) {
        served = true;
        controller.enqueue(new TextEncoder().encode(first));
        return;
      }
      return new Promise<void>(() => {
        /* never settles: the rest of the answer never arrives */
      });
    },
    cancel() {
      cancelled += 1;
    },
  });
}

function install(body: ReadableStream<Uint8Array> | null) {
  globalThis.fetch = vi.fn(async (url: unknown, init: unknown) => {
    const req = init as { body?: string };
    captured = {
      url: String(url),
      body: JSON.parse(req?.body ?? '{}') as Record<string, unknown>,
    };
    return { ok: true, status: 200, body } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe('P0-2702 the readiness probe stops at the first token', () => {
  beforeEach(() => {
    captured = null;
    cancelled = 0;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('asks for a STREAM, so max_tokens is honoured at all', async () => {
    install(stallingStream('data: {"choices":[{"delta":{"content":"p"}}]}\n\n'));
    await probeChatAnswers('http://127.0.0.1:65500', 'gemma4:e4b');

    expect(captured).not.toBeNull();
    expect(captured!.url).toContain('/v1/chat/completions');
    expect(
      captured!.body.stream,
      'stream:false makes max_tokens inert for exactly the model family the product recommends',
    ).toBe(true);
    expect(captured!.body.max_tokens).toBe(1);
    expect(captured!.body.model).toBe('gemma4:e4b');
  });

  it('returns on the first chunk of a stream that never ends, and cancels it', async () => {
    install(stallingStream('data: {"choices":[{"delta":{"content":"p"}}]}\n\n'));

    // No timeout tricks and no fake timers: if this resolves at all, the probe
    // did not wait for the completion, because the completion never comes.
    await probeChatAnswers('http://127.0.0.1:65500', 'gemma4:e4b');

    expect(cancelled, 'the probe walked away and left the model generating').toBe(1);
  }, 5_000);

  it('a stream that closes without sending anything is a failure, not a pass', async () => {
    const empty = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    install(empty);
    await expect(probeChatAnswers('http://127.0.0.1:65500', 'm')).rejects.toThrow(
      /closed the stream without sending anything/,
    );
  });

  it('a 2xx with no readable body is accepted: the endpoint answered', async () => {
    install(null);
    await expect(probeChatAnswers('http://127.0.0.1:65500', 'm')).resolves.toBeUndefined();
  });
});
