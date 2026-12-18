// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import {
  visionCapabilityOf,
  baseModelId,
  type VisionCapabilityOption,
} from '../vision-capability';

// ---------------------------------------------------------------------------
// FINISH.md P0-431 (from P0-355's third half) — THE COMPOSER ASSERTED A
// CAPABILITY IT HAS NO WAY TO KNOW, IN BOTH DIRECTIONS.
//
// Before this, the predicate was:
//
//   if (baseId === 'auto') return true;   // "Auto may route to a vision model"
//   ...
//   return option?.visionCapable ?? false;
//
// MEASURED against the rest of the product:
//
//   - 'auto' is resolved by the SERVER to backend.GetDefaultModel(). The model
//     store fetches /models/local (modelStore.ts:334) and never /v1/models,
//     which is the only route that reports the resolved default. So the
//     renderer cannot name the model 'auto' becomes, and `true` was a guess.
//   - getModelOptions() pushes the 'auto' option with NO visionCapable field at
//     all, so the literal was the only thing standing between 'auto' and the
//     `?? false` below it — one invented answer covering for another.
//
// Neither literal changes what the user is ALLOWED to do: the send is not
// blocked either way, and the server's vision gate is what refuses. What they
// change is whether the composer makes a claim about a model it has not
// measured, which is P3-297's rule and P3-494's class.
// ---------------------------------------------------------------------------

const CATALOGUE: VisionCapabilityOption[] = [
  { id: 'auto' }, // exactly as getModelOptions() builds it: no visionCapable
  { id: 'local/gemma3:4b', visionCapable: true },
  { id: 'local/llama3.2:3b', visionCapable: false },
  { id: 'cloud/anthropic/claude-3-opus', visionCapable: true },
];

describe('P0-431 — the composer does not assert what it cannot measure', () => {
  it('THE ROW: "auto" is unknown, not true', () => {
    // The literal this replaces was `return true`. A vision warning is
    // suppressed either way; the difference is that the product no longer
    // holds a value it never measured.
    expect(visionCapabilityOf('auto', CATALOGUE)).toBe('unknown');
  });

  it('"auto" carries no visionCapable field, so the old `?? false` would have claimed the opposite', () => {
    const auto = CATALOGUE.find((m) => m.id === 'auto');
    if (!auto) throw new Error('COULD NOT CHECK: the fixture has no auto option');
    expect(auto.visionCapable).toBeUndefined();
  });

  it('a model the catalogue has never heard of is unknown, not text-only', () => {
    // A conversation pinned to a model that has since been deleted, or a cloud
    // model the user un-favourited. The old `?? false` told the user that
    // model cannot read images.
    expect(visionCapabilityOf('local/some-model-that-was-deleted:7b', CATALOGUE)).toBe('unknown');
    expect(visionCapabilityOf('cloud/openai/gpt-5', CATALOGUE)).toBe('unknown');
  });

  it('a KNOWN vision model is still true and a KNOWN text-only model is still false', () => {
    // The warning has to keep working. Three states is not "warn less".
    expect(visionCapabilityOf('local/gemma3:4b', CATALOGUE)).toBe(true);
    expect(visionCapabilityOf('local/llama3.2:3b', CATALOGUE)).toBe(false);
    expect(visionCapabilityOf('cloud/anthropic/claude-3-opus', CATALOGUE)).toBe(true);
  });

  it('the thinking-depth and extended suffixes are stripped before the lookup', () => {
    // The composer appends these; the catalogue is not keyed by them. Without
    // the strip every thinking turn would look like an unknown model.
    expect(baseModelId('local/llama3.2:3b-think-deep')).toBe('local/llama3.2:3b');
    expect(baseModelId('local/gemma3:4b-extended')).toBe('local/gemma3:4b');
    expect(visionCapabilityOf('local/llama3.2:3b-think-quick', CATALOGUE)).toBe(false);
    expect(visionCapabilityOf('local/gemma3:4b-think-standard', CATALOGUE)).toBe(true);
  });

  it('the other routing hints the server treats as virtual are unknown too', () => {
    // isVirtualModelName on the Go side matches "auto", "local" and "". The
    // composer only ever special-cased "auto", so a conversation carrying
    // "local" fell through to `?? false` and warned about a model the server
    // had not chosen yet.
    expect(visionCapabilityOf('local', CATALOGUE)).toBe('unknown');
    expect(visionCapabilityOf('', CATALOGUE)).toBe('unknown');
  });

  it('an unknown never renders the warning, and a false always does', () => {
    // The composer's own expression, restated: showVisionWarning is
    // `hasImageAttachments && currentModelVisionCapable === false`. Written as
    // `!capable` — the shape it replaced — 'unknown' is falsy and every
    // unknown would warn.
    const warns = (c: boolean | 'unknown') => c === false;
    expect(warns(visionCapabilityOf('auto', CATALOGUE))).toBe(false);
    expect(warns(visionCapabilityOf('local/unheard-of:1b', CATALOGUE))).toBe(false);
    expect(warns(visionCapabilityOf('local/llama3.2:3b', CATALOGUE))).toBe(true);
    expect(warns(visionCapabilityOf('local/gemma3:4b', CATALOGUE))).toBe(false);

    // And the negation that would have quietly undone it.
    const naive = (c: boolean | 'unknown') => !c;
    expect(naive(visionCapabilityOf('auto', CATALOGUE))).toBe(false);
    // 'unknown' is a non-empty string and therefore truthy, so `!c` happens to
    // agree here — which is exactly why this is pinned rather than assumed.
    // The case that separates them is a capability of `false`:
    expect(naive(visionCapabilityOf('local/llama3.2:3b', CATALOGUE))).toBe(true);
  });
});
