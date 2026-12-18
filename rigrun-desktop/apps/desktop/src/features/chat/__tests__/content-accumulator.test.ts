// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { applyContentDelta, newContentAccumulator } from '../content-accumulator';

/** Fold a sequence of deltas, as the stream handler does. */
function fold(deltas: Array<{ content: string; generation_id?: string }>) {
  return deltas.reduce(applyContentDelta, newContentAccumulator());
}

describe('applyContentDelta', () => {
  it('appends deltas of one generation in order', () => {
    const acc = fold([
      { content: 'Hello', generation_id: 'gen-1' },
      { content: ', ', generation_id: 'gen-1' },
      { content: 'world', generation_id: 'gen-1' },
    ]);
    expect(acc.content).toBe('Hello, world');
    expect(acc.deltas).toBe(3);
  });

  // The defect: a reconnect re-POSTs the original request, the server restarts
  // the answer from the top, and a bare `+=` concatenated both copies with the
  // seam mid-sentence.
  it('replaces the partial when the server restarts the generation', () => {
    const acc = fold([
      { content: 'The capital of France', generation_id: 'gen-1' },
      { content: ' is Pa', generation_id: 'gen-1' },
      // reconnect: server starts over under a new response id
      { content: 'The capital of France is Paris.', generation_id: 'gen-2' },
    ]);

    expect(acc.content).toBe('The capital of France is Paris.');
    expect(acc.content).not.toContain('is PaThe');
    expect(acc.generationId).toBe('gen-2');
  });

  it('resets the token count with the content, so it is not double-counted', () => {
    const acc = fold([
      { content: 'a', generation_id: 'gen-1' },
      { content: 'b', generation_id: 'gen-1' },
      { content: 'x', generation_id: 'gen-2' },
      { content: 'y', generation_id: 'gen-2' },
    ]);
    expect(acc.content).toBe('xy');
    expect(acc.deltas).toBe(2);
  });

  it('survives more than one restart', () => {
    const acc = fold([
      { content: 'first try', generation_id: 'g1' },
      { content: 'second try', generation_id: 'g2' },
      { content: 'third try', generation_id: 'g3' },
    ]);
    expect(acc.content).toBe('third try');
  });

  // A server that sends no id must behave exactly as before, so this guard can
  // never make a working stream worse.
  it('appends normally when deltas carry no generation id', () => {
    const acc = fold([
      { content: 'one ' },
      { content: 'two ' },
      { content: 'three' },
    ]);
    expect(acc.content).toBe('one two three');
    expect(acc.deltas).toBe(3);
  });

  it('does not reset on the first delta, which has no prior generation', () => {
    const acc = fold([{ content: 'start', generation_id: 'gen-1' }]);
    expect(acc.content).toBe('start');
  });

  it('keeps the known generation id when a later delta omits it', () => {
    const acc = fold([
      { content: 'a', generation_id: 'gen-1' },
      { content: 'b' },
    ]);
    expect(acc.content).toBe('ab');
    expect(acc.generationId).toBe('gen-1');
  });

  it('treats the same id as the same generation, however many deltas arrive', () => {
    const deltas = Array.from({ length: 50 }, () => ({ content: 'x', generation_id: 'gen-1' }));
    const acc = fold(deltas);
    expect(acc.content).toHaveLength(50);
  });

  it('does not mutate the accumulator it is given', () => {
    const before = newContentAccumulator();
    applyContentDelta(before, { content: 'hi', generation_id: 'g1' });
    expect(before.content).toBe('');
    expect(before.deltas).toBe(0);
  });
});
