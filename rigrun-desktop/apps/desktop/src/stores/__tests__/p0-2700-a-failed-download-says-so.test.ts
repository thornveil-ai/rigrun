// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-2700 — A MODEL DOWNLOAD THAT FAILED REPORTED SUCCESS, AND
 * SETTINGS → MODELS THEN SAID NOTHING AT ALL.
 *
 * The server half is closed in `internal/llm` (the wire type had no `error`
 * field, and end-of-stream was being read as completion). This is the consumer
 * half, and it was the reason the failure was silent even once the bytes
 * arrived: `stores/modelStore.ts` parsed only `status`/`completed`/`total`,
 * had no `error` branch, and on stream end deleted the progress row and called
 * `fetchLocalModels()`. The user watched a progress row vanish, the model was
 * not in the list, and nothing was said. Its `catch` toast could not fire —
 * the server returned 200 and a clean stream.
 *
 * Both failure shapes are driven here, because both arrive as a 200:
 *   - an `error` frame, which is how Ollama reports a manifest failure;
 *   - no `success` marker at all, which is what a name that does not exist
 *     produces.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// `vi.mock` is hoisted above every top-level binding, so the spy is created
// INSIDE the factory and read back through the module afterwards. A `const`
// declared up here is in the temporal dead zone when the factory runs.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({ models: [] }),
    apiFetchRaw: vi.fn(),
  };
});

import { apiFetchRaw as rawApiFetchRaw } from '@/lib/api';
import { useModelStore } from '@/stores/modelStore';
import { useToastStore } from '@/stores/toastStore';

const apiFetchRaw = vi.mocked(rawApiFetchRaw);

/** A ReadableStream of SSE frames, exactly as handlePullModel writes them. */
function sseBody(frames: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(`data: ${f}\n\n`));
      controller.close();
    },
  });
}

async function drivePull(name: string, frames: string[]) {
  apiFetchRaw.mockReset();
  apiFetchRaw.mockImplementation(async (path: string) => {
    if (path === '/models/local/pull') {
      return new Response(sseBody(frames), { status: 200 });
    }
    return new Response(null, { status: 204 });
  });
  useModelStore.getState().pullModel(name);
  // The pull is fire-and-forget; let its microtasks run.
  for (let i = 0; i < 40; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe('P0-2700: a download that did not happen says so', () => {
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports the engine’s own reason when the stream carries an error', async () => {
    await drivePull('llama3.2:3b', [
      JSON.stringify({ status: 'pulling manifest' }),
      JSON.stringify({
        error:
          'pull model manifest: Get "https://registry.ollama.ai/v2/library/llama3.2/manifests/3b": dial tcp: lookup registry.ollama.ai: no such host',
      }),
    ]);
    const toasts = useToastStore.getState().toasts;
    expect(toasts.length, 'a failed download produced no message at all').toBeGreaterThan(0);
    expect(toasts[toasts.length - 1].type).toBe('error');
    expect(toasts[toasts.length - 1].message).toContain('registry.ollama.ai');
    expect(toasts[toasts.length - 1].message).toContain('llama3.2:3b');
  });

  it('refuses to treat end-of-stream as completion', async () => {
    await drivePull('rigrun69d-no-such-model', [
      JSON.stringify({ status: 'pulling manifest' }),
      JSON.stringify({ status: '' }),
    ]);
    const toasts = useToastStore.getState().toasts;
    expect(toasts.length, 'the stream ended with no success marker and nothing was said').toBeGreaterThan(0);
    expect(toasts[toasts.length - 1].message).toContain('rigrun69d-no-such-model');
  });

  it('says nothing when the download really succeeded', async () => {
    await drivePull('gemma4:12b', [
      JSON.stringify({ status: 'pulling manifest' }),
      JSON.stringify({ status: 'downloading', completed: 100, total: 100 }),
      JSON.stringify({ status: 'success', name: 'gemma4:12b' }),
    ]);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
