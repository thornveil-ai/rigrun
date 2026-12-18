// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-156 — A FOURTH EGRESS PATH, BY PROXY.
 *
 * `ollama-manager.pullModel` POSTs to `http://127.0.0.1:11434/api/pull`, which
 * is local — and the Ollama daemon then fetches gigabytes from a registry on
 * the internet. So the destination host is loopback and the effect is an
 * internet download. Every check that reasons about where the request GOES is
 * blind to it, including [[P0-96]]'s own census, which is why this path was
 * never in it.
 *
 * THE MEASUREMENT THAT MAKES THIS MORE THAN ONE CALL SITE: `component-download`
 * has been a declared `EgressKind` since P0-96, with a label, a deny message
 * and its own arm in every policy test — and ZERO callers. The vocabulary was
 * written for a gate nobody wired.
 *
 * THE TESTS DRIVE THE REAL `pullModel`. Only the engine fetch is faked, and it
 * RECORDS-AND-THROWS, so the denial arms prove no request was made rather than
 * inferring it from a return value. A test that mocked `evaluateEgress` would
 * prove the call exists and nothing about whether it stops anything.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  state: {
    prefs: new Map<string, string>(),
    /** Every URL the engine fetch was asked for. Must stay empty when denied. */
    attempted: [] as string[],
  },
}));

vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => 'C:/nowhere' },
  shell: { openExternal: vi.fn() },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../ipc/preferences', () => ({
  readPreferenceOutcome: (key: string) => {
    const stored = h.state.prefs.get(key);
    if (stored === undefined) return { status: 'absent' };
    return { status: 'ok', value: stored };
  },
  readPreferenceSafe: (key: string) => h.state.prefs.get(key) ?? null,
}));

// THE SOCKET, AND WHY BOTH HALVES ARE STUBBED.
//
// `engineFetch` uses the GLOBAL fetch when the engine is on this machine and
// `pinnedFetch` otherwise, and the engine is on this machine by default. The
// first draft of this file stubbed only `pinnedFetch` — so the allowed arm
// reached the owner's REAL Ollama on 127.0.0.1:11434 and asked it to pull
// `gemma3:4b`, which took 45 seconds and contacted a registry. Nothing was
// downloaded (that tag was already resident) and no harm was done, but the
// near miss is the row's own lesson arriving in the test for the row: a
// request to loopback is not a request that stays on the machine.
//
// Both record and throw, so an allowed pull is visible as an ATTEMPT rather
// than as a success this file would have to fake an NDJSON stream for.
function recordAndThrow(url: unknown): never {
  h.state.attempted.push(String(url));
  throw new Error('no request may leave this test');
}

vi.mock('../net-fetch', () => ({
  pinnedFetch: vi.fn(async (url: string) => recordAndThrow(url)),
}));

const AIR_GAP_VARS = ['RIGRUN_OFFLINE', 'RIGRUN_NO_NETWORK', 'RIGRUN_PARANOID'];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const v of AIR_GAP_VARS) {
    savedEnv[v] = process.env[v];
    delete process.env[v];
  }
  h.state.prefs.clear();
  h.state.attempted.length = 0;
  vi.resetModules();
  vi.stubGlobal('fetch', vi.fn((url: unknown) => recordAndThrow(url)));
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const v of AIR_GAP_VARS) {
    if (savedEnv[v] === undefined) delete process.env[v];
    else process.env[v] = savedEnv[v] as string;
  }
});

async function pull(): Promise<{ success: boolean; reason?: string }> {
  const { pullModel } = await import('../ollama-manager');
  return pullModel('gemma3:4b', () => {});
}

describe('P3-156 — a download a local service performs for us is still egress', () => {
  it.each(AIR_GAP_VARS)('refuses a model pull when %s is set', async (flag) => {
    process.env[flag] = '1';
    const result = await pull();

    expect(result.success).toBe(false);
    expect(
      result.reason,
      'the refusal does not name the posture that caused it, so the user is told a download ' +
        'failed rather than that this deployment is air-gapped',
    ).toMatch(/air-gapped/i);
    expect(
      h.state.attempted,
      'the pull reached the engine anyway. The request goes to 127.0.0.1, so "it never left ' +
        'the machine" is true and irrelevant: the daemon fetches the model from a registry on ' +
        'the internet, which is the whole of this row.',
    ).toEqual([]);
  });

  it.each(['CUI', 'FOUO', 'SECRET'])('refuses a model pull at classification %s', async (level) => {
    h.state.prefs.set('rigrun.prefs.classification', level);
    const result = await pull();

    expect(result.success).toBe(false);
    expect(result.reason).toContain(level);
    expect(h.state.attempted).toEqual([]);
  });

  it('still attempts the pull at UNCLASSIFIED with no air-gap flag', async () => {
    // The inverse arm, and it is not decorative: a gate that refused everything
    // would pass every assertion above while breaking the product's own
    // in-app model download — the capability RigRun exists to have rather than
    // sending the user to a terminal.
    h.state.prefs.set('rigrun.prefs.classification', 'UNCLASSIFIED');
    await pull();
    expect(
      h.state.attempted.length,
      'an ordinary UNCLASSIFIED pull was refused, which breaks in-app model installation',
    ).toBeGreaterThan(0);
    expect(h.state.attempted[0]).toContain('/api/pull');
  });

  it('allows the pull on a fresh install where classification was never set', async () => {
    await pull();
    expect(h.state.attempted.length).toBeGreaterThan(0);
  });
});
