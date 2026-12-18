// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-275 and P0-274 — the provenance reaches a screen, and the
// "recommended" download is one the product would pick.
//
// WHAT WAS WRONG (P0-275)
// -----------------------
// Wave 47 built a footprint store keyed by DIGEST that records what the runtime
// actually allocated (`GET /api/ps`), refuses a reading it cannot attribute and
// refuses a spilled load, and `GET /v1/models/local` publishes the resulting
// provenance per model as `vram_source` — one of four distinguishable values.
// NOTHING RENDERED IT. The built-but-never-joined defect, arriving inside the
// fix for a built-but-never-joined defect.
//
// It matters most at the moment a stranger decides to spend forty minutes and
// forty gigabytes: "measured on your GPU" and "estimated — not yet measured"
// are different claims and the screen made them look like one.
//
// WHAT WAS WRONG (P0-274)
// -----------------------
// `RECOMMENDED_STACK` was a hand-typed list, and two of its three tags are in
// go-server's `detect.NeverRecommendedTags` — which is DERIVED from the fit
// rule by a test rather than typed. So the "Download recommended for your GPU"
// button pulled up to 18.6 GB of models `selectModelForQuery` never selects.
//
// The tests below run in BOTH directions: each one says what a revert would
// look like, and the source-level gates carry their own positive control.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Onboarding } from '../onboarding';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ONBOARDING_SRC = path.join(ROOT, 'src', 'app', 'onboarding.tsx');
const GO_FOOTPRINT = path.join(ROOT, '..', 'go-server', 'internal', 'detect', 'footprint_store.go');
const GO_CAPABILITY = path.join(ROOT, '..', 'go-server', 'internal', 'detect', 'capability.go');

interface GpuFacts {
  present: boolean;
  name: string | null;
  type: string;
  vramGB: number | null;
  vramKnown: boolean;
  vramSource: string | null;
  detectedAt: string | null;
  error: string | null;
}

const RX_9070_XT: GpuFacts = {
  present: true,
  name: 'AMD Radeon RX 9070 XT',
  type: 'amd',
  vramGB: 16,
  vramKnown: true,
  vramSource: 'windows-registry-qwMemorySize',
  detectedAt: '2026-09-13T00:00:00Z',
  error: null,
};

type LocalModelRow = Record<string, unknown>;

/**
 * The backend, answering GET /v1/models/local with whatever rows the case
 * needs — and REFUSING every other URL, so a test can never accidentally pass
 * because something else answered.
 */
function installBackend(rows: LocalModelRow[] | 'offline') {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (rows !== 'offline' && url.includes('/v1/models/local')) {
        return new Response(JSON.stringify({ models: rows }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

function installElectronShell(gpu: GpuFacts, installed: string[]) {
  const prefs = new Map<string, string>();
  (window as unknown as Record<string, unknown>).rigrun = {
    preferences: {
      get: async (k: string) => prefs.get(k) ?? null,
      set: async (k: string, v: string) => { prefs.set(k, v); },
      delete: async (k: string) => { prefs.delete(k); },
    },
    setup: {
      checkOllama: async () => ({ installed: true, path: '/usr/bin/ollama' }),
      ollamaStatus: async () => ({ running: true }),
      startOllama: async () => ({ ready: true }),
      listModels: async () => ({ models: installed.map((name) => ({ name, size: 0 })) }),
      installOllama: async () => ({ success: true }),
      pullModel: async () => ({ success: true }),
      gpuInfo: async () => gpu,
      onInstallStatus: () => () => {},
      onPullProgress: () => () => {},
      complete: async () => true,
    },
  };
}

async function walkToModelStep() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: /Get started|I acknowledge/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Choose model/i }));
  await waitFor(() => expect(screen.queryAllByText(/Gemma 4 12B/).length).toBeGreaterThan(0));
}

const provenanceOf = (tag: string) =>
  (screen.getByTestId(`model-vram-provenance-${tag}`).textContent ?? '').replace(/\s+/g, ' ').trim();

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  localStorage.clear();
});

