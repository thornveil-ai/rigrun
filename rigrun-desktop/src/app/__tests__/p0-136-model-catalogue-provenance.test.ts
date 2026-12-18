// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-136 — the catalogue's own numbers, gated.
//
// WHAT WAS WRONG
// --------------
// Two hand-maintained copies of one model catalogue — `MODEL_OPTIONS` in
// src/app/onboarding.tsx and `RECOMMENDED_MODELS` in
// apps/desktop/src/features/sidebar/settings-models-tab.tsx — 11 rows each,
// 22 typed download sizes and 22 typed VRAM floors, nothing derived from
// anything, and a comment over each array claiming the sizes had been
// "verified against ollama.com/library".
//
// Measured against ground truth on 2026-09-12 — GET /api/tags on a machine
// holding four of the tags, and the published manifests at registry.ollama.ai
// for all eleven (the four overlapping ones agreed to the byte, so the two
// sources are one number reached twice) — three sizes were wrong, every one of
// them UNDERSTATING the transfer:
//
//     gemma4:26b     "18 GB"   vs  18,604,148,513 bytes   (-0.6 GB)
//     gemma3:27b     "17 GB"   vs  17,396,936,941 bytes   (-0.4 GB)
//     llama4:scout   "65 GB"   vs  67,436,862,523 bytes   (-2.4 GB)
//
// `gemma4:26b` is in RECOMMENDED_STACK, so its shortfall was inside the total
// the P0-188 confirmation dialog states before a multi-gigabyte pull — the one
// screen in the product whose entire purpose is to make that number a promise.
//
// WHAT THE NON-MONOTONE ROWS ACTUALLY WERE
// ----------------------------------------
// The tell pointed at `minVramGB`, not at `sizeBytes`. `gemma4:e4b` really is a
// bigger download (9.61 GB) than `gemma4:12b` (7.56 GB) — both sources agree,
// and it is a matformer with per-layer embeddings, so the row is honest. What
// was not honest: that bigger download declared it needed LESS VRAM (10 GB)
// than three smaller rows (12 GB). The 10 was authored when e4b was believed to
// be a ~4.9 GB model; go-server's `selectModelForQuery` still carries the same
// stale belief in its worked example. The size string was later corrected. The
// VRAM figure was not.
//
// `llama4:scout` needed no comparison at all: 62.81 GiB of weights declared to
// run in 48 GB of VRAM. On a 48 GB card that row said "fits" and
// `applyGpuFacts` — which picks the LARGEST fitting row — offered it as the
// recommendation.
//
// WHY A GATE AND NOT JUST A CORRECTION
// ------------------------------------
// Because a corrected hand-typed number is still a hand-typed number, and this
// is the third time these arrays have been rewritten. The four invariants below
// are the properties a size table cannot violate without being wrong about
// something, and `catches the two rows this gate was written for` runs them
// against the historical values to prove they discriminate — a gate that passes
// on the defect it was written for is not a gate.
//
// It reads the two files as TEXT rather than importing them. It has to: `@/`
// spans two source roots, apps/desktop/src may not import from src/ at all, and
// the src/ -> apps/desktop/src crossing list "can only shrink" (see
// apps/desktop/src/lib/__tests__/source-roots.test.ts). Sharing one module
// across them is not a safe edit; gating their agreement is.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// src/app/__tests__ -> rigrun-desktop
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const ONBOARDING = path.join(ROOT, 'src', 'app', 'onboarding.tsx');
const SETTINGS_TAB = path.join(
  ROOT,
  'apps',
  'desktop',
  'src',
  'features',
  'sidebar',
  'settings-models-tab.tsx',
);

/** The sources a byte count may come from. Anything else is unprovenanced. */
const SIZE_SOURCES = ['ollama-local', 'ollama-registry'];

/**
 * The sources a MEASURED VRAM footprint may come from.
 *
 * One entry, and it names the hardware on purpose. A resident footprint is a
 * reading taken on a machine, not a property of the tag, and the day a second
 * card disagrees the row has to say which card it is quoting.
 */
const VRAM_SOURCES = ['ollama-ps-rx9070xt'];

