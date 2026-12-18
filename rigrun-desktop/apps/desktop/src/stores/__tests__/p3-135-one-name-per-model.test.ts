// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-135 -- ONE NAME PER MODEL.
 *
 * `formatModelLabel` re-spelled every local model id for the picker while
 * Settings > Models, the streaming pill and the message footer all showed the
 * id verbatim. So the name a user saw CHANGED MID-TURN: the picker offered
 * "Gemma4 E4B", the stream said `gemma4:e4b`, and neither is what the other
 * surface calls it.
 *
 * Worse than inconsistent, it was WRONG, because the splitter treated `.` as a
 * word separator and a model id's `.` is a version:
 *
 *     qwen2.5-coder:14b           ->  "Qwen2 5 Coder 14B"
 *     llama3.1:8b-instruct-q4_K_M ->  "Llama3 1 8B-INSTRUCT-Q4_K_M"
 *
 * "Qwen2 5 Coder" is not a model. It cannot be pulled, grepped for, or asked
 * about. The three cases below are the three shapes that matter -- a dotted
 * version, an underscored quantisation suffix, and an effective-parameter tag
 * -- and the fourth asserts the property that actually closes the row: the
 * label the picker offers is the id the rest of the app uses.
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

function model(name: string): LocalModel {
  return {
    name,
    size: 9_608_350_718,
    size_human: '9.6 GB',
    size_known: true,
    digest: '',
    modified_at: '',
  };
}

function labelFor(name: string): string {
  useModelStore.setState({ localModels: [model(name)], cloudModels: [], favoritedCloudModels: [] });
  const opt = useModelStore.getState().getModelOptions().find((o) => o.backendId === name);
  expect(opt, `${name} must be offered in the picker at all`).toBeDefined();
  return opt!.label;
}

describe('P3-135 the picker calls a model what the rest of the app calls it', () => {
  beforeEach(() => {
    useModelStore.setState({ localModels: [], cloudModels: [], favoritedCloudModels: [] });
  });

  it('does not split a dotted version into two words', () => {
    const label = labelFor('qwen2.5-coder:14b');
    expect(label).not.toBe('Qwen2 5 Coder 14B');
    expect(label).toContain('2.5');
    expect(label).toBe('qwen2.5-coder:14b');
  });

  it('does not mangle an underscored quantisation suffix', () => {
    const label = labelFor('llama3.1:8b-instruct-q4_K_M');
    expect(label).not.toBe('Llama3 1 8B-INSTRUCT-Q4_K_M');
    expect(label).toBe('llama3.1:8b-instruct-q4_K_M');
  });

  it('leaves an effective-parameter tag alone', () => {
    expect(labelFor('gemma4:e4b')).toBe('gemma4:e4b');
  });

  it('offers exactly the backendId it will send, for every id shape', () => {
    // The property, not the spelling: whatever the picker DISPLAYS is the
    // identifier the request carries and the log prints. A formatter that
    // re-spells ids breaks this for some shape; verbatim cannot.
    for (const name of [
      'gemma4:e4b',
      'gemma4:26b',
      'qwen2.5-coder:14b',
      'llama3.1:8b-instruct-q4_K_M',
      'nomic-embed-text-v1.5',
      'deepseek-r1:70b',
    ]) {
      useModelStore.setState({ localModels: [model(name)], cloudModels: [], favoritedCloudModels: [] });
      const opt = useModelStore.getState().getModelOptions().find((o) => o.backendId === name);
      if (!opt) continue; // embedding models are deliberately not offered
      expect(opt.label, name).toBe(opt.backendId);
    }
  });
});
