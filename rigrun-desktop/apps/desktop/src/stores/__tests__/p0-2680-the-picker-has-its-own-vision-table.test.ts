// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-2680 — THE RENDERER KEPT A FIFTH VISION TABLE, AND IT IS GONE.
 *
 * P0-280 unified four tables in go-server onto `llm.VisionSupport`. The
 * renderer was not one of them: `modelStore.ts` carried
 * `VISION_LOCAL_PREFIXES = [llava, bakllava, llama3.2-vision, moondream,
 * minicpm-v]` — byte-for-byte the contents of `llm.visionModelPrefixes`
 * BEFORE P0-280 added the gemma families — and it was that list, not the
 * server's, that set `visionCapable` on every option the picker renders and
 * that `visionCapabilityOf` reads.
 *
 * WHAT THIS FILE USED TO ASSERT, and why it is worth recording: it LOCKED the
 * three wrong answers. `{gemma4:e4b: false, gemma4:12b: false, gemma4:26b:
 * false}` with gemma4:26b measured reading a freshly minted 5-digit nonce out
 * of a PNG through this product's own `/v1/chat/completions`. The row was
 * filed that way on purpose, so a fix had to flip them rather than delete the
 * coverage.
 *
 * THE FIX IS NOT A CORRECTED LIST. A corrected list is the sixth copy.
 * `GET /v1/models/local` now carries `vision` per model, computed by
 * `llm.VisionSupport` — the same call the gate that refuses an image makes —
 * and `getModelOptions` passes it through. The renderer holds no table at all.
 *
 * The three-state contract works again as a side effect, which is the half
 * that could not be fixed by editing a list: `isVisionCapableLocal` returned a
 * boolean for EVERY input, so `visionCapable` was never `undefined`, so
 * `'unknown'` was unreachable on the only branch a local user takes
 * ([[P3-1835]]).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  // P0-228: spreading @/lib/api and naming only `apiFetch` leaves `apiFetchRaw`
  // REAL, so a test that believes it is offline can still reach the network.
  // The policy requires both to be named together; lane 67F found this file
  // tripping it while measuring something else (P3-2750).
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({}),
    apiFetchRaw: vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
  };
});

import { useModelStore, type LocalModel } from '@/stores/modelStore';
import { visionCapabilityOf } from '@/features/chat/components/vision-capability';

function installed(name: string, vision?: boolean | null): LocalModel {
  return {
    name,
    size: 9_608_350_718,
    size_human: '9.6 GB',
    digest: 'sha256:c6eb396dbd59',
    modified_at: '2026-07-06T22:20:22Z',
    family: 'gemma4',
    quantization: 'Q4_K_M',
    tier: 'balanced',
    vision,
  };
}

describe('P0-2680: the picker answers vision from the server, not from its own list', () => {
  beforeEach(() => {
    useModelStore.setState({ localModels: [], cloudModels: [], favoritedCloudModels: [] });
  });

  it('reports what the one table said, including the model measured blind', () => {
    // Exactly what GET /v1/models/local answers on the machine this was
    // measured on, after P0-2765 corrected the table: e4b is blind (four
    // probes, three prompts, always "I cannot see an image", while consuming
    // the image's tokens); 12b and 26b each read a nonce minted seconds
    // earlier.
    useModelStore.setState({
      localModels: [
        installed('gemma4:e4b', false),
        installed('gemma4:12b', true),
        installed('gemma4:26b', true),
      ],
    });
    const options = useModelStore.getState().getModelOptions();
    expect({
      'gemma4:e4b': visionCapabilityOf('local/gemma4:e4b', options),
      'gemma4:12b': visionCapabilityOf('local/gemma4:12b', options),
      'gemma4:26b': visionCapabilityOf('local/gemma4:26b', options),
    }).toEqual({
      'gemma4:e4b': false,
      'gemma4:12b': true,
      'gemma4:26b': true,
    });
  });

  it('produces the third state for a model nobody has catalogued', () => {
    // `null` is what the server sends for an uncatalogued model — P0-2682's
    // rule, now on this payload too. It is NOT a claim that the model is
    // blind, so it must not reach the composer as `false`.
    useModelStore.setState({ localModels: [installed('mistral-small3.1', null)] });
    const options = useModelStore.getState().getModelOptions();
    expect(visionCapabilityOf('local/mistral-small3.1', options)).toBe('unknown');
    expect(options.find((o) => o.id === 'local/mistral-small3.1')?.visionCapable).toBeUndefined();
  });

  it('treats a backend too old to send the field as unknown, not as blind', () => {
    useModelStore.setState({ localModels: [installed('gemma4:12b')] });
    const options = useModelStore.getState().getModelOptions();
    expect(visionCapabilityOf('local/gemma4:12b', options)).toBe('unknown');
  });

  it('no longer carries a list that can disagree with the server', () => {
    // The regression this row exists to prevent is a SIXTH copy appearing in
    // this file. Asserted against the source rather than the behaviour,
    // because a list can be reintroduced without changing any answer on the
    // day it is added — which is exactly how the fifth one survived P0-280.
    const src = readFileSync(join(__dirname, '..', 'modelStore.ts'), 'utf8');
    const decl = /const\s+VISION_LOCAL_PREFIXES\s*=/.exec(src);
    expect(decl, 'a local vision prefix list is back in modelStore.ts').toBeNull();
    // And the option must be fed from the server's field.
    expect(src).toContain('function localVisionCapability(model: LocalModel)');
  });

  it('the remedy the composer names is reachable', () => {
    // The warning offers Gemma 3 4B / 12B / 27B as the way out. Every one of
    // them is vision-capable in the one table, so the server sends `true` and
    // following the advice does not reproduce the warning.
    useModelStore.setState({
      localModels: ['gemma3:4b', 'gemma3:12b', 'gemma3:27b'].map((n) => installed(n, true)),
    });
    const options = useModelStore.getState().getModelOptions();
    for (const n of ['gemma3:4b', 'gemma3:12b', 'gemma3:27b']) {
      expect(visionCapabilityOf(`local/${n}`, options)).toBe(true);
    }
  });
});
