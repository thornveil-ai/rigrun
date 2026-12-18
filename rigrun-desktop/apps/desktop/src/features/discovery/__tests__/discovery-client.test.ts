// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DISCOVERY_PATH,
  getDiscoveryTransport,
  readTailscaleConsent,
  resetDiscoveryTransport,
  TAILSCALE_CONSENT_KEY,
  writeTailscaleConsent,
} from '../discovery-client';
import { allResults } from '../probe-contract';

// ---------------------------------------------------------------------------
// The real HTTP transport, exercised against a stubbed `fetch`.
//
// The ledger's own tests inject a fake transport, which is right for testing
// what the screen renders and wrong for testing this: the 404-means-unsupported
// mapping lives BELOW that seam. Without these, deleting the 404 branch changes
// nothing any test can see, and a backend that has not shipped discovery yet
// starts rendering as a generic network failure -- or worse, as an empty
// ledger, which is the claim that the sweep ran and found nothing.
// ---------------------------------------------------------------------------

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(() => {
  resetDiscoveryTransport();
  localStorage.removeItem(TAILSCALE_CONSENT_KEY);
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetDiscoveryTransport();
});

describe('the discovery transport', () => {
  it('reports a 404 as "this backend has no discovery", not as a transport failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(404, { detail: 'not found' })),
    );

    const result = await getDiscoveryTransport().latest();

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.kind).toBe('unsupported');
    // And the URL is printed, so a bug report names the machine that refused.
    expect(result.failure.url).toContain(DISCOVERY_PATH);
  });

  // 15s, not the 5s default: lib/api.ts treats every 5xx as retryable, so a
  // 500 or a 501 costs three retries at 1s/2s/4s before the error surfaces.
  // That is real product behaviour and is reported rather than papered over --
  // see the findings note in this wave's report.
  it('reports a 501 the same way — the backend exists and does not do this yet', { timeout: 15_000 }, async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(501, { detail: 'not implemented' })),
    );

    const result = await getDiscoveryTransport().latest();
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.kind).toBe('unsupported');
  });

  it('distinguishes a 500 from a missing endpoint', { timeout: 15_000 }, async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(500, { detail: 'boom' })),
    );

    const result = await getDiscoveryTransport().latest();
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.kind).toBe('transport');
  });

  it('refuses to read a payload that is not the frozen shape', async () => {
    vi.stubGlobal(
      'fetch',
      // 200, valid JSON, and nothing resembling a report. The failure mode this
      // guards is the opposite of a crash: a shape mismatch that renders as an
      // empty, confident ledger.
      vi.fn(async () => jsonResponse(200, { models: ['gemma4:e4b'] })),
    );

    const result = await getDiscoveryTransport().latest();
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.kind).toBe('unreadable');
  });

  it('reads a well-formed report', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(200, {
          swept: true,
          generated_at: '2026-08-26T05:41:00Z',
          gpus: [
            {
              name: 'AMD Radeon RX 9070 XT',
              vram_gb: 16,
              // P0-163: knownness travels WITH the figure. A payload that omits
              // it has not been through the producer that stopped fabricating
              // numbers, so parseGpu refuses its number — asserted below.
              vram_known: true,
              vram_source: 'windows-registry-qwMemorySize',
              type: 'amd',
              source: 'backend',
            },
          ],
          sweeps: [
            {
              source: 'local',
              started_at: '2026-08-26T05:41:00Z',
              duration_ms: 900,
              endpoints_scanned: 18,
              refused: null,
              notes: [],
              results: [
                {
                  endpoint: 'http://127.0.0.1:11434',
                  source: 'local',
                  peer: null,
                  latency_ms: 1,
                  probed_at: '2026-08-26T05:41:00Z',
                  serving: { models: [], advertised_but_dead: [], duplicate_ids: [] },
                },
              ],
            },
          ],
          sources_skipped: [{ source: 'lan', reason: 'LAN sweep not enabled' }],
          ports_probed: [11434],
        }),
      ),
    );

    const result = await getDiscoveryTransport().latest();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.report.swept).toBe(true);
    expect(allResults(result.report)).toHaveLength(1);
    expect(result.report.sources_skipped).toEqual([
      { source: 'lan', reason: 'LAN sweep not enabled' },
    ]);
    expect(result.report.gpus).toEqual([
      {
        name: 'AMD Radeon RX 9070 XT',
        vram_gb: 16,
        vram_known: true,
        vram_source: 'windows-registry-qwMemorySize',
        type: 'amd',
        driver: null,
        source: 'backend',
        error: null,
      },
    ]);
  });
});

describe('tailnet consent storage', () => {
  it('keeps "never asked" distinct from "asked and declined"', () => {
    expect(readTailscaleConsent()).toBeNull();
    writeTailscaleConsent(false);
    expect(readTailscaleConsent()).toBe(false);
    writeTailscaleConsent(true);
    expect(readTailscaleConsent()).toBe(true);
  });
});