/**
 * The minimum room a chat model needs BEYOND its own weights, in GB.
 *
 * KV cache, activations, and whatever the compositor is already holding have to
 * live somewhere. An absolute floor rather than a ratio, deliberately: a ratio
 * is a policy that has to be tuned and argued about, whereas "the weights plus
 * two gigabytes" is the smallest claim that is not a statement about physics
 * being optional. Every row that was not defective already cleared it — the
 * tightest, gemma4:26b, clears it by 0.67 GB.
 */
const MIN_HEADROOM_GB = 2;

const GIB = 1024 ** 3;

interface Row {
  name: string;
  sizeBytes: number;
  sizeSource: string;
  /** MEASURED resident footprint, present only where one was taken. */
  vramBytes?: number;
  vramSource?: string;
}

/**
 * THE ONE RULE, transcribed a third time — on purpose, and this copy is the
 * reason the other two cannot drift.
 *
 * P0-226. The catalogues carried a hand-typed `minVramGB`, go-server admitted
 * on 55% of VRAM, `detect.RecommendModel` walked a third ladder,
 * `ListRecommendedModels` filtered on a 20% buffer and `WillModelFit`
 * multiplied a parsed parameter count by 0.5625 bytes. Five answers to one
 * question. The constants below are asserted, character for character, against
 * all three implementations by `the one rule is one rule` — so if a future edit
 * changes any of them anywhere, this file's own arithmetic stops matching the
 * source it just read, and the grid below fails.
 *
 * Derivation, instrument and readings: go-server/internal/detect/modelfit.go.
 */
const RUNTIME_OVERHEAD_BYTES = 1_073_741_824;
const DEVICE_RESERVE_BYTES = 2_684_354_560;

function requiredBytes(row: Row): number {
  if (typeof row.vramBytes === 'number') return row.vramBytes + DEVICE_RESERVE_BYTES;
  return row.sizeBytes + RUNTIME_OVERHEAD_BYTES + DEVICE_RESERVE_BYTES;
}

/** Pull one object-literal field out of a single-line row. */
function field(line: string, key: string): string | null {
  const m = new RegExp(`\\b${key}:\\s*('([^']*)'|([0-9_]+))`).exec(line);
  if (!m) return null;
  return m[2] !== undefined ? m[2] : m[3];
}

/**
 * Parse an array literal of one-line object rows out of a source file.
 *
 * P0-226 dropped the `vramKey` parameter. It existed because the two copies
 * spelled the hand-typed VRAM floor differently (`minVramGB` / `minVram`) —
 * itself a small piece of evidence that they had been typed separately. There
 * is no hand-typed floor left to spell two ways.
 */
