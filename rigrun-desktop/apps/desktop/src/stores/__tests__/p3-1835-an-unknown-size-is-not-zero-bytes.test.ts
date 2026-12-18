// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1835 / P3-2880 — THE MODEL PICKER PRINTS '0 B' FROM A FIELD THE
 * SERVER EXPLICITLY MARKED UNKNOWN.
 *
 * `GET /v1/models/local` publishes two three-state flags next to the two
 * numbers they qualify (`server.go`, localModelInfo): `size_known` beside
 * `size`, `vram_estimate_known` beside `vram_estimate_mb`. The comment above
 * them says exactly what they are for — "so a client can render a placeholder
 * instead of a fabricated 0 B / 6 GB / fits:true".
 *
 * The renderer read neither. `getModelOptions()` called `formatBytes(model.size)`
 * unguarded, and `'0 B'` is a truthy string, so it survived the `.filter(Boolean)`
 * the very next line applies to the VRAM half. An OpenAI-compatible backend
 * (vLLM, llama-server) reports no size at all, so every row read `0 B`.
 *
 * `model-readiness.ts` states the rule: "Anything not measured is null, and a
 * null makes the sentence say LESS. It never makes it say something plausible
 * instead."
 *
 * The second case is the mutation guard: a KNOWN size must still render, or the
 * fix is "delete the size column" wearing a three-state costume.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({}),
    apiFetchRaw: vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
  };
});

import { useModelStore, type LocalModel } from '@/stores/modelStore';

function model(over: Partial<LocalModel>): LocalModel {
  return {
    name: 'qwen3-coder-480b',
    size: 0,
    size_human: '',
    digest: '',
    modified_at: '',
    ...over,
  };
}

describe('P3-1835 an unknown size is not zero bytes', () => {
  beforeEach(() => {
    useModelStore.setState({ localModels: [], cloudModels: [], favoritedCloudModels: [] });
  });

  it('renders no size at all when the server says size_known:false', () => {
    useModelStore.setState({
      localModels: [model({ size: 0, size_human: '', size_known: false, vram_estimate_mb: 5803 })],
    });
    const opt = useModelStore.getState().getModelOptions()
      .find(o => o.backendId === 'qwen3-coder-480b');
    expect(opt, 'the model must be in the picker at all').toBeDefined();
    expect(opt!.description).not.toContain('0 B');
    expect(opt!.description).toBe('5803 MB VRAM');
  });

  it('still renders the size when the server says size_known:true', () => {
    useModelStore.setState({
      localModels: [model({
        name: 'gemma4:12b',
        size: 9_608_350_718,
        size_human: '9.6 GB',
        size_known: true,
        vram_estimate_mb: 5803,
      })],
    });
    const opt = useModelStore.getState().getModelOptions()
      .find(o => o.backendId === 'gemma4:12b');
    expect(opt!.description).toBe('9.6 GB · 5803 MB VRAM');
  });

  it('falls back to size>0 for a backend that predates the flag', () => {
    // An older go-server sends no `size_known` at all. Absent must not mean
    // "unknown" — that would blank a size every shipped Ollama backend knows.
    useModelStore.setState({
      localModels: [model({ name: 'legacy:7b', size: 4_100_000_000, size_human: '4.1 GB' })],
    });
    const opt = useModelStore.getState().getModelOptions()
      .find(o => o.backendId === 'legacy:7b');
    expect(opt!.description).toBe('4.1 GB');
  });
});
