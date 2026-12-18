// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';

import {
  advertisedCount,
  answeredModels,
  dominantFailureReason,
  endpointVerdict,
  isStale,
  parseDiscoveryReport,
  parseProbeResult,
  STALE_AFTER_MS,
  unusableModels,
  type ProbeResult,
} from '../probe-contract';

// ---------------------------------------------------------------------------
// The section-9 shape, exercised against the payloads that actually broke this
// project rather than against pretty ones.
// ---------------------------------------------------------------------------

const AT = '2026-08-26T05:41:00Z';
const NOW = Date.parse('2026-08-26T05:42:00Z');

function base(): ProbeResult {
  return {
    endpoint: 'http://100.64.0.1:8090',
    source: 'tailscale',
    peer: 'rigrun-elite',
    latency_ms: 4,
    probed_at: AT,
    serving: null,
    reachable_not_serving: null,
    refused: null,
  };
}

describe('parseProbeResult', () => {
  it('treats a missing `answered` as not answered', () => {
    const parsed = parseProbeResult({
      endpoint: 'http://x:1',
      probed_at: AT,
      source: 'local',
      serving: { models: [{ id: 'a' }], advertised_but_dead: [], duplicate_ids: [] },
    })!;
    expect(parsed.serving!.models[0].answered).toBe(false);
    expect(answeredModels(parsed)).toHaveLength(0);
    // The producer said nothing about whether this model works. The conclusion
    // is therefore "it did not answer", never "assume it did".
    expect(endpointVerdict(parsed)).toBe('advertising-nothing-usable');
  });

  it('keeps a self-contradicting row but blanks every branch of it', () => {
    const parsed = parseProbeResult({
      endpoint: 'http://x:1',
      probed_at: AT,
      source: 'local',
      serving: { models: [], advertised_but_dead: [], duplicate_ids: [] },
      refused: { reason: 'connection refused' },
    })!;
    expect(parsed.endpoint).toBe('http://x:1');
    expect(parsed.serving).toBeNull();
    expect(parsed.refused).toBeNull();
    expect(endpointVerdict(parsed)).toBe('unknown');
  });

  it('drops a row with no endpoint or no timestamp, because there is nothing to print', () => {
    expect(parseProbeResult({ probed_at: AT })).toBeNull();
    expect(parseProbeResult({ endpoint: 'http://x:1' })).toBeNull();
  });

  it('preserves duplicate ids verbatim', () => {
    const parsed = parseProbeResult({
      endpoint: 'http://x:1',
      probed_at: AT,
      source: 'tailscale',
      serving: {
        models: [],
        advertised_but_dead: [{ id: 'llama4-maverick', reason: '502' }],
        duplicate_ids: ['llama4-maverick'],
      },
    })!;
    expect(parsed.serving!.duplicate_ids).toEqual(['llama4-maverick']);
  });

  it('reads a null gpu list as unknown, not as an empty list', () => {
    const report = parseDiscoveryReport({ generated_at: AT, results: [] })!;
    expect(report.gpus).toBeNull();
  });
});

describe('endpointVerdict', () => {
  it('does not let branch ORDER decide a contradiction', () => {
    // `refused` is tested first in the implementation. A row carrying both
    // would read as refused for no reason other than that ordering.
    const both = { ...base(), serving: { models: [], advertised_but_dead: [], duplicate_ids: [] }, refused: { reason: 'x' } };
    expect(endpointVerdict(both)).toBe('unknown');
  });

  it('is `serving` only when a model completed a round-trip', () => {
    const r = {
      ...base(),
      serving: {
        models: [
          {
            id: 'qwen3.8-27b',
            answered: true,
            completion_ms: 1210,
            content_field: 'reasoning' as const,
            reasoning_model: true,
            probe_tokens: 76,
          },
        ],
        advertised_but_dead: [],
        duplicate_ids: [],
      },
    };
    expect(endpointVerdict(r)).toBe('serving');
  });
});

describe('the :8090 arithmetic', () => {
  const pyros: ProbeResult = {
    ...base(),
    serving: {
      models: [],
      advertised_but_dead: [
        { id: 'local', reason: '502 Backend unavailable' , unchecked: false },
        { id: 'llama4-maverick', reason: '502 Backend unavailable' , unchecked: false },
        { id: 'llama4-scout', reason: '502 Backend unavailable' , unchecked: false },
      ],
      duplicate_ids: ['llama4-maverick'],
    },
  };

  it('counts three advertised, zero answered, and names the 502', () => {
    expect(advertisedCount(pyros)).toBe(3);
    expect(answeredModels(pyros)).toHaveLength(0);
    expect(unusableModels(pyros)).toHaveLength(3);
    expect(dominantFailureReason(pyros)).toBe('502 Backend unavailable');
    expect(endpointVerdict(pyros)).toBe('advertising-nothing-usable');
  });

  it('merges a probed-but-unanswered model into the unusable list once', () => {
    const mixed: ProbeResult = {
      ...base(),
      serving: {
        models: [
          {
            id: 'llama4-maverick',
            answered: false,
            completion_ms: null,
            content_field: 'none',
            reasoning_model: false,
            probe_tokens: 256,
          },
        ],
        advertised_but_dead: [{ id: 'llama4-maverick', reason: '502 Backend unavailable', unchecked: false }],
        duplicate_ids: [],
      },
    };
    expect(unusableModels(mixed).map((d) => d.id)).toEqual(['llama4-maverick']);
    expect(advertisedCount(mixed)).toBe(1);
  });
});

describe('staleness', () => {
  it('is fresh inside the window and stale outside it', () => {
    const r = base();
    expect(isStale(r, Date.parse(AT) + STALE_AFTER_MS - 1)).toBe(false);
    expect(isStale(r, Date.parse(AT) + STALE_AFTER_MS + 1)).toBe(true);
    expect(isStale(r, NOW)).toBe(false);
  });

  it('treats an unparseable timestamp as stale, never as now', () => {
    expect(isStale({ ...base(), probed_at: 'recently' }, NOW)).toBe(true);
  });
});