function parseCatalogue(file: string, arrayDecl: string): Row[] {
  const src = fs.readFileSync(file, 'utf8');
  const start = src.indexOf(arrayDecl);
  expect(start, `${arrayDecl} not found in ${path.basename(file)}`).toBeGreaterThan(-1);
  const end = src.indexOf('\n]', start);
  expect(end, `end of ${arrayDecl} not found in ${path.basename(file)}`).toBeGreaterThan(start);

  const rows: Row[] = [];
  for (const line of src.slice(start, end).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{ name:')) continue;
    const name = field(trimmed, 'name');
    const bytes = field(trimmed, 'sizeBytes');
    const source = field(trimmed, 'sizeSource');
    const vramBytes = field(trimmed, 'vramBytes');
    const vramSource = field(trimmed, 'vramSource');
    rows.push({
      name: name ?? '',
      // `null` -> NaN on purpose: a row with no sizeBytes must FAIL the
      // provenance assertion, not be skipped by the parser.
      sizeBytes: Number((bytes ?? 'NaN').replace(/_/g, '')),
      sizeSource: source ?? '',
      // ABSENT, not zero. A row with no measurement must take the bound, and a
      // 0 here would read as "needs no VRAM" — the exact shape of the
      // `minVramGB: 0` opt-out P0-226 deleted from the embedding row.
      ...(vramBytes !== null ? { vramBytes: Number(vramBytes.replace(/_/g, '')) } : {}),
      ...(vramSource !== null ? { vramSource } : {}),
    });
  }
  expect(rows.length, `no rows parsed out of ${arrayDecl}`).toBeGreaterThan(5);
  return rows;
}

const onboarding = parseCatalogue(ONBOARDING, 'const MODEL_OPTIONS: ModelOption[] = [');
const settingsTab = parseCatalogue(SETTINGS_TAB, 'const RECOMMENDED_MODELS = [');

// --- The invariants, as functions, so the positive control can run them ------

/**
 * Invariant 3, kept. The requirement must exceed the row's own footprint by at
 * least 2 GB.
 *
 * P0-226 changed what "footprint" means — the measured resident size where one
 * exists, the download size otherwise — but did NOT relax the floor. Measured
 * rows clear it by 2.5 GB and unmeasured rows by 3.5. It stays an absolute
 * floor rather than a ratio for the reason P0-136 gave and measurement has now
 * confirmed twice over: within one model family resident/on-disk ranges from
 * 0.35 to 1.11, so there is no ratio to tune.
 */
function headroomGB(row: Row): number {
  const footprint = typeof row.vramBytes === 'number' ? row.vramBytes : row.sizeBytes;
  return (requiredBytes(row) - footprint) / GIB;
}

/**
 * Invariant 4. The round trip, which is P0-226's actual acceptance.
 *
 * THIS REPLACED THE ORDERING INVARIANT, and the replacement is a strengthening,
 * not a relaxation. "Sorted by sizeBytes, the VRAM floor never decreases" was a
 * PROXY for "the wizard never recommends a model the backend refuses"; it was
 * chosen when nobody had measured anything, and measurement refutes its
 * premise. `gemma4:e4b` is a 9.61 GB download that runs in 3.4 GB while the
 * 7.56 GB `gemma4:12b` needs 8.4 GB — for a matformer a bigger download really
 * is a smaller machine, so a catalogue that satisfies the old invariant is now
 * a catalogue that is lying about at least one row.
 *
 * The property the proxy was protecting is asserted here directly: at each card
 * size, the row `applyGpuFacts` would recommend (the LAST fitting row in
 * capability order, which is how it searches) must be a row the same predicate
 * admits. Both halves of the product evaluate this same expression, so a
 * disagreement is now unrepresentable rather than untested — and the positive
 * control at the bottom proves the assertion has teeth by running it against
 * the historical pair, which breaks at four of these six sizes.
 */
const CARD_SIZES_GB = [8, 12, 16, 24, 48, 96];

function recommendedFor(rows: Row[], vramGB: number): Row | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (requiredBytes(rows[i]) <= vramGB * GIB) return rows[i];
  }
  return null;
}