// ---------------------------------------------------------------------------
// 1 — the model row says where its number came from
// ---------------------------------------------------------------------------

describe('every model row states the provenance of its VRAM figure (P0-275 / I2)', () => {
  it('shows compact estimated/measured tags on each card and one concise footnote under the list', async () => {
    installBackend('offline');
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    // I2: cards carry a compact "measured" / "estimated" tag instead of
    // repeating a multi-sentence caveat ten times down the list.
    expect(provenanceOf('gemma4:e4b')).toBe('measured');
    expect(provenanceOf('gemma3:4b')).toBe('estimated');

    // One concise line under the list explains both tags and names the
    // reference card without claiming the reading came from this GPU.
    const footnotes = screen.getAllByTestId('model-vram-footnote');
    expect(footnotes.length).toBe(1);
    const footnoteText = (footnotes[0].textContent ?? '').replace(/\s+/g, ' ').trim();
    expect(footnoteText).toMatch(/estimated/i);
    expect(footnoteText).toMatch(/upper bounds? from download size/i);
    expect(footnoteText).toMatch(/AMD Radeon RX 9070 XT \(16 GiB\), Ollama 0\.34\.0/);
    expect(footnoteText).toContain('same card as yours');
    expect(footnoteText).toContain('not read from your GPU');
  }, 30_000);

  it('every catalogue row carries a compact tag — silence would read as confidence', async () => {
    installBackend('offline');
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();

    const nodes = screen.getAllByTestId(/^model-vram-provenance-/);
    expect(nodes.length).toBe(11);
    for (const n of nodes) {
      const txt = (n.textContent ?? '').trim();
      expect(txt.length).toBeGreaterThan(0);
      expect(txt.length).toBeLessThanOrEqual(24);
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2 — "measured on your GPU" is said only when the backend actually said it
// ---------------------------------------------------------------------------

describe('measured-on-this-device comes off the wire, never from a default (P0-275)', () => {
  it('says "measured on your GPU" for a model this machine has loaded', async () => {
    // `vram_estimate_mb: 5000` is deliberately NOT what the catalogue derives
    // for e4b (3,401,475,685 + 2.5 GiB = 5.67 GiB -> 6 GB). 5000 MB + 1 MiB
    // ceils to 5 GB, so the NUMBER moves with the label. A screen that showed
    // "measured on your GPU" beside the reference table's figure would be
    // P0-134's defect wearing P0-275's clothes.
    installBackend([
      {
        name: 'gemma4:e4b',
        vram_source: 'measured-on-this-device',
        vram_estimate_mb: 5000,
        vram_estimate_known: true,
      },
    ]);
    installElectronShell(RX_9070_XT, ['gemma4:e4b']);
    await walkToModelStep();

    await waitFor(() =>
      expect(provenanceOf('gemma4:e4b')).toBe('measured on your GPU'),
    );
    const row = (screen.getByText('Gemma 4 E4B').closest('button')?.textContent ?? '')
      .replace(/\s+/g, ' ');
    expect(row).toMatch(/needs 5 GB VRAM/);
    expect(row).not.toMatch(/needs 6 GB VRAM/);

    // REVERT CHECK: drop the `/v1/models/local` read (or the
    // measured-on-this-device branch in `requiredVram`) and this falls back to
    // "measured", 6 GB.
  }, 30_000);

  it('an unreachable backend claims nothing — no row says "your GPU"', async () => {
    installBackend('offline');
    installElectronShell(RX_9070_XT, ['gemma4:e4b', 'gemma4:12b']);
    await walkToModelStep();

    // The no-fallback rule. Silence is not a measurement.
    const tags = screen.getAllByTestId(/^model-vram-provenance-/).map((n) => n.textContent ?? '');
    expect(tags.some((txt) => /your GPU/i.test(txt))).toBe(false);
    expect(provenanceOf('gemma4:e4b')).toBe('measured');
  }, 30_000);

  it('refuses a provenance string it does not recognise', async () => {
    // A fifth value, or a typo, or a future rename. It is not
    // measured-on-this-device, so it claims nothing — the row falls back to
    // what THIS file derived, which is where its number actually came from.
    installBackend([
      {
        name: 'gemma4:e4b',
        vram_source: 'measured-on-some-other-device',
        vram_estimate_mb: 5000,
        vram_estimate_known: true,
      },
      // And the honest-but-unusable case: the right label, no number.
      {
        name: 'gemma4:12b',
        vram_source: 'measured-on-this-device',
        vram_estimate_mb: 0,
        vram_estimate_known: false,
      },
    ]);
    installElectronShell(RX_9070_XT, ['gemma4:e4b', 'gemma4:12b']);
    await walkToModelStep();

    const tags = screen.getAllByTestId(/^model-vram-provenance-/).map((n) => n.textContent ?? '');
    expect(tags.some((txt) => /your GPU/i.test(txt))).toBe(false);
    expect(provenanceOf('gemma4:e4b')).toBe('measured');
    expect(provenanceOf('gemma4:12b')).toBe('measured');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3 — the download confirmation, which is the screen the row is about
// ---------------------------------------------------------------------------

describe('the download confirmation states each row provenance (P0-275)', () => {
  it('names the basis for every model it is about to fetch', async () => {
    installBackend('offline');
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    // At 16 GB the derived recommendation is gemma4:12b (M1), which carries a
    // measured RX 9070 XT footprint — so the dialog names that reference reading,
    // while the embedding model below carries an estimated bound.
    const g12 = (screen.getByTestId('confirm-vram-provenance-gemma4:12b').textContent ?? '')
      .replace(/\s+/g, ' ');
    expect(g12).toMatch(/Measured on a different machine \(AMD Radeon RX 9070 XT/i);

    // And the embedding model local mode appends is not exempt.
    const emb = (screen.getByTestId('confirm-vram-provenance-nomic-embed-text').textContent ?? '')
      .replace(/\s+/g, ' ');
    expect(emb).toMatch(/Estimated - not yet measured/);

    // REVERT CHECK: remove the provenance div from the missing-row map and both
    // getByTestId calls throw.
  }, 30_000);

  it('never claims a not-yet-downloaded model was measured here', async () => {
    // Structural, not incidental: a tag in `missing` is by definition not on
    // disk, so this machine has never loaded it, so P0-237's store cannot hold
    // a reading for it. If this ever fails, something is synthesising a
    // measurement for a blob that does not exist locally.
    installBackend([
      {
        name: 'gemma4:12b',
        vram_source: 'measured-on-this-device',
        vram_estimate_mb: 5000,
        vram_estimate_known: true,
      },
    ]);
    installElectronShell(RX_9070_XT, []);
    await walkToModelStep();
    fireEvent.click(screen.getByRole('button', { name: /^Download\b.*\bcontinue$/i }));
    await screen.findByTestId('download-confirm');

    const text = (screen.getByTestId('download-confirm').textContent ?? '').replace(/\s+/g, ' ');
    expect(text).not.toMatch(/Measured on your GPU/);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 4 — the vocabulary is go-server's, read as text
// ---------------------------------------------------------------------------

describe('the four provenances are ONE vocabulary (P0-275)', () => {
  const tsSrc = fs.readFileSync(ONBOARDING_SRC, 'utf8');
  const goSrc = fs.readFileSync(GO_FOOTPRINT, 'utf8');

  it('every value this renderer knows is a value go-server emits', () => {
    // The wire contract, asserted in both directions. A renaming on either side
    // fails here rather than silently degrading every row to "unknown" — which
    // is what a mismatch would do, and it would look like working software.
    const PROVENANCES = [
      'measured-on-this-device',
      'measured-on-reference-device',
      'upper-bound-from-download-size',
      'unknown',
    ];
    for (const v of PROVENANCES) {
      expect(goSrc, `go-server no longer defines ${v}`).toContain(`"${v}"`);
      expect(tsSrc, `onboarding.tsx no longer handles ${v}`).toContain(`'${v}'`);
    }
    // And no FIFTH value was invented on this side. Every string literal in the
    // FootprintProvenance union has to be one go-server publishes.
    const union = /type FootprintProvenance =([\s\S]*?);/.exec(tsSrc);
    expect(union, 'the FootprintProvenance union is gone').not.toBeNull();
    const declared = [...union![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(declared.sort()).toEqual([...PROVENANCES].sort());
  });

  it('the reference device is the machine go-server names, to the character', () => {
    // A footprint is a reading and a reading belongs to a machine. The desktop
    // prints this string at the user; go-server ships it as
    // `vram_reference_device`. Two copies of one fact, gated.
    const go = /ReferenceDevice = "([^"]+)"/.exec(goSrc);
    expect(go, 'detect.ReferenceDevice is gone').not.toBeNull();
    const ts = /const REFERENCE_DEVICE = '([^']+)'/.exec(tsSrc);
    expect(ts, 'REFERENCE_DEVICE is gone from onboarding.tsx').not.toBeNull();
    expect(ts![1]).toBe(go![1]);
  });

  it('each provenance key is a LITERAL t() argument, not a lookup table', () => {
    // scripts/i18n-gate.mjs reads t()'s first argument as a string literal. A
    // `Record<FootprintProvenance, string>` — the obvious way to write
    // `describeFootprint` — makes all four keys read as orphans and fails the
    // gate. This is the trap, pinned, because the obvious refactor reintroduces
    // it and the failure appears in a different file.
    const fn = /function describeFootprint\(([\s\S]*?)\n}/.exec(tsSrc);
    expect(fn, 'describeFootprint is gone').not.toBeNull();
    for (const key of [
      'model.vramMeasuredHere',
      'model.vramMeasuredElsewhere',
      'model.vramEstimated',
      'model.vramUnknownSource',
    ]) {
      expect(fn![1], `${key} is no longer a literal t() argument`).toContain(`t('${key}'`);
    }
    const backtickCall = 't(' + String.fromCharCode(96);
    expect(fn![1], 'a computed key crept in').not.toContain(backtickCall);
  });

  it('en and ar both carry all four, with the same placeholders', () => {
    const en = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'apps', 'desktop', 'src', 'locales', 'en', 'onboarding.json'), 'utf8'),
    ) as Record<string, string>;
    const ar = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'apps', 'desktop', 'src', 'locales', 'ar', 'onboarding.json'), 'utf8'),
    ) as Record<string, string>;
    const keys = [
      'model.vramMeasuredHere',
      'model.vramMeasuredElsewhere',
      'model.vramEstimated',
      'model.vramUnknownSource',
      'model.downloadStackSub',
    ];
    const placeholders = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
    for (const k of keys) {
      expect(en[k], `en is missing ${k}`).toBeTruthy();
      expect(ar[k], `ar is missing ${k}`).toBeTruthy();
      expect(placeholders(ar[k]), `${k}: ar interpolates different names`).toEqual(
        placeholders(en[k]),
      );
    }
    // P0-274 retired `{{count}}` from this sentence rather than leaving it at 1.
    expect(placeholders(en['model.downloadStackSub'])).toEqual(['name', 'vram']);
  });
});

// ---------------------------------------------------------------------------
// 5 — P0-274: the recommended download is derived, and cannot go stale
// ---------------------------------------------------------------------------

describe('the recommended download is one the product would pick (P0-274)', () => {
  const tsSrc = fs.readFileSync(ONBOARDING_SRC, 'utf8');
  const goSrc = fs.readFileSync(GO_CAPABILITY, 'utf8');

  /** go-server's derived exclusion list, read as text. */
  function neverRecommended(): string[] {
    const block = /var NeverRecommendedTags = \[\]string\{([\s\S]*?)\n}/.exec(goSrc);
    expect(block, 'detect.NeverRecommendedTags is gone — nothing was checked').not.toBeNull();
    return [...block![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  }

  /** The desktop's catalogue and the one rule, parsed out of the source. */
  const GIB = 1024 ** 3;
  const RUNTIME_OVERHEAD_BYTES = 1_073_741_824;
  const DEVICE_RESERVE_BYTES = 2_684_354_560;
  function catalogue(): Array<{ name: string; required: number }> {
    const start = tsSrc.indexOf('const MODEL_OPTIONS: ModelOption[] = [');
    expect(start).toBeGreaterThan(-1);
    const block = tsSrc.slice(start, tsSrc.indexOf('\n]', start));
    const rows: Array<{ name: string; required: number }> = [];
    for (const line of block.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('{ name:')) continue;
      const name = /name: '([^']+)'/.exec(t)![1];
      const size = Number(/sizeBytes: ([0-9_]+)/.exec(t)![1].replace(/_/g, ''));
      const vram = /vramBytes: ([0-9_]+)/.exec(t);
      rows.push({
        name,
        required: vram
          ? Number(vram[1].replace(/_/g, '')) + DEVICE_RESERVE_BYTES
          : size + RUNTIME_OVERHEAD_BYTES + DEVICE_RESERVE_BYTES,
      });
    }
    expect(rows.length).toBeGreaterThan(5);
    return rows;
  }

  /** What a stack-of-tags would offer on a card, under the desktop's rule. */
  function offeredBy(stack: string[], gib: number): string[] {
    const rows = catalogue();
    return stack.filter((tag) => {
      const row = rows.find((r) => r.name === tag);
      return row ? row.required <= gib * GIB : false;
    });
  }

  /** What the DERIVED recommendation offers: the last fitting row. */
  function derivedFor(gib: number): string[] {
    const rows = catalogue();
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].required <= gib * GIB) return [rows[i].name];
    }
    return [];
  }

  const CARD_SIZES_GIB = [4, 6, 8, 12, 16, 20, 24, 32, 48, 80];

  it('offers no never-recommended tag at any card size', () => {
    const never = new Set(neverRecommended());
    const bad: string[] = [];
    for (const gib of CARD_SIZES_GIB) {
      for (const tag of derivedFor(gib)) {
        if (never.has(tag)) bad.push(`${gib} GiB: ${tag}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('THE POSITIVE CONTROL: the list it replaced fails this at four card sizes', () => {
    // A gate that passes on the defect it was written for is decoration. The
    // historical constant, run through the same intersection.
    const OLD_STACK = ['gemma3:4b', 'gemma4:e4b', 'gemma4:26b'];
    const never = new Set(neverRecommended());
    const bad: string[] = [];
    for (const gib of CARD_SIZES_GIB) {
      for (const tag of offeredBy(OLD_STACK, gib)) {
        if (never.has(tag)) bad.push(`${gib} GiB: ${tag}`);
      }
    }
    // gemma3:4b from 6 GiB up, gemma4:26b from 24 GiB up. Both are tags
    // `selectModelForQuery` never selects on any machine.
    expect(bad.length).toBeGreaterThan(0);
    expect(bad.some((s) => s.endsWith('gemma3:4b'))).toBe(true);
    expect(bad.some((s) => s.endsWith('gemma4:26b'))).toBe(true);
  });

  it('the hand-typed stack is gone from the source, not merely unused', () => {
    // A dead constant is a constant somebody re-wires. The literal itself must
    // not be there -- and the search is over EXECUTABLE lines, because the
    // header above `recommendedStack` quotes the old declaration verbatim so a
    // reader can see what was removed. A gate that cannot tell a citation from
    // a rule is the gate that reports history as a regression.
    const executable = tsSrc
      .split(/\r?\n/)
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    expect(executable).not.toMatch(/const RECOMMENDED_STACK\s*=/);
    expect(tsSrc).toContain('function recommendedStack(');
  });

  it('the badge and the CTA are the same expression', () => {
    // P0-274's actual guarantee. `recommendedStack` delegates to
    // `bestFitIndex`, which is what draws the "Recommended" badge — so the two
    // cannot name different models, on any hardware, in any render.
    const fn = /function recommendedStack\(([\s\S]*?)\n}/.exec(tsSrc);
    expect(fn, 'recommendedStack is gone').not.toBeNull();
    expect(fn![1]).toContain('bestFitIndex(');
  });
});