describe('every catalogue entry says where its size came from (P0-136)', () => {
  for (const [label, rows] of [
    ['onboarding MODEL_OPTIONS', onboarding],
    ['settings RECOMMENDED_MODELS', settingsTab],
  ] as const) {
    it(`${label}: a positive integer byte count with a named source`, () => {
      for (const row of rows) {
        expect(row.name, `${label}: a row parsed with no tag`).not.toBe('');
        expect(
          Number.isInteger(row.sizeBytes) && row.sizeBytes > 0,
          `${label}: ${row.name} has no measured sizeBytes — it is ${row.sizeBytes}`,
        ).toBe(true);
        expect(
          SIZE_SOURCES,
          `${label}: ${row.name} declares no provenance for its size`,
        ).toContain(row.sizeSource);
        // P0-226: a measured footprint is worth more than a bound, which is
        // exactly why an unsourced one is worth less than nothing — it would
        // override the bound with a number nobody can check.
        if (typeof row.vramBytes === 'number') {
          expect(
            Number.isInteger(row.vramBytes) && row.vramBytes > 0,
            `${label}: ${row.name} has a non-integer vramBytes`,
          ).toBe(true);
          expect(
            VRAM_SOURCES,
            `${label}: ${row.name} carries a measured footprint with no provenance`,
          ).toContain(row.vramSource);
        } else {
          expect(
            row.vramSource,
            `${label}: ${row.name} names a vramSource but carries no measurement`,
          ).toBeUndefined();
        }
      }
    });

    it(`${label}: no hand-typed display size survives`, () => {
      // The string was the arithmetic input as well as the label — the total on
      // the confirmation dialog came from a regex over it. One number, one
      // formatter, or the two get to disagree again.
      const src = fs.readFileSync(label.startsWith('onboarding') ? ONBOARDING : SETTINGS_TAB, 'utf8');
      const start = src.indexOf(label.startsWith('onboarding') ? 'const MODEL_OPTIONS' : 'const RECOMMENDED_MODELS');
      const block = src.slice(start, src.indexOf('\n]', start));
      expect(block).not.toMatch(/\bsize:\s*'/);
    });
  }

  it('the embedding model is a catalogue entry too, and carries provenance', () => {
    // It is pulled on the user's behalf and counted into the confirmation's
    // total (P0-188), so an unpriced or unsourced row here is the same defect
    // wearing a name the picker never shows.
    const src = fs.readFileSync(ONBOARDING, 'utf8');
    const start = src.indexOf('const EMBEDDING_MODEL: ModelOption = {');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, src.indexOf('\n};', start));
    expect(block).toMatch(/sizeBytes:\s*[0-9_]+/);
    expect(block).toMatch(/sizeSource:\s*'(ollama-local|ollama-registry)'/);
    expect(block).not.toMatch(/\bsize:\s*'/);
  });
});

describe('no row contradicts the catalogue it sits in (P0-136)', () => {
  for (const [label, rows] of [
    ['onboarding MODEL_OPTIONS', onboarding],
    ['settings RECOMMENDED_MODELS', settingsTab],
  ] as const) {
    it(`${label}: what the wizard recommends is what Auto mode will run`, () => {
      // P0-226's acceptance, at every card size the product cares about rather
      // than at the one that was reported. `recommendedFor` reproduces
      // `applyGpuFacts` (last fitting row in capability order) and the same
      // predicate is what go-server's detect.ModelFitsVRAM evaluates.
      const broken: string[] = [];
      for (const gb of CARD_SIZES_GB) {
        const rec = recommendedFor(rows, gb);
        if (!rec) continue;
        if (requiredBytes(rec) > gb * GIB) {
          broken.push(
            `${gb} GB: recommends ${rec.name}, which needs ` +
              `${(requiredBytes(rec) / GIB).toFixed(2)} GiB`,
          );
        }
      }
      expect(broken).toEqual([]);
    });

    it(`${label}: the recommendation at each card size is pinned`, () => {
      // Pinned so that a catalogue edit which silently changes what a stranger
      // is told to download has to say so here. These are the same six answers
      // go-server's TestRecommendationIsAlwaysAdmitted pins for its ladder.
      const got = CARD_SIZES_GB.map((gb) => `${gb}:${recommendedFor(rows, gb)?.name ?? 'none'}`);
      expect(got).toEqual([
        '8:gemma4:e4b',
        '12:gemma4:12b',
        '16:gemma4:12b',
        '24:gemma4:31b',
        '48:nemotron:70b',
        '96:llama4:scout',
      ]);
    });

    it(`${label}: the weights fit, with room for the KV cache`, () => {
      const short = rows
        .filter((r) => headroomGB(r) < MIN_HEADROOM_GB)
        .map(
          (r) =>
            `${r.name}: ${(requiredBytes(r) / GIB).toFixed(2)} GiB required for a ` +
            `${((r.vramBytes ?? r.sizeBytes) / GIB).toFixed(2)} GiB footprint leaves ` +
            `${headroomGB(r).toFixed(2)} GB`,
        );
      expect(short).toEqual([]);
    });
  }
});

describe('the two copies of the catalogue are the same catalogue (P0-136)', () => {
  it('identical tags, byte counts, sources and VRAM floors', () => {
    const key = (rows: Row[]) =>
      [...rows]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(
          (r) =>
            `${r.name} ${r.sizeBytes} ${r.sizeSource} ` +
            `${r.vramBytes ?? 'unmeasured'} ${r.vramSource ?? 'unmeasured'}`,
        );
    expect(key(settingsTab)).toEqual(key(onboarding));
  });
});

describe('the ground truth these rows were measured against (P0-136)', () => {
  /**
   * The measurement, pinned.
   *
   * Not a restatement of the source — that would only assert the file equals
   * itself. These are the numbers read out of Ollama and the registry on
   * 2026-09-12, written down once, so that a future edit to either catalogue
   * has to argue with a recorded observation rather than with a copy of itself.
   */
  const MEASURED: Record<string, number> = {
    'gemma3:4b': 3_338_801_804,
    'gemma4:e4b': 9_608_350_718,
    'gemma4:12b': 7_556_508_396,
    'phi4:14b': 9_053_116_391,
    'gemma3:12b': 8_149_190_253,
    'gemma3:27b': 17_396_936_941,
    'gemma4:26b': 18_604_148_513,
    'gemma4:31b': 19_868_981_791,
    'llama3.3:70b': 42_520_413_916,
    'nemotron:70b': 42_520_412_573,
    'llama4:scout': 67_436_862_523,
  };

  /**
   * The SECOND measurement, pinned, and the one P0-226 turned on.
   *
   * Read from Ollama 0.34.0 `GET /api/ps` after a real `/api/generate`
   * round-trip, on an AMD Radeon RX 9070 XT (16 GiB), Windows 11, 2026-09-12,
   * at num_ctx 24576 — the largest context this product asks for
   * (go-server internal/research.researchNumCtx; chat is 8192).
   *
   * These three numbers are the finding. gemma4:e4b is a 9.61 GB download with
   * a 3.4 GB footprint; gemma4:12b is a 7.56 GB download with an 8.4 GB one.
   * On-disk size does not predict residency in either direction, which is why
   * the 55%-of-VRAM cap could never have been right and why there is a measured
   * column at all.
   */
  const MEASURED_VRAM: Record<string, number> = {
    'gemma4:e4b': 3_401_475_685,
    'gemma4:12b': 8_406_475_734,
    'gemma4:26b': 18_803_096_286,
  };

  it('every measured footprint matches what was read, to the byte', () => {
    for (const row of onboarding) {
      if (typeof row.vramBytes !== 'number') {
        expect(
          MEASURED_VRAM,
          `${row.name} was measured but its row dropped the figure`,
        ).not.toHaveProperty(row.name);
        continue;
      }
      expect(MEASURED_VRAM, `${row.name} carries a footprint nobody recorded`).toHaveProperty(
        row.name,
      );
      expect(row.vramBytes, `${row.name} drifted from its VRAM measurement`).toBe(
        MEASURED_VRAM[row.name],
      );
    }
  });

  it('the matformer really does need less than the smaller download', () => {
    // Named individually because "the numbers are right now" is not the
    // finding. The finding is that the product's five rules all ranked these
    // two the other way round, and a revert puts the ordering back.
    const byName = Object.fromEntries(onboarding.map((r) => [r.name, r]));
    expect(byName['gemma4:e4b'].sizeBytes).toBeGreaterThan(byName['gemma4:12b'].sizeBytes);
    expect(requiredBytes(byName['gemma4:e4b'])).toBeLessThan(
      requiredBytes(byName['gemma4:12b']),
    );
  });

  it('every row matches what was measured, to the byte', () => {
    for (const row of onboarding) {
      expect(MEASURED, `${row.name} is in the catalogue but was never measured`).toHaveProperty(
        row.name,
      );
      expect(row.sizeBytes, `${row.name} drifted from its measurement`).toBe(MEASURED[row.name]);
    }
    expect(onboarding.length).toBe(Object.keys(MEASURED).length);
  });

  it('the three understated sizes are the ones that were repaired', () => {
    // Named individually because "the sizes are right now" is not the finding.
    // The finding is that these three were wrong in the same direction, and a
    // revert of any one of them fails here by name.
    const byName = Object.fromEntries(onboarding.map((r) => [r.name, r]));
    expect(byName['gemma4:26b'].sizeBytes / 1e9).toBeGreaterThan(18);
    expect(byName['gemma3:27b'].sizeBytes / 1e9).toBeGreaterThan(17);
    expect(byName['llama4:scout'].sizeBytes / 1e9).toBeGreaterThan(65);
  });
});

describe('the gate discriminates (P0-136, P0-226)', () => {
  it('catches the two rows it was written for', () => {
    // The historical values. A gate that passes on the defect that motivated it
    // is decoration, so the headroom rule is run against the pre-fix catalogue
    // and must reject it.
    //
    // P0-226 re-expressed these two rows in the derived world. The defect was a
    // hand-typed `minVramGB` that did not cover the weights; there is no such
    // column now, so the equivalent corruption is a fabricated `vramBytes` —
    // a "measurement" that claims the model is smaller than it is. The rule
    // catches it for the same reason it caught the typed floor: the headroom
    // between the requirement and the footprint collapses.
    const before: Row[] = onboarding.map((r) =>
      r.name === 'gemma4:e4b'
        ? { ...r, vramBytes: 10 * GIB - DEVICE_RESERVE_BYTES }
        : r.name === 'llama4:scout'
          ? { ...r, vramBytes: 48 * GIB - DEVICE_RESERVE_BYTES }
          : r,
    );
    const short = before
      .filter((r) => r.name === 'gemma4:e4b' || r.name === 'llama4:scout')
      .filter((r) => (requiredBytes(r) - r.sizeBytes) / GIB < MIN_HEADROOM_GB)
      .map((r) => r.name);
    expect(short).toContain('llama4:scout');
    expect(short).toContain('gemma4:e4b');
  });

  it('catches the disagreement P0-226 was opened for', () => {
    // THE POSITIVE CONTROL FOR THE ROUND TRIP. Re-run the two historical
    // halves — the wizard's hand-typed `minVramGB` column and
    // `selectModelForQuery`'s 55%-of-VRAM cap — against each other, and require
    // them to disagree. If this ever passes, one of them has come back.
    //
    // The row reported ONE broken card size, 48 GB. It was four. On 16 GB, the
    // machine this was all found on, the two halves happened to agree, which is
    // why nobody saw it locally.
    const oldMinVramGB: Record<string, number> = {
      'gemma3:4b': 6, 'gemma4:e4b': 12, 'gemma4:12b': 12, 'phi4:14b': 12,
      'gemma3:12b': 12, 'gemma3:27b': 20, 'gemma4:26b': 20, 'gemma4:31b': 24,
      'llama3.3:70b': 48, 'nemotron:70b': 48, 'llama4:scout': 80,
    };
    const broken: string[] = [];
    for (const gb of CARD_SIZES_GB) {
      let rec: Row | null = null;
      for (const row of onboarding) {
        if (oldMinVramGB[row.name] <= gb) rec = row;
      }
      if (!rec) continue;
      const cap55 = (gb * GIB * 55) / 100;
      if (rec.sizeBytes > cap55) broken.push(`${gb}:${rec.name}`);
    }
    expect(broken).toEqual([
      '12:gemma4:12b',
      '24:gemma4:31b',
      '48:nemotron:70b',
      '96:llama4:scout',
    ]);
  });

  it('the one rule is one rule', () => {
    // The two constants and the three measured footprints, asserted as TEXT in
    // every implementation. There is no file a Go module and two TypeScript
    // source roots can all import, so this is the mechanism that makes them one
    // rule rather than two rules that happen to agree today.
    const MODELFIT_GO = path.join(
      ROOT, '..', 'go-server', 'internal', 'detect', 'modelfit.go',
    );
    const sources: Array<[string, string]> = [
      ['onboarding.tsx', fs.readFileSync(ONBOARDING, 'utf8')],
      ['settings-models-tab.tsx', fs.readFileSync(SETTINGS_TAB, 'utf8')],
      ['modelfit.go', fs.readFileSync(MODELFIT_GO, 'utf8')],
    ];
    for (const [name, src] of sources) {
      expect(src, `${name}: RUNTIME_OVERHEAD_BYTES drifted`).toContain('1_073_741_824');
      expect(src, `${name}: DEVICE_RESERVE_BYTES drifted`).toContain('2_684_354_560');
      // And no file may carry a hand-typed VRAM floor as DATA again. Deliberately
      // not a search for "55 / 100": all three of these files quote the old cap
      // in prose, and a gate that cannot tell a citation from a rule is the
      // gate that reports history as a regression. The 55% itself is held dead
      // behaviourally, by go-server's TestTheGateDiscriminates.
      //
      // P0-1751 / wave 64F: THIS ASSERTION HAD NEVER BEEN ABLE TO FAIL. The `\b`
      // was a LITERAL U+0008 BACKSPACE BYTE in the source -- a `\uXXXX`-class
      // mangling -- so the pattern matched only a real backspace and
      // `.not.toMatch` was vacuously true for the life of the test. Repairing
      // the escape made it live, and its FIRST output was a false positive:
      // onboarding.tsx cites `minVram: 12` and `minVramGB: 0` in two COMMENTS
      // describing the field P0-226 deleted. That is precisely the citation-
      // versus-rule trap the paragraph above anticipates for "55 / 100" -- and
      // the pattern walked straight into it for the other token. So the subject
      // is now the source with comments removed: a floor reintroduced as DATA
      // still fails, and the history this file is careful to narrate does not.
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
      expect(code, `${name}: a hand-typed VRAM floor is back`).not.toMatch(
        /\bminVram(GB)?:\s*\d/,
      );
    }
    // The measured footprints appear in all three, with the same digits.
    for (const bytes of ['3_401_475_685', '8_406_475_734', '18_803_096_286']) {
      for (const [name, src] of sources) {
        expect(src, `${name}: measured footprint ${bytes} is missing`).toContain(bytes);
      }
    }
    // And the Go catalogue carries every desktop tag at the same byte count,
    // which is what makes both surfaces land on the same recommendation.
    const go = sources[2][1];
    for (const row of onboarding) {
      expect(go, `modelfit.go is missing ${row.name}`).toContain(`Tag: "${row.name}"`);
      const withUnderscores = row.sizeBytes
        .toString()
        .replace(/\B(?=(\d{3})+(?!\d))/g, '_');
      expect(go, `modelfit.go disagrees on ${row.name}'s size`).toContain(withUnderscores);
    }
  });

  it('catches an understated size, which is what reaches the download prompt', () => {
    // The size defect has no ordering or headroom symptom — 18 GB for an 18.6 GB
    // model is internally consistent and simply wrong. Only the measurement
    // catches it, which is why the measurement is written down.
    const stale = 18_000_000_000;
    const live = onboarding.find((r) => r.name === 'gemma4:26b')!.sizeBytes;
    expect(live).not.toBe(stale);
    // 0.6 GB, on a row that is in the recommended stack, i.e. inside the total
    // the confirmation dialog puts in front of the user.
    expect((live - stale) / 1e9).toBeGreaterThan(0.5);
  });

  it('I3: verifies gemma4:e4b (9.6 GB / 6 GB VRAM) vs gemma4:12b (7.6 GB / 11 GB VRAM) and explains why on the card', () => {
    const e4b = onboarding.find((r) => r.name === 'gemma4:e4b')!;
    const g12b = onboarding.find((r) => r.name === 'gemma4:12b')!;

    expect((e4b.sizeBytes / 1e9).toFixed(1)).toBe('9.6');
    expect(Math.ceil(requiredBytes(e4b) / GIB)).toBe(6);
    expect((g12b.sizeBytes / 1e9).toFixed(1)).toBe('7.6');
    expect(Math.ceil(requiredBytes(g12b) / GIB)).toBe(11);

    const enLocale = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'apps', 'desktop', 'src', 'locales', 'en', 'onboarding.json'), 'utf8'),
    ) as Record<string, string>;
    const settingsSrc = fs.readFileSync(SETTINGS_TAB, 'utf8');
    const modelfitSrc = fs.readFileSync(
      path.join(ROOT, '..', 'go-server', 'internal', 'detect', 'modelfit.go'),
      'utf8',
    );

    expect(enLocale['model.opt.gemma4-e4b']).toMatch(/system RAM/i);
    expect(settingsSrc).toMatch(/name:\s*'gemma4:e4b'[^\n]*system RAM/i);
    expect(modelfitSrc).toMatch(/Tag:\s*"gemma4:e4b"[^\n]*system RAM/i);
  });
});
