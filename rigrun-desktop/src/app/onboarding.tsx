// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
// FINISH.md P0-71. The wizard's backend calls used bare `fetch` and carried no
// Authorization header, so every one of them 401s the moment the server stops
// being started with `-no-auth`. They go through the shared client now, which
// is the only place that knows how to resolve a token (pre-shared bearer for an
// operator-owned server, else the JWT from the local-owner sign-in) and the only
// place that handles a 401 by refreshing rather than by guessing.
//
// This is a cross-root import, enumerated in
// apps/desktop/src/lib/__tests__/source-roots.test.ts alongside the ones
// page.tsx, api-init.tsx and artifacts/page.tsx already have. `backendBase`
// below is still NOT imported from here, and that is not merely the cross-root
// argument: api.ts answers for the SAVED configuration, and during onboarding
// the address that matters is the one currently in the form, which nothing has
// saved yet. Hence `baseUrl:` on every call below.
import { apiFetch, apiFetchRaw, apiErrorStatus } from '@/lib/api';
// FINISH.md P3-43. The entire first run was hardcoded English -- 93 strings,
// the single largest entry in the i18n baseline -- in a product whose language
// selector is behind Settings, which a person cannot open until setup is done.
// Every string this file renders now comes from the `onboarding` namespace, and
// the file is on i18n-gate's I18N_CONVERTED list so it cannot regrow one.
import { useTranslation } from '@/lib/use-translation';
// ...and the selector itself is rendered on screen one, because a translation
// nobody can reach is the same defect as an unwired locale file. This is the
// SAME control Settings renders, not a copy: a second language picker would be
// another built-but-never-joined pair.
import { LanguageSelector } from '@/features/sidebar/language-selector';
// P0-1043: the focus trap every OTHER dialog in this app already uses. It
// focuses the first control inside the dialog, cycles Tab within it, restores
// focus on close, and registers the modal layer the global key handlers check.
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { markSetupIncomplete, clearSetupIncomplete, setupReasonFor } from '@/app/setup-status';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';
// FINISH.md P0-129. THE preference writer, and the only thing in the renderer
// that knows `backend_bearer_token` and `openrouter_api_key` are credentials.
// This file and settings-backend-tab.tsx each had their own copy of prefGet/
// prefSet/prefDelete and both leaked a secret to plaintext localStorage out of
// an empty catch; a policy about credentials cannot be written twice, for the
// same reason P3-206 gives about the retry policy. Cross-root, enumerated in
// apps/desktop/src/lib/__tests__/source-roots.test.ts alongside `@/lib/api`,
// which this file already crosses for exactly the same "one implementation"
// reason.
import {
  readPreference,
  writePreference,
  deletePreference,
  isElectronAvailable,
  SecretStorageUnavailableError,
} from '@/lib/preference-store';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface OnboardingProps {
  onComplete: () => void;
}

type Step = 'welcome' | 'configure' | 'ollama-setup' | 'model-select' | 'model-download' | 'ready';

type ModelPreference = 'local' | 'cloud' | 'auto';

interface ModelOption {
  name: string;
  /**
   * The Ollama tag, spelled the way a person would type it. NOT translated,
   * for the same reason `SUPPORTED_LANGUAGES.nativeName` is not: it is an
   * identifier a user has to be able to match against ollama.com and against
   * `ollama list` output, and a translated one would match neither.
   */
  displayName: string;
  /**
   * DOWNLOAD size in BYTES, MEASURED. This is NOT the number the fit check
   * compares — see `requiredVramGB` below, and P0-134 for what happens when a
   * screen shows one number and compares another.
   *
   * FINISH.md P0-136. This was `size: string` — a hand-typed "18 GB" per row,
   * in TWO files, with a comment claiming each had been "verified against
   * ollama.com/library". Three of them were not, all three understating the
   * transfer: `gemma4:26b` said 18 GB against a manifest of 18,604,148,513
   * bytes, `llama4:scout` said 65 GB against 67,436,862,523, and `gemma3:27b`
   * said 17 GB against 17,396,936,941. `gemma4:26b` is in RECOMMENDED_STACK, so
   * its shortfall was in the number the download confirmation puts in front of
   * a user before a multi-gigabyte pull.
   *
   * Bytes, not a string, because the string was ALSO being parsed back into a
   * number — `downloadSizeGB` ran a regex over it to build that total. A
   * display string that is secretly the arithmetic input is a second place for
   * the two to disagree. The string is now derived from this, by one formatter.
   */
  sizeBytes: number;
  /**
   * Where `sizeBytes` came from. Required, so that no row can be added without
   * one — see `p0-136-model-catalogue-provenance.test.ts`.
   *
   *   'ollama-local'    read from an installed copy via GET /api/tags on a
   *                     machine that has the tag. The strongest evidence there
   *                     is: it is the byte count Ollama itself reports for the
   *                     blobs on disk.
   *   'ollama-registry' the sum of the layer sizes in the published manifest at
   *                     registry.ollama.ai. This is what a pull will transfer.
   *
   * Both were re-read on 2026-09-12; the four tags carrying 'ollama-local' were
   * cross-checked against the registry and agreed to the byte.
   */
  sizeSource: SizeSource;
  /**
   * VRAM the model needs to run, in GB, INCLUDING runtime headroom: weights,
   * KV cache, activations, and whatever the compositor already holds. It is
   * therefore larger than `sizeBytes` and is authored per row, not derived from
   * it — but it is GATED against it, which is how two rows that had drifted
   * were found. See the invariants on MODEL_OPTIONS below.
   */
  /**
   * MEASURED resident footprint in VRAM, in BYTES, at num_ctx 24576 — the
   * largest context this product asks for. Present ONLY for tags that were
   * actually loaded and observed; `undefined` means nobody has measured it and
   * `requiredVramBytes` falls back to the stated BOUND, never to a guess.
   *
   * P0-226 exists because this column did not. Both the wizard's old
   * `minVramGB` and go-server's old 55%-of-VRAM cap computed over `sizeBytes`,
   * the DOWNLOAD size, which measurement shows does not predict residency in
   * either direction within one model family — see go-server
   * internal/detect/modelfit.go for the readings and the derivation.
   */
  vramBytes?: number;
  /** Where `vramBytes` came from. Required whenever `vramBytes` is present. */
  vramSource?: 'ollama-ps-rx9070xt';
}

/** How a row's `sizeBytes` was established. See `ModelOption.sizeSource`. */
type SizeSource = 'ollama-local' | 'ollama-registry';

/**
 * WHERE the VRAM figure a fit verdict was computed from actually came from.
 *
 * FINISH.md P0-275. These four strings are go-server's
 * `detect.FootprintProvenance`, spelled identically, and that is load-bearing
 * rather than tidy: `GET /v1/models/local` publishes one of them per installed
 * model as `vram_source`, and this screen renders the server's answer
 * VERBATIM where it has one. A fifth value invented here, or four collapsed
 * into two, would be this renderer overwriting a measurement with a summary.
 *
 * The four are genuinely different claims and the difference is the whole
 * point of showing them:
 *
 *   measured-on-this-device        this machine loaded this exact blob and
 *                                  `GET /api/ps` reported what the runtime
 *                                  allocated. The only one that is a fact
 *                                  about the reader's own hardware.
 *   measured-on-reference-device   a real reading, taken on REFERENCE_DEVICE
 *                                  below. Honest, and not about this user.
 *   upper-bound-from-download-size download size + runtime overhead. A bound,
 *                                  not knowledge. P0-274's knife edge —
 *                                  gemma4:26b missing a 20 GiB card by 0.06% —
 *                                  is what a bound looks like when it is
 *                                  rendered as though it were a measurement.
 *   unknown                        nothing answered. Rendered as unknown; it
 *                                  is never rounded to one of the other three.
 *
 * P0-134's lesson was that disclosure beats arithmetic. This is that lesson one
 * level up: the arithmetic on this screen has been right since P0-226, and a
 * stranger about to spend forty minutes and forty gigabytes still could not
 * tell whether the number it was right about had been measured on their card.
 */
type FootprintProvenance =
  | 'measured-on-this-device'
  | 'measured-on-reference-device'
  | 'upper-bound-from-download-size'
  | 'unknown';

/**
 * The hardware `MODEL_OPTIONS`' measured `vramBytes` column was read on.
 *
 * Named, not "a reference GPU", because a footprint is a reading and a reading
 * belongs to a machine (P3-439: a registry sum shipped labelled `ollama-local`
 * for a year and only the digest could tell). It is the same string as
 * go-server `detect.ReferenceDevice`, which is what `vram_reference_device`
 * carries on the wire, and p0-136-model-catalogue-provenance.test.ts asserts
 * the two are byte-identical so this copy cannot drift.
 */
const REFERENCE_DEVICE = 'AMD Radeon RX 9070 XT (16 GiB), Ollama 0.34.0';

/**
 * Just the CARD out of `REFERENCE_DEVICE` -- FINISH.md P3-1003.
 *
 * DERIVED, never retyped: the two would drift the first time the reference
 * machine's driver or Ollama version changed, and a stale copy here would
 * silently stop matching and the defect would come back with nothing red.
 * Everything from the first " (" onward is the VRAM figure and the engine
 * version, neither of which is part of "is this the same model of card".
 */
const REFERENCE_DEVICE_CARD = REFERENCE_DEVICE.split(' (')[0];

/**
 * A footprint THIS machine measured, as `GET /v1/models/local` reports it.
 *
 * Keyed by tag, built only from rows whose `vram_source` is
 * `measured-on-this-device`. Every other provenance the endpoint can return is
 * something this file already derives from the same rule over the same
 * numbers, so taking those back off the wire would add a unit conversion and
 * no knowledge. This is the one thing the renderer cannot know on its own.
 */
interface MeasuredHere {
  /** Total VRAM the row needs, in bytes, INCLUDING the device reserve. */
  requiredBytes: number;
}

type FootprintMap = ReadonlyMap<string, MeasuredHere>;

/** The empty map, shared, so an unmeasured render does not allocate one. */
const NO_FOOTPRINTS: FootprintMap = new Map();

/**
 * The measured byte count as a download size a person reads.
 *
 * GB decimal (1e9), which is what Ollama and ollama.com print, NOT GiB — the
 * two differ by 7% and at 67 GB that is 4.6 GB of difference in a number this
 * app uses to ask for consent to a transfer. One decimal place, always, so that
 * `sizeBytes` and the rendered string cannot drift the way "9 GB" had drifted
 * from 9,053,116,391 bytes.
 */
function formatDownloadSize(sizeBytes: number): string {
  return `${(sizeBytes / 1e9).toFixed(1)} GB`;
}

/**
 * FINISH.md P3-1009 -- `/health`'s status identifiers, as a sentence.
 *
 * The Ready step printed `health.cloudStatus` and `health.ollamaStatus`
 * verbatim, so the last screen of onboarding said **`not_configured`** to a
 * stranger. There are exactly five values the server can send -- `ok`,
 * `unavailable` and `not_configured` for `ollama_status` (server.go:7483-7491)
 * and `configured` / `not_configured` for `cloud_status` (server.go:7524-7526)
 * -- and all five are named here.
 *
 * THE FALLBACK IS THE POINT, and it returns the RAW STRING rather than a
 * shrug: a value this table has not been taught is still evidence, and
 * replacing it with "Unknown" would hide a new server state behind a word that
 * looks deliberate. That is the `detected by {source}` lesson from
 * discovery-ledger.tsx -- a label on something nobody recognised is worse than
 * the thing itself.
 */
/**
 * FINISH.md P3-2705 -- the chat engine's state, as a sentence.
 *
 * Every key is a LITERAL. A key assembled from a template string is
 * invisible to `scripts/i18n-gate.mjs`, which resolves the literal argument
 * of `t()`: the four state keys would be filed as orphans and a missing
 * Arabic translation would go undetected. That is why `humanHealthStatus`
 * below is a switch too, and it is the reason to keep this one.
 *
 * The model is named only for the two states where one is ANSWERING. For
 * `searching` and `none` a model name would describe something that is not
 * serving, which is the confusion this row is about.
 */
/**
 * What the readiness check is doing right now -- FINISH.md P3-200.
 *
 * Literal keys, for the reason spelled out on `chatEngineSentence` below:
 * i18n-gate resolves the literal argument of `t()` and a key built from a
 * template string is invisible to it in both directions.
 *
 * `ready.testing` is kept as the `health` phase rather than deleted -- it
 * is the sentence that was already there and it is still the true one for
 * the first few milliseconds. The two that follow are new because they are
 * the ones a user was left without.
 */
function readinessPhaseSentence(
  t: (key: string, vars?: Record<string, unknown>) => string,
  phase: 'health' | 'models' | 'answer',
): string {
  switch (phase) {
    case 'models':
      return t('ready.testingModels');
    case 'answer':
      // The bound is READ from the constant, never retyped. A sentence
      // promising 45 seconds beside a deadline someone later moved is the
      // stale-published-figure defect this repository files most often.
      return t('ready.testingAnswer', {
        seconds: Math.round(READINESS_PROBE_TIMEOUT_MS / 1000),
      });
    default:
      return t('ready.testing');
  }
}
function chatEngineSentence(
  t: (key: string, vars?: Record<string, unknown>) => string,
  state: HealthResult['chatEngineState'],
  model: string | undefined,
): string {
  switch (state) {
    case 'ready':
      return model ? t('ready.chatEngineAnswering', { model }) : t('ready.chatEngineReady');
    case 'adopted':
      return model
        ? t('ready.chatEngineAdoptedModel', { model })
        : t('ready.chatEngineAdopted');
    case 'searching':
      return t('ready.chatEngineSearching');
    case 'none':
      return t('ready.chatEngineNone');
    default:
      return '';
  }
}

function humanHealthStatus(t: (key: string) => string, raw: string): string {
  switch (raw) {
    case 'ok': return t('ready.statusOk');
    case 'unavailable': return t('ready.statusUnavailable');
    case 'configured': return t('ready.statusConfigured');
    case 'not_configured': return t('ready.statusNotConfigured');
    default: return raw;
  }
}

/**
 * How much VRAM a row needs. The single definition of the compared quantity —
 * and, since P0-226, the ONLY one in the product.
 *
 * P0-134's second defect was disclosure: `Gemma 4 12B — 7.6 GB — Exceeds VRAM`
 * against a stated 8 GB budget compared `minVram: 12`, a field the screen never
 * showed. That was fixed by rendering both operands. P0-226 is the defect
 * underneath it: `minVramGB` was HAND-TYPED, go-server admitted on 55% of VRAM,
 * `detect.RecommendModel` walked a third ladder, `ListRecommendedModels`
 * filtered on a 20% buffer and `WillModelFit` multiplied a parsed parameter
 * count by 0.5625 bytes. Five answers to one question, none of them measured.
 *
 * THE CONSTANTS BELOW ARE DERIVED FROM READINGS, NOT CHOSEN. The full account —
 * instrument, hardware, the per-context sweep and the arithmetic — lives in
 * go-server/internal/detect/modelfit.go, which this file is gated against by
 * __tests__/p0-136-model-catalogue-provenance.test.ts. In short: Ollama 0.34.0
 * `GET /api/ps` after a real generation, on an AMD Radeon RX 9070 XT (16 GiB),
 * 2026-09-12.
 *
 *   - RUNTIME_OVERHEAD_BYTES (1 GiB) is the largest observed excess of resident
 *     footprint over download size — gemma4:12b at num_ctx 24576, +849,967,338
 *     bytes — rounded up. It is applied ONLY to rows with no `vramBytes`, where
 *     it is an upper bound on what the runtime adds to the weights.
 *   - DEVICE_RESERVE_BYTES (2.5 GiB) is what the runtime itself declines to
 *     use: asked to load gemma4:26b on that 16 GiB card, Ollama placed
 *     14,445,518,518 bytes and left 2,734,350,666 free, spilling the rest to
 *     the CPU. Rounded down.
 *
 * WHY THERE IS NO RATIO. Within one model family, resident/on-disk measured
 * 0.35 (gemma4:e4b — a 9.61 GB download that runs 100% on GPU in 3.4 GB), 1.11
 * (gemma4:12b — resident EXCEEDS the download) and 0.99 (gemma4:26b). A 3.2x
 * spread. No multiplier expresses that, which is why the 55% could never have
 * been right and why measured rows are a table.
 *
 * WHY KV CACHE IS NOT A TERM HERE. Swept across the context lengths this
 * product uses (2048 -> 24576; chat is 8192, research reaches 24576) the
 * footprint moved by under 0.4 GB on all three models. It is inside the
 * overhead constant, not a variable the rule needs.
 */
const GIB = 1024 ** 3;
const RUNTIME_OVERHEAD_BYTES = 1_073_741_824;
const DEVICE_RESERVE_BYTES = 2_684_354_560;

/**
 * The requirement AND where it came from, as one value.
 *
 * FINISH.md P0-275. They are returned together because the alternative is two
 * expressions that can disagree, which is P0-134's defect exactly: one number
 * rendered, another compared. Here it would be a number computed from a bound
 * and a label saying it was measured.
 *
 * The branch order is go-server `detect.RequiredVRAMBytesForBlob`'s, step for
 * step, and the provenance each branch returns is the one that function
 * returns from the same branch:
 *
 *   1. a reading THIS machine took of THIS blob   -> measured-on-this-device
 *   2. the shipped MeasuredFootprintBytes table   -> measured-on-reference-device
 *   3. zero bytes in, zero bytes out              -> unknown
 *   4. the stated upper bound                     -> upper-bound-from-download-size
 *
 * DELIBERATE UNREACHABLE BRANCH, registered rather than left to be found.
 * Step 3 cannot fire on this screen and is kept anyway. `MODEL_OPTIONS` is
 * gated to positive integer `sizeBytes` by
 * p0-136-model-catalogue-provenance.test.ts, so no row in this file reaches it,
 * and `loadMeasuredFootprints` only stores rows with a positive measured
 * figure, so the wire does not reach it either. It is here for two reasons and
 * deleting it would be wrong for both:
 *
 *   - go-server DOES take this branch (an OpenAI-compatible backend's
 *     /v1/models publishes no size), and this rule is a transcription of that
 *     one. A transcription missing a branch is a transcription that disagrees.
 *   - "unknown" has to be a value the rule can PRODUCE rather than a case the
 *     caller invents at the render site. P0-163's defect was collapsing it into
 *     a number; a rule with no way to say it invites exactly that.
 *
 * So this screen renders three of the four provenances today, and the fourth
 * is unreachable because of what the catalogue guarantees rather than because
 * it was left out. It is NOT rendered as "estimated": a row with no figure and
 * a row with a bound are different claims, which is the whole point of P0-275.
 */
function requiredVram(
  model: ModelOption,
  measured: FootprintMap = NO_FOOTPRINTS,
): { bytes: number; provenance: FootprintProvenance } {
  const here = measured.get(model.name);
  if (here) {
    return { bytes: here.requiredBytes, provenance: 'measured-on-this-device' };
  }
  if (typeof model.vramBytes === 'number') {
    return {
      bytes: model.vramBytes + DEVICE_RESERVE_BYTES,
      provenance: 'measured-on-reference-device',
    };
  }
  if (!(model.sizeBytes > 0)) {
    return { bytes: 0, provenance: 'unknown' };
  }
  return {
    bytes: model.sizeBytes + RUNTIME_OVERHEAD_BYTES + DEVICE_RESERVE_BYTES,
    provenance: 'upper-bound-from-download-size',
  };
}

function requiredVramBytes(model: ModelOption, measured?: FootprintMap): number {
  return requiredVram(model, measured).bytes;
}

/**
 * The same requirement in whole GB, for DISPLAY only.
 *
 * Rounded UP, so the number on screen is never smaller than the number that was
 * compared. The comparison itself is in bytes — rounding before comparing is
 * how a 7.6-vs-8 argument starts.
 */
function requiredVramGB(model: ModelOption, measured?: FootprintMap): number {
  return Math.ceil(requiredVramBytes(model, measured) / GIB);
}

/** Whether a model fits — with UNKNOWN as a first-class answer. */
type VramFit = 'fits' | 'exceeds' | 'unknown';

/**
 * `availableVramGB` is `null` when the backend could not measure this machine.
 * Unknown is NOT 'exceeds' and NOT 'fits'. P3-33 and P3-34 are the same mistake
 * in opposite directions: a failed detection defaulted to a plausible number,
 * every model then "exceeded" it, the resulting empty missing-list rendered as
 * a green "All recommended models installed" — on a machine with no models.
 */
function vramFit(
  model: ModelOption,
  availableVramGB: number | null,
  measured?: FootprintMap,
): VramFit {
  if (availableVramGB === null) return 'unknown';
  // Bytes on both sides, and the identical expression go-server's
  // detect.ModelFitsVRAM evaluates. The two halves of P0-226 agree because they
  // compute the same thing over the same numbers, not because someone checked.
  //
  // P0-275 added the second unknown arm, and it is go-server's: ModelFitsVRAMForBlob
  // answers `known: false` when the requirement is zero, because a requirement
  // nobody could compute is not a requirement of zero. Without it a row with no
  // byte count would compare 0 <= anything and report `fits` -- a confident yes
  // derived from the absence of data, which is the shape of P0-163.
  const bytes = requiredVramBytes(model, measured);
  if (bytes <= 0) return 'unknown';
  return bytes <= availableVramGB * GIB ? 'fits' : 'exceeds';
}

/**
 * Hardware facts as the backend reports them.
 *
 * P0-134 / design doc §2 rule 5: there is exactly one GPU detector and it lives
 * server-side. This mirrors GET /v1/system/hardware; the Electron main process
 * transports it and adds nothing. The renderer's own adapter enumeration — the
 * code that picked a "Virtual Display Driver" over an RX 9070 XT — is deleted.
 */
interface GpuFacts {
  present: boolean;
  name: string | null;
  type: string;
  /** null means UNKNOWN. There is no default to fall back to. */
  vramGB: number | null;
  vramKnown: boolean;
  vramSource: string | null;
  detectedAt: string | null;
  error: string | null;
}

/**
 * The ONE place that turns hardware facts into a usable VRAM number, and the
 * one place allowed to answer `null`.
 *
 * Every fit decision on this screen goes through here, so there is no second
 * expression anywhere that could quietly substitute a plausible figure.
 */
function knownVramGB(gpu: GpuFacts | null | undefined): number | null {
  if (!gpu || !gpu.vramKnown) return null;
  if (typeof gpu.vramGB !== 'number' || !(gpu.vramGB > 0)) return null;
  return gpu.vramGB;
}

/**
 * The hardware banner sentence.
 *
 * Three outcomes, and the two failure ones are distinct because they lead
 * somewhere different: a named card whose memory could not be read is a driver
 * or permissions problem, while no card at all means the backend never
 * identified an accelerator. Collapsing them into one line loses the only
 * diagnostic the user could act on.
 *
 * Every branch names its key as a LITERAL, per the rule stated on
 * `describeFailure` below: scripts/i18n-gate.mjs reads t()'s first argument as
 * a string literal, so a key chosen inside the call reads as unused.
 */
function describeGpu(
  t: (key: string, opts?: Record<string, unknown>) => string,
  gpu: GpuFacts,
): string {
  const vram = knownVramGB(gpu);
  if (vram !== null) {
    return t('model.gpuDetected', { name: gpu.name ?? t('model.gpuUnnamed'), vram });
  }
  if (gpu.name) {
    return t('model.gpuVramUnknown', { name: gpu.name });
  }
  return t('model.gpuUndetected');
}

/**
 * WHERE the VRAM number beside a row came from, in one sentence -- FINISH.md
 * P0-275.
 *
 * FOUR LITERAL `t()` CALLS, one per provenance, for the reason stated at length
 * on `modelDescription` below: scripts/i18n-gate.mjs reads t()'s first argument
 * as a string LITERAL, so a `Record<FootprintProvenance, string>` lookup table
 * -- the obvious way to write this -- would make all four keys read as
 * defined-and-referenced-by-nothing and fail the gate as orphans. The switch is
 * not style; it is the only shape the scanner can see.
 *
 * The four sentences say four different things on purpose, and the difference
 * is what the reader is owed before a multi-gigabyte pull:
 *
 *   - measured here      the strongest claim the product can make, and the only
 *                        one that is about the reader's own card.
 *   - measured elsewhere NAMES the other machine. "Measured" without saying
 *                        whose card is the half-truth P3-439 caught on the wire.
 *   - bounded            says "estimated" and says it is an upper bound, so a
 *                        row that misses by 0.06% (P0-274) reads as the coin
 *                        flip it is rather than as a verdict.
 *   - unknown            no number was established. Not "estimated", which
 *                        would imply one was.
 */
function describeFootprint(
  t: (key: string, opts?: Record<string, unknown>) => string,
  provenance: FootprintProvenance,
  /**
   * FINISH.md P3-1003 -- the card this machine actually has, when the caller
   * knows it.
   *
   * Optional, and absent means the sentence is exactly what it always was: the
   * confirm dialog does not hold `gpuInfo`, and inventing a match there would
   * be worse than saying less.
   */
  detectedGpuName?: string | null,
): string {
  switch (provenance) {
    case 'measured-on-this-device':
      return t('model.vramMeasuredHere');
    case 'measured-on-reference-device':
      /*
        P3-1003. `REFERENCE_DEVICE` is an AMD Radeon RX 9070 XT, and so is the
        machine the 2026-09-15 audit ran on -- so the screen said "Measured on
        a different machine (AMD Radeon RX 9070 XT (16 GiB), Ollama 0.34.0),
        NOT ON YOURS" 160 px below "Detected AMD Radeon RX 9070 XT with 16 GB
        VRAM". The reader is told their own card is somebody else's.

        Both sentences were true and the pair was not. The claim that has to
        survive is the one P3-439 caught on the wire -- "measured" without
        saying whose card is a half-truth -- so this does not soften it into
        "measured for your GPU". It says the card is the same and the READING
        is still not from this machine, which is the whole of what is known.

        Matched on the card name only, because `REFERENCE_DEVICE` also carries
        a VRAM figure in GiB and an Ollama version, and neither is part of
        "is this the same model of card".
      */
      if (
        detectedGpuName !== undefined &&
        detectedGpuName !== null &&
        detectedGpuName.trim().length > 0 &&
        detectedGpuName.trim().toLowerCase() === REFERENCE_DEVICE_CARD.toLowerCase()
      ) {
        return t('model.vramMeasuredSameCard', { device: REFERENCE_DEVICE });
      }
      return t('model.vramMeasuredElsewhere', { device: REFERENCE_DEVICE });
    case 'upper-bound-from-download-size':
      return t('model.vramEstimated');
    case 'unknown':
      return t('model.vramUnknownSource');
  }
}

/**
 * Compact per-card provenance tag on the Model step (I2).
 *
 * Keeps the four-way provenance distinction on every row without repeating two
 * full sentences eleven times down the list; `footprintFootnote` below renders
 * the full caveat once under the list.
 */
function footprintTag(
  t: (key: string) => string,
  provenance: FootprintProvenance,
): string {
  switch (provenance) {
    case 'measured-on-this-device':
      return t('model.vramTagMeasuredHere');
    case 'measured-on-reference-device':
      return t('model.vramTagMeasured');
    case 'upper-bound-from-download-size':
      return t('model.vramTagEstimated');
    case 'unknown':
      return t('model.vramTagUnknown');
  }
}

/**
 * Single concise footnote under the Model step list explaining what the
 * "estimated" and "measured" tags mean, preserving P3-1003's same-card check.
 */
function footprintFootnote(
  t: (key: string, opts?: Record<string, unknown>) => string,
  detectedGpuName?: string | null,
): string {
  if (
    detectedGpuName !== undefined &&
    detectedGpuName !== null &&
    detectedGpuName.trim().length > 0 &&
    detectedGpuName.trim().toLowerCase() === REFERENCE_DEVICE_CARD.toLowerCase()
  ) {
    return t('model.vramFootnoteSameCard', { device: REFERENCE_DEVICE });
  }
  return t('model.vramFootnoteElsewhere', { device: REFERENCE_DEVICE });
}

/**
 * The one-line description of a model tag, translated.
 *
 * ELEVEN LITERAL `t()` CALLS rather than a computed key such as
 * ``t(`model.opt.${tag}`)``, and that shape is deliberate twice over:
 *
 *   - i18next splits a key at its first colon into namespace and key, so a tag
 *     used directly (`model.opt.gemma3:4b`) would resolve against a namespace
 *     called `model.opt.gemma3` and render the key back at the user.
 *   - scripts/i18n-gate.mjs reads `t()` arguments as string LITERALS. A
 *     template literal is invisible to it, which would make these eleven keys
 *     read as defined-but-referenced-by-nothing -- exactly the rot the gate's
 *     unused-key count exists to catch.
 *
 * An unknown tag returns '' rather than the key or an invented sentence: a
 * description nobody wrote is not a description.
 */
function modelDescription(t: (key: string) => string, tag: string): string {
  switch (tag) {
    case 'gemma3:4b': return t('model.opt.gemma3-4b');
    case 'gemma4:e4b': return t('model.opt.gemma4-e4b');
    case 'gemma4:12b': return t('model.opt.gemma4-12b');
    case 'phi4:14b': return t('model.opt.phi4-14b');
    case 'gemma3:12b': return t('model.opt.gemma3-12b');
    case 'gemma3:27b': return t('model.opt.gemma3-27b');
    case 'gemma4:26b': return t('model.opt.gemma4-26b');
    case 'gemma4:31b': return t('model.opt.gemma4-31b');
    case 'llama3.3:70b': return t('model.opt.llama3-3-70b');
    case 'llama4:scout': return t('model.opt.llama4-scout');
    case 'nemotron:70b': return t('model.opt.nemotron-70b');
    default: return '';
  }
}

// ---------------------------------------------------------------------------
// THE CATALOGUE — FINISH.md P0-136
//
// Every row maps 1:1 to a REAL Ollama registry tag. US-ORIGIN ONLY per the
// DoD/IL5 posture — Google (Gemma), Meta (Llama), Microsoft (Phi), NVIDIA
// (Nemotron). No Chinese-origin (DeepSeek) or other non-US models.
//
// WHAT THESE NUMBERS DECIDE. Not decoration. `sizeBytes` is summed into the
// total the download confirmation shows before a multi-gigabyte pull (P0-188),
// and `minVramGB` is the operand of the fit check that P0-134 put on screen and
// that `applyGpuFacts` searches to pick the RECOMMENDED row. A wrong number
// here produces a confidently-wrong verdict on a correctly-measured machine —
// which is exactly what the hardware work this sits on top of (P0-163's honest
// `vram_known`, P3-240's withheld recommendation) was for.
//
// PROVENANCE, PER ROW. `sizeSource` says where the byte count came from and is
// required. Four tags were read from an installed copy (`ollama-local`, GET
// /api/tags); the rest come from the published manifest at registry.ollama.ai
// (`ollama-registry`, the sum of its layer sizes). The four local ones were
// cross-checked against the registry and agreed to the byte, so the two sources
// are not in tension — they are the same number reached two ways.
//
// P0-226 DELETED `minVramGB`. It was the last hand-typed number in this table
// and it was the wizard's whole answer to "will this run here". P0-136 repaired
// its values; P0-226 removes the column, because a repaired hand-typed number
// is still a hand-typed number and this array had been rewritten three times.
// The requirement is now DERIVED by `requiredVramBytes` above, from `sizeBytes`
// and — where a tag was actually loaded and observed — `vramBytes`.
//
// THE MEASUREMENT THAT FORCED IT. `gemma4:e4b` is a 9.61 GB download that runs
// 100% on GPU in 3,401,475,685 bytes. `gemma4:12b` is a 7.56 GB download that
// needs 8,406,475,734. The SMALLER download needs 2.5x the VRAM of the bigger
// one. Every rule in the product ranked them the other way round, because every
// rule computed over the download size. `minVramGB` said both needed 12 GB.
//
// THAT ALSO RETIRES THE OLD ORDERING INVARIANT. "Sorted by sizeBytes, the VRAM
// floor never decreases" was a proxy for "a bigger download may not claim a
// smaller machine", and measurement refutes the premise: for a matformer a
// bigger download genuinely IS a smaller machine. The property that invariant
// was protecting — the wizard never recommends what Auto refuses — is now
// asserted DIRECTLY, over every row at every card size the product cares about,
// by p0-136-model-catalogue-provenance.test.ts. A weaker invariant was not
// swapped in for a stronger one; a proxy was replaced by the thing itself.
//
// THE INVARIANTS, which that gate enforces against this array, against the
// second copy of it in
// apps/desktop/src/features/sidebar/settings-models-tab.tsx, and against
// go-server/internal/detect/modelfit.go:
//
//   1. PROVENANCE. Every row declares a `sizeSource` from the union above and a
//      positive integer `sizeBytes`. Any row carrying `vramBytes` declares a
//      `vramSource` too. There is no path for an un-sourced entry.
//   2. ONE RULE. The two constants and the measured-footprint table are
//      identical in this file and in modelfit.go, read as text.
//   3. HEADROOM. The derived requirement exceeds the row's own footprint by at
//      least 2 GB. KV cache, activations and whatever the compositor already
//      holds have to go somewhere. Measured rows clear it by 2.5 GB and
//      unmeasured rows by 3.5; the floor stays where P0-136 put it.
//   4. ROUND TRIP. At 8, 12, 16, 24, 48 and 96 GB, the model this wizard
//      recommends is a model `selectModelForQuery` admits. That is P0-226's
//      acceptance, asserted as a 13-row x 6-size grid rather than as a claim.
//
// `applyGpuFacts` SEARCHES THIS ARRAY FROM THE END, so its order is
// load-bearing: it is CAPABILITY order, tier by tier, and it no longer needs to
// be size order or requirement order (gemma4:e4b requires LESS than gemma3:4b
// and sits after it, deliberately). go-server's detect.LocalModelCatalogue
// holds the same eleven tags in the same relative order, plus two the wizard
// does not offer, which is why both surfaces land on the same recommendation.
// ---------------------------------------------------------------------------
const MODEL_OPTIONS: ModelOption[] = [
  // --- Everyday tier — Google Gemma, recommended for most ---
  { name: 'gemma3:4b', displayName: 'Gemma 3 4B · vision', sizeBytes: 3_338_801_804, sizeSource: 'ollama-registry' },
  { name: 'gemma4:e4b', displayName: 'Gemma 4 E4B', sizeBytes: 9_608_350_718, sizeSource: 'ollama-local', vramBytes: 3_401_475_685, vramSource: 'ollama-ps-rx9070xt' },
  { name: 'phi4:14b', displayName: 'Phi-4 14B', sizeBytes: 9_053_116_391, sizeSource: 'ollama-registry' },
  // --- Quality tier ---
  { name: 'gemma3:12b', displayName: 'Gemma 3 12B · vision', sizeBytes: 8_149_190_253, sizeSource: 'ollama-registry' },
  { name: 'gemma4:12b', displayName: 'Gemma 4 12B', sizeBytes: 7_556_508_396, sizeSource: 'ollama-local', vramBytes: 8_406_475_734, vramSource: 'ollama-ps-rx9070xt' },
  { name: 'gemma3:27b', displayName: 'Gemma 3 27B · vision', sizeBytes: 17_396_936_941, sizeSource: 'ollama-registry' },
  { name: 'gemma4:26b', displayName: 'Gemma 4 26B MoE', sizeBytes: 18_604_148_513, sizeSource: 'ollama-registry', vramBytes: 18_803_096_286, vramSource: 'ollama-ps-rx9070xt' },
  // --- Powerhouse tier ---
  { name: 'gemma4:31b', displayName: 'Gemma 4 31B', sizeBytes: 19_868_981_791, sizeSource: 'ollama-registry' },
  // --- Workstation tier ---
  { name: 'llama3.3:70b', displayName: 'Llama 3.3 70B', sizeBytes: 42_520_413_916, sizeSource: 'ollama-registry' },
  { name: 'nemotron:70b', displayName: 'Nemotron 70B', sizeBytes: 42_520_412_573, sizeSource: 'ollama-registry' },
  // --- Data-centre tier ---
  { name: 'llama4:scout', displayName: 'Llama 4 Scout', sizeBytes: 67_436_862_523, sizeSource: 'ollama-registry' },
];

// ---------------------------------------------------------------------------
// WHAT "RECOMMENDED" MEANS, AND WHY IT IS NO LONGER A LIST -- FINISH.md P0-274
//
// It was a list:
//
//     const RECOMMENDED_STACK = ['gemma3:4b', 'gemma4:e4b', 'gemma4:26b'];
//
// with a comment saying it "covers query tiers": light+vision, default, high
// quality. TWO of those three tags are models this product never selects at any
// card size, and the instrument that says so is not an opinion --
// go-server's `detect.NeverRecommendedTags` is DERIVED from the fit rule by
// TestNeverRecommendedTags_IsDerivedNotAsserted rather than typed, and it
// contains both `gemma3:4b` and `gemma4:26b`. Run that test and it prints the
// whole ladder:
//
//     6 GiB -> gemma4:e4b    12 GiB -> gemma4:12b    20 GiB -> gemma3:27b
//     8 GiB -> gemma4:e4b    16 GiB -> gemma4:12b    24 GiB -> gemma4:31b
//     32 GiB -> gemma4:31b   48 GiB -> nemotron:70b  80 GiB -> llama4:scout
//
// `gemma3:4b` and `gemma4:26b` appear nowhere in it. So on a 16 GiB card the
// "Download recommended for your GPU" button pulled 12.9 GB of two models Auto
// mode would never route to, and on a 24 GiB card it pulled 18.6 GB of one
// (gemma4:26b) that is excluded TWICE -- outranked by gemma4:31b at >=24 GiB,
// and beaten at 20 GiB by gemma3:27b, which sits BELOW it in the capability
// order and needs 19.70 GiB where 26b needs 20.01. It misses a 20 GiB card by
// 12,614,366 bytes, 0.06%, on a footprint measured to the byte on one machine.
//
// THE "QUERY TIERS" THE COMMENT CITED ARE NOT IMPLEMENTED, and that is the
// finding rather than the two bad rows. Three measurements, all in go-server:
//
//   1. `selectModelForQuery` picks exactly ONE model. It scores every fitting
//      candidate and returns `best.name`. There is no light lane and no
//      high-quality lane; `preferThinking` is a sort key, not a second choice.
//      A second installed model is never reached by it.
//   2. The tier capability matrix it would have to consult is static and does
//      not look at installed models at all: `router.DefaultCapabilityMatrix`'s
//      TierLocal row is hardcoded `ModelName: "llama-3-8b"` -- a tag this
//      product does not ship -- with `SupportsVision: false`.
//   3. So `gemma3:4b`'s stated job, "light + vision", is unreachable from both
//      ends. `llm.visionModelPrefixes` (llava / bakllava / llama3.2-vision /
//      moondream / minicpm-v) does not match `gemma3:*`, and
//      `model.ModelCapabilities` has no gemma3 entry at all -- while
//      `gemma4:e4b`, the tag the ladder DOES pick at 6 and 8 GiB, is
//      `SupportsVision: true`. The vision rung was covered already.
//
// SO THE ANSWER TO "STATIC LIST OR DERIVED?" IS DERIVED, and not as a matter of
// taste. A static list is a claim about which models the product would pick,
// maintained by hand, on numbers that P0-237's footprint store is designed to
// CHANGE underneath it -- three of the seven never-recommended tags are
// unreachable because of a BOUND rather than a measurement, so on a machine
// that actually loads them the store heals the row and the rung moves. A hand
// list cannot follow that; it can only go stale and be caught by a test, which
// is what happened here.
//
// Derived from the same expression the "Recommended" badge uses, the CTA cannot
// offer a never-recommended tag at any card size, on any machine, ever -- and
// when a measurement moves a rung the CTA moves with it in the same render.
// That is a property rather than a value, so there is nothing left to keep in
// step.
//
// WHAT IS GIVEN UP, SAID PLAINLY: the CTA now offers ONE model instead of up to
// three, and on a 16 GiB card that is 8.1 GB rather than 12.9 GB. Anyone who
// wants a second, smaller model can still choose it from the list below, which
// states what each one needs. What is NOT given up is the one thing the button
// promised: that what it downloads is what the product will use.
// ---------------------------------------------------------------------------

/**
 * The index of the largest model that fits, or null when none does.
 *
 * The catalogue is in CAPABILITY order and this searches from the END, so
 * "largest that fits" means most capable that fits -- see the note on
 * MODEL_OPTIONS. It is the definition of the "Recommended" badge, of the
 * default selection, and now of the recommended download, so those three cannot
 * disagree: they are one expression called three times.
 *
 * `measured` carries this machine's own footprints where it has any, so a rung
 * healed by P0-237's store moves the badge and the CTA together.
 */
function bestFitIndex(
  availableVramGB: number | null,
  measured: FootprintMap = NO_FOOTPRINTS,
): number | null {
  if (availableVramGB === null) return null;
  for (let i = MODEL_OPTIONS.length - 1; i >= 0; i--) {
    if (vramFit(MODEL_OPTIONS[i], availableVramGB, measured) === 'fits') return i;
  }
  return null;
}

/**
 * The most capable model that is ALREADY ON THIS MACHINE and fits it.
 *
 * P0-1044. Step 4 rendered `Gemma 4 E4B` and `Gemma 4 12B` each with an
 * `Installed` pill -- the product knows -- and pre-selected `Gemma 3 12B`,
 * an 8.1 GB download, because the default came from `bestFitIndex`, which
 * ranks by capability and does not look at what is on disk. The product then
 * proved it knew, one click later: selecting an installed model changes the
 * primary button from "Download & continue" to "Continue". The knowledge
 * existed and the button honoured it; only the default ignored it. A stranger
 * with a working local stack was shown an 8 GB bill on the recommended path,
 * and the escape was 11 px of grey "Skip" at the far right.
 *
 * Same descending capability order as `bestFitIndex`, so "most capable" means
 * the same thing on both paths. An UNMEASURED machine still gets an installed
 * default: `fits` is unknowable then, but "already on disk" is not, and a
 * model the user has already obtained cannot be a worse opening offer than a
 * multi-gigabyte download nobody has checked the hardware for.
 */
function bestInstalledIndex(
  availableVramGB: number | null,
  measured: FootprintMap = NO_FOOTPRINTS,
  installed: string[] = [],
): number | null {
  if (installed.length === 0) return null;
  for (let i = MODEL_OPTIONS.length - 1; i >= 0; i--) {
    if (!isModelInstalled(MODEL_OPTIONS[i].name, installed)) continue;
    if (availableVramGB === null) return i;
    if (vramFit(MODEL_OPTIONS[i], availableVramGB, measured) === 'fits') return i;
  }
  return null;
}

/**
 * The recommended download, derived -- FINISH.md P0-274.
 *
 * An array rather than a tag because the download path takes a list and because
 * the empty case is real: a measured card that nothing fits gets an empty
 * recommendation, which the caller renders as `model.noneFit` rather than as an
 * offer. It is not an array because a second element is expected; see the
 * header above for why there is no second element to expect.
 */
function recommendedStack(
  availableVramGB: number | null,
  measured: FootprintMap = NO_FOOTPRINTS,
): string[] {
  const idx = bestFitIndex(availableVramGB, measured);
  return idx === null ? [] : [MODEL_OPTIONS[idx].name];
}

/**
 * The model the wizard pulls on the user's behalf, without it ever appearing
 * on the picker.
 *
 * The backend's semantic memory / RAG silently no-ops without an embedding
 * model, so local mode appends this to whatever the user chose. It is a real
 * download of real bytes that the user did not ask for and, before P0-188,
 * was never told about: the size shown on the Model step was the CHAT model's
 * alone. It is a table row now for one reason -- so the confirmation can name
 * it and count its bytes like any other.
 */
const EMBEDDING_MODEL: ModelOption = {
  name: 'nomic-embed-text',
  displayName: 'Nomic Embed Text',
  sizeBytes: 274_302_450,
  sizeSource: 'ollama-local',
  // Not a chat model and never fit-checked against the GPU; it runs on CPU. It
  // is therefore the one row the VRAM invariants cannot apply to, and the gate
  // excludes it by name. P0-226 removed the `minVramGB: 0` that used to sit
  // here: under the derived rule a zero is not an opt-out, it is a claim that
  // the model needs no VRAM, and the one row that must not be fit-checked is
  // the worst place to leave a number that now means something.
};

/**
 * Everything a confirmed download actually fetches, from what the user picked.
 *
 * ONE definition, called by the confirmation and by the download step, because
 * the bug being fixed is a confirmation that undercounts: a second copy of
 * "and also the embedding model" is a second chance for the stated size and
 * the transferred size to disagree.
 */
function plannedModels(selected: string[], backendMode: string): string[] {
  return backendMode === 'local' && selected.length > 0
    ? [...selected, EMBEDDING_MODEL.name]
    : selected;
}

/** The table row for a tag, picker models and the embedding model alike. */
function modelInfo(name: string): ModelOption | undefined {
  if (name === EMBEDDING_MODEL.name) return EMBEDDING_MODEL;
  return MODEL_OPTIONS.find((m) => m.name === name);
}

/**
 * Download size in GB for a tag, or null when the table does not know it.
 *
 * null, not 0. A total that silently omits an unpriced model is how "~31 GB"
 * becomes a number the download exceeds, and understating a download in its
 * own confirmation is worse than admitting one row is unpriced.
 */
function downloadSizeGB(name: string): number | null {
  // P0-136: the measured byte count, not a regex over the rendered string. The
  // string is derived from this number, so parsing it back was a round trip
  // through a lossy format — "9 GB" came back as 9 for 9,053,116,391 bytes —
  // and it was the arithmetic behind the confirmation's stated total.
  const bytes = modelInfo(name)?.sizeBytes;
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return null;
  return bytes / 1e9;
}

/**
 * Ask the backend which of its installed models THIS machine has measured --
 * FINISH.md P0-275.
 *
 * `GET /v1/models/local` is the only surface in the product that can answer it.
 * P0-237 built a footprint store keyed by DIGEST which records what the runtime
 * actually allocated whenever `GET /api/ps` is read, refuses a reading it
 * cannot attribute, and refuses a spilled load; the endpoint publishes the
 * resulting provenance per model as `vram_source`. Nothing rendered it. This is
 * the join.
 *
 * FIVE THINGS THIS DELIBERATELY DOES NOT DO:
 *
 *  1. IT DOES NOT GO THROUGH IPC. The renderer has `apiFetch`, which is the one
 *     thing that knows how to resolve a token (P0-71) -- and `/v1/models/local`
 *     is NOT on go-server's `publicPaths`, unlike `/v1/system/hardware`, so a
 *     transport in the Electron main process could not have authenticated it.
 *     Main holds no credential; the renderer does.
 *  2. IT DOES NOT FALL BACK. A backend that is unreachable, unauthenticated or
 *     old returns an empty map, and every row then renders the provenance this
 *     file derives on its own -- which is honest, because that IS where the
 *     number came from. There is no branch that turns silence into
 *     "measured on your GPU".
 *  3. IT ACCEPTS ONLY `measured-on-this-device`. Every other value the endpoint
 *     can return is something this file already computes from the same rule
 *     over the same numbers, so taking those off the wire would add a unit
 *     conversion and no knowledge. This is the one fact the renderer cannot
 *     reach on its own.
 *  4. IT ROUNDS THE BYTES UP, NOT DOWN. The endpoint publishes whole MB
 *     (`vram_estimate_mb`, truncated from bytes), and this screen compares in
 *     bytes; reconstructing `mb * 1 MiB` would be up to 1 MiB LOW, i.e. in the
 *     direction that manufactures a fit. P0-274's knife edge -- a model missing
 *     a card by 12,614,366 bytes -- is exactly the scale at which that matters,
 *     so the reconstruction adds a megabyte back and is conservative by
 *     construction. Erring towards "does not fit" costs a user one row in a
 *     list; erring the other way costs them a download.
 *  5. IT VALIDATES THE STRING. A `vram_source` this file does not recognise is
 *     not measured-here, whatever it says. A future fifth provenance must be
 *     taught to this switch before it can claim anything.
 */
async function loadMeasuredFootprints(): Promise<FootprintMap> {
  try {
    const baseUrl = backendBase(await prefGet('backend_url'));
    const data = await apiFetch<{ models?: unknown }>('/v1/models/local', {
      baseUrl,
      timeoutMs: 6_000,
    });
    const rows = Array.isArray(data?.models) ? data.models : [];
    const out = new Map<string, MeasuredHere>();
    for (const raw of rows) {
      const row = raw as {
        name?: unknown;
        vram_source?: unknown;
        vram_estimate_mb?: unknown;
        vram_estimate_known?: unknown;
      };
      if (typeof row.name !== 'string' || row.name === '') continue;
      if (row.vram_source !== 'measured-on-this-device') continue;
      if (row.vram_estimate_known !== true) continue;
      const mb = row.vram_estimate_mb;
      if (typeof mb !== 'number' || !Number.isFinite(mb) || mb <= 0) continue;
      // See note 4: +1 MiB, so whole-MB truncation on the wire can never turn
      // a model that does not fit into one that does.
      out.set(row.name, { requiredBytes: (mb + 1) * 1024 * 1024 });
    }
    return out;
  } catch {
    // See note 2. An unanswerable question is not an answer of "estimated" and
    // not an answer of "measured"; it is the absence of a row, and every row's
    // own provenance is then what this file derived.
    return NO_FOOTPRINTS;
  }
}

/**
 * Whether Ollama already has this tag.
 *
 * Extracted verbatim from the three copies that were written out inline on the
 * Model step. The confirmation has to agree exactly with the badge next to the
 * row: a list that offers to download something the screen behind it calls
 * Installed is its own defect.
 *
 * Ollama reports an implicit tag as `:latest` (`nomic-embed-text:latest` for
 * `nomic-embed-text`), while the catalogue writes untagged names without it
 * (see `go-server/internal/detect/modelfit.go` `canonicalModelTag`). Normalise
 * `:latest` on both sides before comparing.
 */
function isModelInstalled(name: string, installed: string[]): boolean {
  const canonical = name.replace(/:latest$/, '');
  return installed.some((m) => {
    const candidate = m.replace(/:latest$/, '');
    return candidate === canonical || candidate.startsWith(canonical + '-');
  });
}

/** Where a pull lands and how much room is there. See preload `setup.modelStore`. */
interface ModelStoreFacts {
  path: string;
  confirmed: boolean;
  source: 'env' | 'home' | 'system' | 'remote';
  freeBytes: number | null;
  /**
   * FINISH.md P0-213. Set when the engine answering chat is on ANOTHER machine,
   * which is where a pull issued from this screen actually lands. The dialog's
   * three "where" sentences were all about this computer's filesystem; a fourth
   * is needed because on a tailnet rig none of them is true.
   */
  engineHost?: string;
}

/**
 * What installing the engine would cost, before a byte moves -- FINISH.md
 * P0-301. See preload `setup.installPlan`.
 *
 * `sizeBytes` null is a THIRD state, not a zero: it means the installer host
 * declared no `Content-Length`, so the confirmation names the download without
 * quoting a size rather than printing a figure nobody measured (P3-297).
 *
 * 51D: `unreachable` is a FIFTH source, and it exists because `sizeBytes: null`
 * was being asked to mean two incompatible things. "A server answered and gave
 * no length" and "nothing answered" both arrived here as `download` + `null`,
 * and the sentence rendered for both said a server had spoken. The size was
 * honest; the reachability was not.
 */
interface InstallPlan {
  source: 'bundled' | 'download' | 'blocked' | 'unreachable' | 'unsupported';
  sizeBytes: number | null;
  host: string | null;
  freeBytes: number | null;
  reason?: string;
  /**
   * WHO refused, for `unreachable`. FINISH.md P3-2022.
   *
   * `'proxy'` means this computer's network proxy did not answer, so the
   * request was never sent -- telling the user to check their connection
   * there names a party that is working and hides the one that is not.
   */
  refusedBy?: 'proxy' | 'network';
}

/**
 * What the desktop knows about the engine answering chat -- FINISH.md P0-213.
 *
 * `onThisMachine` is the load-bearing field and it is NOT the same question as
 * `running`. The old `{ running }` was a boolean about `127.0.0.1:11434` that
 * nothing named, so a user whose router had adopted a model server over
 * Tailscale saw "Ollama installed but not running" on the screen whose whole
 * job is to tell them whether the engine works -- while chat worked.
 */
interface EngineFacts {
  running: boolean;
  host: string;
  source: 'router-adopted' | 'router-configured' | 'ollama-host-env' | 'assumed-local';
  onThisMachine: boolean;
  supervised: boolean;
}

/**
 * The local-mode hardware requirement, DERIVED from the table above rather
 * than asserted.
 *
 * P3-34: the local-mode description used to read "an NVIDIA GPU with 24 GB or
 * more for the larger tiers" — a bare literal that nothing checked, that named
 * a vendor the app does not require, and that the table's own first row
 * contradicts at 6 GB. The owner of the 16 GB AMD card Elite mode targets read
 * it as "local is not for me" and took the remote path. Deriving the numbers
 * means the sentence cannot drift from the list again.
 */
function localVramRangeGB(): { min: number; max: number } {
  // An arrow, not a point-free `map(requiredVramGB)`: P0-275 gave that function
  // a second parameter, and Array.map would have passed the INDEX into it as
  // the footprint map. TypeScript catches it; the arrow means there is nothing
  // to catch. This sentence is about the catalogue's own range, so no measured
  // footprint belongs in it -- it must not move when a user's machine does.
  const required = MODEL_OPTIONS.map((m) => requiredVramGB(m));
  return { min: Math.min(...required), max: Math.max(...required) };
}

/**
 * What the LOCAL option actually costs on disk, in the units the rest of this
 * file already uses.
 *
 * FINISH.md P3-1838. The sentence beside step 2's PRE-SELECTED default read
 * "50-200 GB of disk" -- a hardcoded literal in the locale file, derived from
 * nothing, shown to a stranger before they have seen the product answer a
 * single message. The catalogue it goes on to offer runs from 3.3 GB
 * (`gemma3:4b`) to 67.4 GB (`llama4:scout`), and the model this wizard
 * actually pulls on a 6-8 GiB card is `gemma4:e4b` at 9.6 GB. The floor was
 * therefore overstated by about 15x on the path most first runs take.
 *
 * Same shape as `localVramRangeGB` above and for the same reason: the number
 * on screen is read out of the catalogue that decides it, so a row added or a
 * size corrected moves the sentence in the same render. `1e9` not `2**30`,
 * because `formatDownloadSize` -- the other place this product prints a model
 * size -- is decimal GB, and two units for one quantity is how "9 GB" drifted
 * in the first place.
 *
 * It is the MODEL only. Ollama's own installer is a separate download whose
 * size the engine step probes and states at the moment it is offered
 * (`InstallPlan`), and inventing a number for it here is the fabricated-count
 * defect P3-297 named.
 */
function localModelDiskRangeGB(): { min: number; max: number } {
  const sizes = MODEL_OPTIONS.map((m) => m.sizeBytes / 1e9);
  return { min: Math.round(Math.min(...sizes)), max: Math.round(Math.max(...sizes)) };
}

interface HealthResult {
  status: string;
  version: string;
  ollamaStatus: string;
  cloudStatus: string;
  cacheEnabled: boolean;
  /**
   * FINISH.md P0-541. Whether code execution on this backend would be
   * contained, as the server last measured it.
   *
   * The Ready step is this product's ONE consolidated degradation report, and
   * before this field it covered three dependencies of eight — silent about
   * the container engine on a product whose default configuration has none.
   *
   * `'isolated' | 'host' | 'unknown'`, and `unknown` is a real answer: the
   * server sends an explicit null when it has no current reading, and an older
   * backend sends no `sandbox` block at all. Neither is "not isolated".
   *
   * Derived HERE rather than imported from @/lib/sandbox-posture on purpose.
   * This file is in the `src/` root and every `@/` import it makes that lands
   * in `apps/desktop/src` is an enumerated cross-root crossing
   * (apps/desktop/src/lib/__tests__/source-roots.test.ts), a list documented as
   * one that can only shrink. Six lines of local narrowing costs less than
   * growing it, and the ONE rule that must not be got wrong — that a missing
   * or null `isolated` is not `false` — is written out below rather than
   * assumed.
   */
  sandboxIsolation: 'isolated' | 'host' | 'unknown';
  /** The server's own words for a non-isolated posture, when it sent any. */
  sandboxReason?: string;
  /**
   * FINISH.md P3-2705. WHAT IS ACTUALLY SERVING CHAT.
   *
   * `ollamaStatus` answers a narrower question than a reader of this screen
   * thinks it does: it is the LOCAL OLLAMA ENGINE and nothing else
   * (P0-1636 separated it from `status` for exactly that reason). So the
   * last page of the first run could read "Not available" next to Ollama
   * while chat worked perfectly through a backend the server had ADOPTED --
   * two individually defensible fields, one of them shown, and the wrong
   * one.
   *
   * `chat_backend.state` is the field about the engine the product is
   * USING. `undefined` when the backend is too old to send it or sent a
   * state this build does not recognise; the row is then not rendered at
   * all, which is the "or say nothing" half of the row's acceptance.
   */
  chatEngineState?: 'ready' | 'searching' | 'adopted' | 'none';
  /** The model that engine will answer with, when the server named one. */
  chatEngineModel?: string;
}

/**
 * Read `/health`'s `sandbox` block into the three states the Ready step states.
 *
 * P0-541. Both spellings, because both transports genuinely reach this
 * component: `window.rigrun.backend.getHealth()` returns the main-process
 * sanitiser's camelCase projection and the browser branch returns the server's
 * raw snake_case.
 *
 * `isolated` is `true | false | null | undefined` on the wire. ONLY an explicit
 * `true` earns "isolated" and ONLY an explicit `false` earns "host"; every
 * other value — including the null the server deliberately sends when its last
 * container reading has expired — is `unknown`. A falsy check here would tell
 * a user setting up the product that their code is not contained on a machine
 * where nobody looked, and the inverse mistake would be worse.
 */
/**
 * Read the chat-backend block into the two facts the Ready step states.
 *
 * FINISH.md P3-2705. Both spellings, for the same reason
 * `readSandboxIsolation` below takes both: the Electron bridge hands over
 * the main process's camelCase projection and the browser branch reads the
 * server's raw snake_case.
 *
 * An unrecognised state is DROPPED rather than defaulted. A chat engine
 * reported as `ready` when this build does not know what the server said is
 * the P3-22 defect, and the main-process sanitiser already refuses it on
 * the other transport for the same reason.
 */
const CHAT_ENGINE_STATES = ['ready', 'searching', 'adopted', 'none'] as const;

function readChatEngine(raw: unknown): {
  chatEngineState?: HealthResult['chatEngineState'];
  chatEngineModel?: string;
} {
  if (typeof raw !== 'object' || raw === null) return {};
  const o = raw as Record<string, unknown>;
  const state = typeof o.state === 'string' ? o.state : '';
  if (!(CHAT_ENGINE_STATES as readonly string[]).includes(state)) return {};
  const model =
    typeof o.model === 'string' && o.model ? o.model : undefined;
  return {
    chatEngineState: state as HealthResult['chatEngineState'],
    ...(model ? { chatEngineModel: model } : {}),
  };
}

function readSandboxIsolation(raw: unknown): {
  sandboxIsolation: HealthResult['sandboxIsolation'];
  sandboxReason?: string;
} {
  if (typeof raw !== 'object' || raw === null) return { sandboxIsolation: 'unknown' };
  const o = raw as Record<string, unknown>;
  const reason = typeof o.reason === 'string' && o.reason ? o.reason : undefined;
  if (o.isolated === true) return { sandboxIsolation: 'isolated' };
  if (o.isolated === false) return { sandboxIsolation: 'host', sandboxReason: reason };
  return { sandboxIsolation: 'unknown', sandboxReason: reason };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * FINISH.md P0-129 / P3-206. `prefGet` / `prefSet` / `prefDelete` used to be
 * written out here, and written a SECOND time in settings-backend-tab.tsx.
 * Both copies ended a failed encrypted write in an EMPTY catch that fell
 * through to `localStorage.setItem('rigrun_' + key, value)` -- so a user whose
 * keychain was unavailable got their bearer token and their OpenRouter key
 * written in cleartext, with no error shown and no way to know.
 *
 * They delegate now to the one module that knows which keys are credentials
 * (`@/lib/preference-store`): a non-secret may degrade, a secret throws
 * `SecretStorageUnavailableError` and writes nothing anywhere.
 *
 * `prefSet` keeps the local name and the `Promise<void>` shape because the
 * fifteen call sites in this file do not care WHERE a non-secret landed. The
 * one place that does -- `handleSave`, which writes both credentials -- calls
 * `writePreference` through them and catches the refusal; see the notice it
 * renders.
 */
const prefGet = readPreference;
const prefDelete = deletePreference;

async function prefSet(key: string, value: string): Promise<void> {
  const outcome = await writePreference(key, value);
  if (outcome === 'plaintext') {
    // A non-secret that the encrypted store refused. Allowed to degrade -- but
    // NOT allowed to be silent about it, because this is the exact mechanism
    // behind P3-162: `default_model` was not "discarded", it was written to
    // `rigrun_default_model` where backend-process.ts never looks. One line in
    // the console is what would have made that a five-minute diagnosis.
    console.warn(
      `[onboarding] "${key}" could not be encrypted and was stored in the clear. ` +
        `Readers that only consult the secure store (e.g. electron/main/backend-process.ts) ` +
        `will not see it.`,
    );
  }
}

/**
 * ELECTRON ONLY. The address the packaged app's own bundled backend listens on.
 * It is never a browser default -- that constant leaking into browser mode is
 * the whole of P0-61.
 */
const ELECTRON_DEFAULT_BACKEND_URL = 'http://localhost:8787';

/**
 * The base to prefix onto a backend path, given whatever the user configured.
 *
 * Mirrors the rule apps/desktop/src/lib/api.ts states at length for P0-61.
 * Duplicated rather than imported because src/ importing `@/lib/api` adds a
 * cross-root edge pinned by apps/desktop/src/lib/__tests__/source-roots.test.ts
 * (see the P3-23 note in tsconfig.json).
 *
 * The rule: an empty configuration is NOT an invitation to guess a port. In
 * Electron the packaged app really does own :8787, so that is the environment
 * default there. In the browser the answer is SAME ORIGIN -- '' -- so the path
 * stays relative and the dev server's rewrites decide where it lands. That is
 * the only arrangement in which RIGRUN_SERVER_URL means anything, and its
 * absence is what let a dev browser read someone else's conversations.
 */
function backendBase(configured: string | null | undefined): string {
  const trimmed = (configured ?? '').trim().replace(/\/+$/, '');
  if (trimmed) return trimmed;
  return isElectronAvailable() ? ELECTRON_DEFAULT_BACKEND_URL : '';
}

/**
 * Why a backend call failed, in the two categories the wizard must not confuse.
 *
 * FINISH.md P0-71. Everything the wizard did with a failed call collapsed into
 * one bucket: `catch {}` around `/v1/models` treated a 401 as "no models are
 * installed" and told the user to install one -- the single action that cannot
 * help, on a machine where the engine was fine and only the header was missing.
 *
 * `apiFetch` throws a sanitized Error carrying `status`, and a transport
 * failure (refused, DNS, timeout) throws one carrying none. That is the whole
 * distinction, and it is the one the standing rule is about: an unreachable
 * backend is UNKNOWN, not "unauthenticated", and a refusal is not "absent".
 */
/**
 * How long the Ready step waits for the chat endpoint to produce its first
 * token. Deliberately longer than the server's own 30 s upstream budget
 * (`internal/llm/client.go:127`) so the client can observe the server's answer
 * instead of aborting one millisecond before it -- FINISH.md P0-2580.
 */
// EXPORTED for FINISH.md P3-200's test, which compares the number the
// readiness sentence RENDERS against this constant rather than against a
// retyped literal. A promise of "45 seconds" beside a deadline somebody
// later moved is the stale-published-figure defect, and the only way to
// gate it is for the test to read the same value the code enforces.
export const READINESS_PROBE_TIMEOUT_MS = 45_000;

type BackendFailure =
  | { kind: 'auth'; status: number; message: string }
  | { kind: 'http'; status: number; message: string }
  | { kind: 'timeout'; message: string }
  | { kind: 'unreachable'; message: string };

/**
 * Did this fetch abort rather than fail?
 *
 * Checked by SHAPE and not by message text: an AbortError is a DOMException
 * whose `name` is stable across engines, while its `message` is not, and a
 * gate that matched on wording is exactly how a rule stops firing silently.
 * `TimeoutError` is the name a native `AbortSignal.timeout()` raises.
 */
function isAbortLike(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

/**
 * Ask the chat endpoint one question and stop at the FIRST TOKEN.
 *
 * FINISH.md P0-2702 / P0-2760. This probe used to post `stream: false` with
 * `max_tokens: 1` and wait for the whole answer. `max_tokens` is deliberately
 * ignored for a native-thinking model -- `generation_options.go:47` fills
 * `NumPredict` only when it is still zero, and the thinking path has already
 * sized it from its own reasoning budget, which is a decision with a written
 * reason rather than a bug. `gemma4:e4b`, the model this product recommends,
 * is that kind. So the wizard asked for one token and paid for a full
 * reasoning generation: 67D measured the same prompt against the same warm
 * model at 18.74 s / 30.32 s / 37.60 s / 61.16 s, 231-348 completion tokens.
 *
 * A deadline in front of a cost nothing bounds is a guess with a bigger
 * number, which is what P0-2609's 30 s -> 45 s widening was. The readiness
 * question is "can this model answer", and the FIRST TOKEN answers it. So the
 * request streams -- `stream: true` DOES honour `max_tokens`, measured,
 * `finish_reason: "length"` with `completion_tokens: 1` -- and this returns
 * the moment anything arrives, cancelling the rest.
 *
 * WHAT THIS DOES NOT BOUND, and it is the honest residue: time-to-first-token
 * on a COLD model is model-load time, which was 49 s on 66F's box and is not
 * this function's to shorten. It is bounded ABOVE by the server's own upstream
 * budget (`internal/llm/client.go:127`, 30 s), which is shorter still -- see
 * the row filed against that. What is removed here is the generation cost,
 * which was the part with no ceiling at all.
 */
export async function probeChatAnswers(baseUrl: string, model: string): Promise<void> {
  const res = await apiFetchRaw('/v1/chat/completions', {
    baseUrl,
    method: 'POST',
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: true,
    }),
    // Still a deadline, and still longer than the server's own upstream budget
    // so the client can observe the server's answer rather than racing it
    // (P0-2580). It now covers connect + model load only.
    timeoutMs: READINESS_PROBE_TIMEOUT_MS,
  });

  // A 2xx with no readable body is not a failure: apiFetchRaw throws on every
  // non-ok status, so the endpoint accepted the request and answered, which is
  // what was asked. A test double and a proxy that buffered the stream both
  // land here.
  const body = res.body;
  if (!body) return;

  const reader = body.getReader();
  try {
    const first = await reader.read();
    if (first.done) {
      throw new Error('The chat endpoint closed the stream without sending anything.');
    }
  } finally {
    // Stop generating. Nothing downstream wants the rest of this answer, and
    // leaving it running is what this row is about.
    await reader.cancel().catch(() => {});
  }
}

/**
 * Exported for FINISH.md P0-2960's round trip. The four kinds are decided
 * here, and until that row the `timeout` kind was decidable only from an error
 * shape no caller could ever produce -- so the test that matters is the one
 * that hands this function the error `apiFetch` ACTUALLY throws, rather than a
 * hand-built DOMException that proves only that the `if` is written correctly.
 */
export function classifyBackendFailure(err: unknown): BackendFailure {
  const status = apiErrorStatus(err);
  if (status === 401 || status === 403) {
    return {
      kind: 'auth',
      status,
      message:
        status === 401
          ? 'The backend refused the request: not signed in. This is an authentication problem, not a missing model or a dead server.'
          : 'The backend refused the request: this account is not permitted to use it.',
    };
  }
  if (status !== undefined) {
    return { kind: 'http', status, message: `The backend returned HTTP ${status}.` };
  }
  // A DEADLINE IS NOT AN UNREACHABLE SERVER, AND SAYING SO IS A LIE THE USER
  // CANNOT ACT ON. An aborted fetch carries no status, so it used to fall
  // through to `unreachable` -- which tells someone whose server is running
  // fine to go and check whether their server is running. 66F measured this
  // on a healthy packaged box: the backend logged `502 | 30.001s` and the
  // screen said nothing answered.
  if (isAbortLike(err)) {
    return {
      kind: 'timeout',
      message: 'The backend did not answer before the deadline.',
    };
  }
  return {
    kind: 'unreachable',
    message: err instanceof Error ? err.message : 'The backend could not be reached.',
  };
}

/**
 * A backend failure, as a sentence that names the address, the cause, and what
 * to do about it.
 *
 * FINISH.md P3-43. Four distinct causes used to produce three messages, one of
 * them a raw browser exception: 'Failed to fetch' for a wrong URL, 'Failed to
 * fetch' for an offline machine, a bare 'Connection failed' for a degraded
 * backend, and, for the packaged default of auth-on, five silent 401s visible
 * only in the console. Not one of them named the URL that was tried, and
 * 'Failed to fetch' is a `TypeError` message from the fetch spec -- it is what
 * the platform says to a programmer, not what an application says to a person.
 *
 * `classifyBackendFailure` above answers "which of the three kinds is this",
 * which is the part that must not be guessed; this answers "what do I tell the
 * user", which is the part that must be translated. Offline is handled here
 * rather than there because it is not a property of the error at all -- a
 * disconnected machine and a wrong hostname raise the identical `TypeError`,
 * and `navigator.onLine` is the only thing that separates them.
 */
function describeFailure(
  t: (key: string, opts?: Record<string, unknown>) => string,
  failure: BackendFailure,
  url: string,
): string {
  // Every branch names its key as a LITERAL rather than choosing one inside a
  // single t() call. scripts/i18n-gate.mjs reads t()'s first argument as a
  // string literal, so a ternary chosen INSIDE the call hides both keys from
  // it, and they read as defined-but-rendered-by-nothing -- the rot its
  // unused-key count exists to catch. Same rule as modelDescription() above.
  if (failure.kind === 'unreachable') {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    return offline ? t('failure.offline', { url }) : t('failure.unreachable', { url });
  }
  if (failure.kind === 'timeout') {
    return t('failure.timeout', { url });
  }
  if (failure.kind === 'auth') {
    return failure.status === 403
      ? t('failure.auth403', { url })
      : t('failure.auth401', { url });
  }
  return t('failure.http', { url, status: failure.status });
}

// ---------------------------------------------------------------------------
// Step 1 -- Welcome
// ---------------------------------------------------------------------------

/**
 * Whether THIS BUILD is for a deployment that requires a system-use notice.
 *
 * FINISH.md P0-73. The first thing every user saw was a full AC-8 consent
 * banner telling them their own laptop is a U.S. Government information system
 * and threatening civil and criminal penalties, above any sentence explaining
 * what the product is, with one control reading `I ACKNOWLEDGE`. RigRun ships
 * publicly under AGPL to a general audience. For almost everyone who will now
 * download it that screen is simply false, and it is an accreditation-adjacent
 * assertion of exactly the class scripts/claims-gate.mjs exists to stop.
 *
 * An AC-8 banner is a property of a DEPLOYMENT, not of a program. So it is
 * built in, and the general release does not build it in. The variable is
 * inlined by Next at build time (same mechanism as NEXT_PUBLIC_DEMO_MODE and
 * NEXT_PUBLIC_SENTRY_DSN), which means the default -- unset -- is the honest
 * one and cannot be reached by accident.
 *
 * Deliberately NOT derived from the backend's `/v1/desktop/config`, even
 * though that endpoint carries `consent_required`. When this was written that
 * field was HARDCODED `true`, so reading it would have relocated the defect
 * rather than fixed it; P3-194 has since made it read `cfg.Consent.Required`
 * and it is now honest. The decision still stands for a different reason: the
 * banner is a property of the BUILD, and a build that did not compile the
 * banner in cannot render one however the backend answers. A backend flag
 * would also make the first screen depend on a network round trip that has
 * not happened yet at that point in start-up.
 *
 * Only 'dod' is recognised. An unrecognised value shows no banner: a build
 * flag nobody understood is not consent, and the failure direction has to be
 * "no claim" rather than "the strongest claim".
 */
// Re-exported from the ONE predicate rather than re-derived here.
//
// This file used to test the env var itself with `=== 'dod'`, which is
// case-SENSITIVE while the server's isDoDPosture() uses EqualFold -- so
// `RIGRUN_CONSENT_BANNER=DoD` armed the server's enforcement and left this
// banner off, which is the exact shape of the AC-8 defect: the notice
// cannot render and the requirement still bites. Sharing the predicate
// makes that disagreement unrepresentable.
export { HAS_DOD_POSTURE as HAS_DOD_CONSENT_BANNER } from '@/lib/dod-posture';
import { HAS_DOD_POSTURE as HAS_DOD_CONSENT_BANNER } from '@/lib/dod-posture';

function WelcomeStep({ onAcknowledge }: { onAcknowledge: () => void }) {
  const { t } = useTranslation('onboarding');
  return (
    <div className="flex flex-col items-center text-center">
      {/* Branding */}
      <div className="mb-5">
        <div
          className="mx-auto mb-3 flex h-16 w-16 items-center justify-center rounded-2xl"
          style={{ backgroundColor: 'color-mix(in srgb, var(--c-accent) 10%, transparent)' }}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            className="h-9 w-9"
            style={{ color: 'var(--c-accent)' }}
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 2L2 7l10 5 10-5-10-5Z" />
            <path d="M2 17l10 5 10-5" />
            <path d="M2 12l10 5 10-5" />
          </svg>
        </div>
        <h1 className="text-2xl font-bold" style={{ color: 'var(--c-text-primary)' }}>RigRun</h1>
        <p className="mt-1 text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {t('welcome.tagline')}
        </p>
      </div>

      {/* What this is, before it asks for anything. P0-73: the total product
          explanation used to be the four words 'Local-First AI Assistant' in
          13px secondary colour, under a legal warning. */}
      <p className="mb-3 max-w-lg text-sm leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
        {t('welcome.body')}
      </p>
      <p className="mb-6 max-w-lg text-sm leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
        {t('welcome.egress')}
      </p>

      {/* AC-8 system use notification -- ONLY for a build that declares one.
          See HAS_DOD_CONSENT_BANNER above. */}
      {HAS_DOD_CONSENT_BANNER && (
        <div
          className="mb-6 w-full rounded-lg p-5 text-left"
          style={{
            border: '1px solid var(--c-border)',
            backgroundColor: 'color-mix(in srgb, var(--c-bg-surface) 50%, transparent)',
          }}
        >
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide" style={{ color: 'var(--c-text-primary)' }}>
            {t('welcome.consentTitle')}
          </h2>
          <p className="text-sm leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
            {t('welcome.consentBody')}
          </p>
          <p className="mt-3 text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
            {t('welcome.consentWhy')}
          </p>
        </div>
      )}

      <button
        type="button"
        onClick={onAcknowledge}
        className="onboard-btn w-full rounded-lg px-6 py-3 text-sm font-semibold"
        style={{
          backgroundColor: 'var(--c-accent)',
          color: 'var(--c-bg-primary)',
        }}
      >
        {HAS_DOD_CONSENT_BANNER ? t('welcome.consentAcknowledge') : t('welcome.start')}
      </button>

      {/* P3-43: the language picker lived in Settings, which is unreachable
          until setup is finished -- so the shipped Arabic could not be selected
          by anyone reading the screen that most needed it. Its spacing is
          passed in rather than wrapped around it: the picker draws nothing
          while the build offers one language, and a wrapper would be an empty
          block under the button. */}
      <LanguageSelector className="mt-6 w-full text-left" />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 2 -- Configuration
// ---------------------------------------------------------------------------

type BackendMode = 'local' | 'remote' | 'shared';

/**
 * The routing a deployment mode implies, before the user says otherwise.
 *
 * FINISH.md P3-40, then P0-1637 -- and the second row is here because the
 * first fix special-cased ONE branch of a three-branch enum.
 *
 * P3-40 removed `useState('auto')` and made local mode default to local
 * routing. Every OTHER mode kept the old default, justified in this comment as
 * *"remote and shared servers do their own routing, and Auto is what asks the
 * server to decide."* That justification is not what the screen says. `Auto`'s
 * own visible description is *"RigRun chooses local or cloud for each message.
 * Messages it sends to cloud leave this computer"*, and selecting it reveals
 * the OpenRouter key field -- the exact panel P3-40 was filed to stop the
 * wizard opening by itself. Measured on a static production build at
 * 1600x1000: clicking **Shared** ("a RigRun server already running on your
 * LAN. No token needed") checked `auto` at y910 with the sticky footer
 * covering y912-1000, so the ONLY on-screen radio that changed was the one the
 * user could not see. At 1366x768 the whole routing fieldset is below the
 * fold.
 *
 * So the default is the same for every branch now, and it is the one that
 * cannot send a message off this machine. That is also the only default the
 * Welcome screen's promise survives: *"Nothing you type leaves this computer
 * unless you point RigRun at a server or add a cloud API key... neither is on
 * by default."*
 *
 * This says nothing about what a remote or shared SERVER does internally --
 * that is the server's business and it is not what this preference records.
 * What it records is whether the DESKTOP is asking for cloud egress, and a
 * stranger who has just chosen a LAN box has not asked for that.
 */
function routingDefaultFor(_mode: BackendMode): ModelPreference {
  return 'local';
}

function ConfigureStep({
  onNext,
  onBack,
}: {
  onNext: (mode: BackendMode) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation('onboarding');
  const [showExperimental] = useShowExperimentalFeatures();
  const [backendMode, setBackendMode] = useState<BackendMode>('local');
  // P0-106: EMPTY, not `http://localhost:8787`. This field was pre-filled with
  // the default port and then written to the preference store unconditionally
  // by handleSave below -- in every mode, including the local one, where the
  // user is never shown the field at all. api.ts then read that value back as
  // an address a person had chosen and issued ABSOLUTE URLs from it, bypassing
  // the dev proxy, so a dev browser configured to another port was reading the
  // :8787 backend's conversations and projects. Nobody typed :8787; this line
  // did. It also made remote mode default to the user's OWN machine (P0-74).
  const [backendUrl, setBackendUrl] = useState('');
  const [bearerToken, setBearerToken] = useState('');
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle');
  const [testError, setTestError] = useState('');
  /**
   * FINISH.md P3-40. This was `useState('auto')` in every mode, so choosing
   * "Run everything on this computer -- fully offline capable" left routing on
   * Auto, which immediately revealed an OpenRouter key field offering '300+
   * cloud models'. The offline install's DEFAULT was a cloud-routing install,
   * on the screen where the user had just said the opposite.
   *
   * The default now follows the deployment mode, which is the answer the user
   * has already given: local deployment -> local routing. `routingTouched`
   * exists so that following the mode is only a DEFAULT -- once a person has
   * picked a routing option themselves, changing the mode must not overwrite
   * their choice.
   */
  const [model, setModel] = useState<ModelPreference>(routingDefaultFor('local'));
  const [routingTouched, setRoutingTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cloudKey, setCloudKey] = useState('');
  const [cloudKeyStatus, setCloudKeyStatus] = useState<'idle' | 'saving' | 'success' | 'error'>('idle');
  const [cloudKeyError, setCloudKeyError] = useState('');
  /**
   * FINISH.md P0-129. Which credential the OS secure store refused, and why.
   *
   * Non-empty means the wizard DID NOT save that credential and DID NOT
   * advance. That is the whole point: the old code caught the refusal, wrote
   * the secret to plaintext localStorage and called `onNext`, so the user
   * reached the next screen believing a token was stored securely when it was
   * sitting in a file. Rendered below the Continue button; see the `role=alert`
   * block in the JSX.
   */
  const [secretStoreError, setSecretStoreError] = useState('');

  // Load any previously saved values
  useEffect(() => {
    async function loadPrefs() {
      const savedMode = await prefGet('backend_mode');
      const savedUrl = await prefGet('backend_url');
      const savedToken = await prefGet('backend_bearer_token');
      const savedModel = await prefGet('model_preference');
      if (savedMode === 'local' || savedMode === 'remote' || savedMode === 'shared') {
        setBackendMode(savedMode);
        if (!savedModel) setModel(routingDefaultFor(savedMode));
      }
      if (savedUrl) setBackendUrl(savedUrl);
      if (savedToken) setBearerToken(savedToken);
      if (savedModel === 'local' || savedModel === 'cloud' || savedModel === 'auto') {
        // A stored routing preference IS a choice this person made, so mode
        // changes must not silently revise it.
        setModel(savedModel);
        setRoutingTouched(true);
      }
    }
    loadPrefs();
  }, []);

  // P0-106: there is deliberately NO "default URL per mode" effect here. It
  // used to re-write the field to `http://localhost:8787` whenever the mode was
  // local and the field did not already look local -- so merely clicking
  // through the wizard, or switching back from remote, re-armed the hardcoded
  // address that handleSave then persisted. Local mode needs no backend
  // address: absence is the correct configuration, and backendBase() above
  // turns absence into the right thing for each environment.

  /**
   * FINISH.md P3-43. This reported the raw platform error. A wrong address and
   * an offline machine both produced the string 'Failed to fetch' -- a fetch
   * `TypeError`, addressed to a programmer -- and a server that answered with
   * an error produced 'Server returned HTTP 401' with no hint that a bearer
   * token is the thing that fixes it. Four causes, one useless sentence.
   *
   * It also hand-rolled its own Authorization header, which is the second copy
   * of a rule `apiFetch` already owns (P0-71 removed the other three). It goes
   * through the shared client now, with `baseUrl` set to the address in the
   * FORM rather than the saved one -- testing a value nobody has saved yet is
   * the entire point of the button.
   */
  // -------------------------------------------------------------------------
  // FINISH.md P0-365 — THIS BUTTON COULD NEVER SUCCEED, AND IT BLAMED THE USER.
  // -------------------------------------------------------------------------
  //
  // Driven in a packaged build: `connect-src` carries the SAVED backend origin,
  // so a NEWLY TYPED url is refused by Chromium before any request leaves the
  // renderer — and `apiFetch` cannot tell that refusal from a dead server, so
  // this reported *"Nothing answered at ..."* about a machine that answered
  // `curl` with 200 in the same second. Testing an address nobody has saved yet
  // is the ENTIRE POINT of the button, and the policy forbids exactly that.
  //
  // THE FIX SIDESTEPS THE POLICY RATHER THAN WIDENING IT. `connect-src` is a
  // real control: it is what stops a compromised renderer talking to an
  // arbitrary host, and adding "whatever the user typed" to it would dissolve
  // that for the sake of one probe. The main process has no renderer CSP, and
  // `backend:testConnection` already existed there — written for
  // settings-backend-tab.tsx, which has routed through it the whole time while
  // this screen, the one a stranger meets FIRST, did not. Another built half
  // that was never joined.
  //
  // The browser path below is unchanged and must stay: there is no main process
  // in `next dev`, and the dev server's rewrites make a relative fetch work.
  const testConnection = useCallback(async () => {
    const base = backendUrl.trim().replace(/\/+$/, '');
    setTestStatus('testing');
    setTestError('');

    if (isElectronAvailable() && typeof window.rigrun?.backend?.testConnection === 'function') {
      // No try/catch swallow: the handler answers `{ok, message}` for every
      // outcome it knows, and an IPC failure is a real error that must not be
      // rendered as "your server did not answer".
      try {
        const result = await window.rigrun.backend.testConnection(
          base,
          bearerToken.trim() || undefined,
        );
        setTestStatus(result.ok ? 'ok' : 'fail');
        setTestError(result.ok ? '' : result.message);
      } catch (err) {
        setTestStatus('fail');
        // Named as what it is. A broken bridge is not a statement about the
        // address the user typed, and saying it is would be the same defect
        // this row is about with a different subject.
        setTestError(
          t('failure.probeUnavailable', {
            detail: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      return;
    }

    try {
      await apiFetch('/health', {
        baseUrl: base,
        // `undefined`, not `null`: apiFetch reads that as "resolve a token the
        // normal way" rather than "send none", which is what a LAN server with
        // no key needs and what an already-signed-in app should do.
        token: bearerToken.trim() || undefined,
        timeoutMs: 8_000,
      });
      setTestStatus('ok');
    } catch (err) {
      setTestStatus('fail');
      setTestError(describeFailure(t, classifyBackendFailure(err), `${base}/health`));
    }
  }, [backendUrl, bearerToken, t]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setSecretStoreError('');
    try {
      await prefSet('backend_mode', backendMode);
      // P0-106 / P3-144. A stored `backend_url` means "a person typed this
      // address", because that is what apps/desktop/src/lib/api.ts takes it to
      // mean before it starts emitting absolute URLs from it. So write it only
      // when there is something to write, and CLEAR it when there is not --
      // otherwise a stale address from an earlier run survives a switch to
      // "Run everything on this computer" and keeps steering the app at it.
      const trimmedBackendUrl = backendUrl.trim();
      if (trimmedBackendUrl) {
        await prefSet('backend_url', trimmedBackendUrl);
      } else {
        await prefDelete('backend_url');
      }
      await prefSet('model_preference', model);
      if (backendMode === 'remote' || backendMode === 'shared') {
        if (bearerToken.trim()) {
          await prefSet('backend_bearer_token', bearerToken.trim());
        }
      }

      // If a cloud key was entered, configure the backend and persist it.
      //
      // FINISH.md P0-71. Two defects, one of them inverted. (a) This was a bare
      // `fetch` with no Authorization header, so it 401s the instant the server
      // is not started with `-no-auth`; it goes through `apiFetch` now. (b) The
      // key was DESTROYED on any non-2xx -- `res.ok === false` fell out of the
      // block having written nothing and said nothing -- while a total failure
      // (connection refused, throw) reached the catch and preserved it. The
      // failure modes were backwards: the more informative the failure, the more
      // data was lost. The key the user typed is theirs either way, so it is
      // persisted FIRST and the backend call is a best-effort hot-configure on
      // top of it.
      //
      // FINISH.md P3-151, the half 31G left. Both branches below SET
      // `cloudKeyStatus` and `cloudKeyError`, and nothing in this component
      // ever rendered either -- eslint flagged them unused and they stayed
      // unused. So a failed key save told the user nothing, the wizard
      // advanced, and they arrived at Ready believing a key was configured and
      // validated when neither had been established. The same
      // built-but-never-joined shape as `TruncateForContext` and
      // `loadArtifacts`: the error UI's data existed and the UI did not.
      //
      // Two changes make the state readable rather than merely written:
      // the block below is RENDERED (search `cloudKeyStatus` in the JSX), and
      // the error branch RETURNS instead of falling through to `onNext`. A
      // message shown for the few milliseconds before the step unmounts is not
      // a message.
      const trimmedKey = cloudKey.trim();
      if (trimmedKey && (model === 'cloud' || model === 'auto')) {
        const keyBase = backendBase(backendUrl);
        await prefSet('openrouter_api_key', trimmedKey);
        setCloudKeyStatus('saving');
        setCloudKeyError('');
        try {
          await apiFetch('/v1/config/cloud-key', {
            baseUrl: keyBase,
            method: 'POST',
            body: JSON.stringify({ api_key: trimmedKey }),
            timeoutMs: 10_000,
          });
          setCloudKeyStatus('success');
        } catch (err) {
          // Saved locally regardless; startup applies it. What differs is what
          // we can honestly say about the live backend -- and saying it is the
          // point, so this does NOT advance.
          const failure = classifyBackendFailure(err);
          setCloudKeyStatus('error');
          setCloudKeyError(
            failure.kind === 'unreachable'
              ? t('configure.cloudKey.savedUnreachable', { url: keyBase || location.origin })
              : t('configure.cloudKey.savedRejected', {
                  url: keyBase || location.origin,
                  detail: describeFailure(t, failure, keyBase || location.origin),
                }),
          );
          setSaving(false);
          return;
        }
      }

      onNext(backendMode);
    } catch (err) {
      // FINISH.md P0-129. THE branch that used to read "continue anyway since
      // localStorage fallback in prefSet should have persisted the value".
      //
      // For a credential there is no longer a fallback to continue past, and
      // continuing would be the lie: the wizard would advance, the user would
      // believe the token was stored, and nothing would hold it. So a refused
      // credential HALTS the step and names itself. The non-secret preferences
      // above it are already written -- they are attempted first precisely so a
      // secret refusal does not cost the user the rest of the form.
      if (err instanceof SecretStorageUnavailableError) {
        setSecretStoreError(
          t('configure.secretStore.refused', { key: err.key, detail: err.reason }),
        );
        setSaving(false);
        return;
      }
      // Anything else: a non-secret write that degraded is not an error (it
      // returns rather than throws), so reaching here means something the
      // wizard cannot classify. Advancing was the pre-existing behaviour and
      // this change does not widen its scope.
      onNext(backendMode);
    } finally {
      setSaving(false);
    }
  }, [backendMode, backendUrl, bearerToken, model, cloudKey, onNext, t]);

  const radioOptions: { value: ModelPreference; label: string; description: string }[] = [
    {
      value: 'local',
      label: t('configure.routing.local.label'),
      /**
       * P0-1637. The no-egress option is now the default in EVERY deployment
       * mode, so its sentence has to be true in every one. "Every message is
       * answered by a model running on this computer" is false the moment the
       * backend is a box on the LAN -- the model runs THERE -- and a default
       * whose description is false is the same defect one rung down. Two
       * sentences, one fact: no message goes to a cloud provider.
       *
       * Two literal `t()` calls rather than a computed key: scripts/i18n-gate
       * reads the first argument as a string literal, and the lookup-table
       * form makes both keys read as orphans (see the trap pinned by
       * p0-275-footprint-provenance).
       */
      description:
        backendMode === 'local'
          ? t('configure.routing.local.description')
          : t('configure.routing.local.descriptionServer'),
    },
    {
      value: 'cloud',
      label: t('configure.routing.cloud.label'),
      description: t('configure.routing.cloud.description'),
    },
    {
      value: 'auto',
      label: t('configure.routing.auto.label'),
      description: t('configure.routing.auto.description'),
    },
  ];

  // P3-136. Whether this build can install and start a backend at all.
  // Spelled the same way as the three other steps that ask it, so the
  // wizard cannot come to disagree with itself about what it can do.
  const hasSetupApi = isElectronAvailable() && 'setup' in (window.rigrun ?? {});
  return (
    <div className="flex flex-col">
      <h1 className="mb-1 text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>{t('configure.title')}</h1>
      <p className="mb-6 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
        {t('configure.subtitle')}
      </p>

      {/* --- Deployment mode ---
          FINISH.md P3-40. These three labels were 'Run everything on this
          computer', 'Connect to a shared server' and 'Connect to a server on
          this network', storing 'local', 'remote' and 'shared' -- so the option
          reading SHARED stored `remote`, and a user who chose it opened
          Settings to find REMOTE selected. Their descriptions were also
          near-identical ('Recommended if you were given a server URL and API
          key by an administrator' vs 'Same as above but for a pre-existing
          RigRun server on your LAN'), a distinction a first-time user cannot
          make.
          One vocabulary now, and it is the one already settled in
          apps/desktop/src/features/sidebar/settings-backend-tab.tsx by 32D/31G
          -- Local / Remote / Shared, with that panel's own descriptions --
          rather than a fourth set of words invented here. */}
      <fieldset className="mb-2">
        {/* FINISH.md P3-41. This legend was `sr-only`, so the single most
            consequential choice in the wizard — where the product runs — was
            the only group on the screen with no visible heading, while the
            LESS important Model Routing group forty lines down had one. A
            sighted user met three radio buttons under nothing.

            Styled from that group's legend rather than from a new rule, so the
            two read as one form. The string already exists and is already
            translated; it was simply hidden. */}
        <legend className="mb-2 block text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {t('configure.deploymentLegend')}
        </legend>
        <div className="space-y-2">
          {([
            { value: 'local', label: t('configure.mode.local.label'),
              // P3-34: the numbers come from MODEL_OPTIONS, and the vendor
              // claim is gone. This sentence used to assert "an NVIDIA GPU with
              // 24 GB or more"; the table's entry model needs 6 GB and Elite
              // mode ships on a 16 GB AMD card, so the sentence was sending
              // away exactly the hardware it targets.
              // P3-1838: the disk figures are derived too, for the same
              // reason the VRAM figures are.
              //
              // FINISH.md P3-136 -- AND THE OBVIOUS FIX WAS THE WRONG ONE.
              //
              // The row says Local is offered in the browser build "where
              // there is no bundled server to spawn, stranding the app with
              // nothing to connect to and no explanation". The implied cure
              // -- hide the option -- was measured against what `local`
              // actually MEANS in a browser and rejected: `backendBase('')`
              // yields a RELATIVE base there, so Local is "use the backend
              // that serves this page", which is exactly right under
              // `next dev` and is the only mode the published demo can use.
              // Removing it would strand the two browser configurations that
              // work in order to describe one that does not.
              //
              // What IS false in a browser is the SENTENCE: "Installs Ollama
              // and downloads models" promises an install that needs the
              // Electron setup bridge, which is absent. Two literal t()
              // calls, for the reason given on the routing options below:
              // i18n-gate reads the first argument as a literal and a
              // computed key makes both read as orphans.
              description: hasSetupApi
                ? t('configure.mode.local.description', {
                    minVram: localVramRangeGB().min,
                    maxVram: localVramRangeGB().max,
                    minDisk: localModelDiskRangeGB().min,
                    maxDisk: localModelDiskRangeGB().max,
                  })
                : t('configure.mode.local.descriptionBrowser') },
            { value: 'remote', label: t('configure.mode.remote.label'),
              description: t('configure.mode.remote.description') },
            { value: 'shared', label: t('configure.mode.shared.label'),
              description: t('configure.mode.shared.description') },
          ] as { value: BackendMode; label: string; description: string }[])
            .filter((opt) => showExperimental || opt.value === 'local')
            .map(opt => (
            <label
              key={opt.value}
              className="flex cursor-pointer items-start gap-3 rounded-md p-3"
              style={{
                border: backendMode === opt.value ? '1px solid var(--c-accent)' : '1px solid var(--c-border)',
                backgroundColor: backendMode === opt.value ? 'var(--c-bg-elevated)' : 'var(--c-bg-surface)',
              }}
            >
              <input
                type="radio"
                name="backend-mode"
                value={opt.value}
                checked={backendMode === opt.value}
                onChange={() => {
                  setBackendMode(opt.value);
                  setTestStatus('idle');
                  // P3-40: routing follows the deployment answer UNTIL the user
                  // gives a routing answer of their own. Picking Local and
                  // leaving Auto selected is what made the offline install
                  // default to cloud routing.
                  if (!routingTouched) setModel(routingDefaultFor(opt.value));
                  // P0-106: choosing "Run everything on this computer" clears any
                  // address the user typed for a server they are no longer using.
                  // Note the direction: this only ever EMPTIES the field. The
                  // effect that used to live above did the opposite -- it FILLED
                  // it with `http://localhost:8787` on the way into local mode,
                  // and handleSave then persisted that as though someone had
                  // chosen it. Local mode wants no address; a power user pointing
                  // it at a non-default port can still type one into Advanced
                  // Settings below, and that one is theirs and is kept.
                  if (opt.value === 'local') setBackendUrl('');
                }}
                className="mt-1"
                /* FINISH.md P3-1000 -- TWO RADIO GROUPS ON ONE SCREEN, IN TWO
                   COLOURS, ONE OF THEM RED.

                   This input carried no `accentColor`, so it computed
                   `accent-color: auto` -- the platform default, which paints
                   the checked dot RED on this theme. `input[name=
                   "model-preference"]` 200 px below has always set
                   `var(--c-accent)`. By sight on the 2026-09-15 packaged build
                   the RECOMMENDED, pre-selected deployment option wore the
                   product's danger colour and the routing option under it wore
                   the accent, while both asserted "checked" identically to any
                   DOM query -- which is why every gate called it green.

                   One line, and it is the SAME line the other group already
                   has, deliberately: two spellings of one decision is how the
                   groups diverged in the first place. */
                style={{ accentColor: 'var(--c-accent)' }}
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>{opt.label}</div>
                <div className="mt-0.5 text-xs" style={{ color: 'var(--c-text-secondary)' }}>{opt.description}</div>
              </div>
              {opt.value !== 'local' && <FeatureTierTag featureId="remote-shared-modes" />}
            </label>
          ))}
        </div>
      </fieldset>
      <p className="mb-6 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        {t('configure.modeMatchesSettings')}
      </p>

      {/* Remote/shared server fields */}
      {(backendMode === 'remote' || backendMode === 'shared') && (
        <div className="mb-6 rounded-md p-4" style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}>
          <label htmlFor="onboarding-remote-url" className="mb-1 block text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('configure.serverUrl')}
          </label>
          <input
            id="onboarding-remote-url"
            type="url"
            value={backendUrl}
            onChange={(e) => { setBackendUrl(e.target.value); setTestStatus('idle'); }}
            /* P0-74: this used to be a real host on the developer's own Tailnet,
               shipped as example copy in the field most likely to end up in a
               screenshot. Both examples are now RFC 5737 / RFC 2606 documentation
               addresses, which are reserved for exactly this and cannot route to
               anyone. Never put an address you can reach in a placeholder. */
            placeholder={backendMode === 'shared' ? 'http://192.0.2.10:8787' : 'https://rigrun.example.com:4443'}
            className="input-glow w-full rounded-md px-4 py-2.5"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-elevated)',
              color: 'var(--c-text-primary)',
              outline: 'none',
            }}
          />
          <label htmlFor="onboarding-bearer" className="mb-1 mt-3 block text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('configure.apiKey')}
          </label>
          <input
            id="onboarding-bearer"
            type="password"
            value={bearerToken}
            onChange={(e) => { setBearerToken(e.target.value); setTestStatus('idle'); }}
            placeholder={t('configure.apiKeyPlaceholder')}
            className="input-glow w-full rounded-md px-4 py-2.5 font-mono text-sm"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-elevated)',
              color: 'var(--c-text-primary)',
              outline: 'none',
            }}
          />
          <p className="mt-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {t('configure.apiKeyHint')}
          </p>
          <div className="mt-3 flex flex-col gap-2">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={testConnection}
                disabled={testStatus === 'testing' || !backendUrl.trim()}
                className="rounded-md px-3 py-1.5 text-sm font-medium"
                style={{
                  border: '1px solid var(--c-border)',
                  backgroundColor: 'var(--c-bg-elevated)',
                  color: 'var(--c-text-primary)',
                  opacity: testStatus === 'testing' || !backendUrl.trim() ? 0.6 : 1,
                }}
              >
                {testStatus === 'testing' ? t('configure.testing') : t('configure.test')}
              </button>
              {testStatus === 'ok' && (
                <span className="text-xs font-medium" style={{ color: 'var(--c-success)' }}>
                  {t('configure.testOk')}
                </span>
              )}
            </div>
            {/* P3-43: the failure gets a full-width block of its own rather than
                a truncated inline span, because it now has a cause and a remedy
                in it instead of the two words 'Failed to fetch'. */}
            {testStatus === 'fail' && testError && (
              <p
                role="alert"
                className="rounded-md px-3 py-2 text-xs leading-relaxed"
                style={{
                  border: '1px solid color-mix(in srgb, var(--c-danger) 30%, transparent)',
                  backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
                  color: 'var(--c-danger)',
                }}
              >
                {testError}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Backend URL — collapsed by default for non-technical users */}
      <details className="mb-5">
        <summary
          className="cursor-pointer text-xs font-medium select-none"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {t('configure.advanced')}
        </summary>
        <div className="mt-2">
          <label
            htmlFor="onboarding-backend-url"
            className="mb-1 block text-sm font-medium"
            style={{ color: 'var(--c-text-primary)' }}
          >
            {t('configure.backendUrl')}
          </label>
          <input
            id="onboarding-backend-url"
            type="url"
            value={backendUrl}
            onChange={(e) => setBackendUrl(e.target.value)}
            /* P0-106: a PLACEHOLDER, never a value. Blank here is a real and
               correct configuration -- see the helper text below -- and the
               moment this address became the field's initial value it was
               persisted for people who never opened this panel. */
            placeholder={t('configure.backendUrlPlaceholder')}
            className="input-glow w-full rounded-md px-4 py-2.5"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-surface)',
              color: 'var(--c-text-primary)',
              outline: 'none',
            }}
          />
          <p className="mt-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {t('configure.backendUrlHint')}
          </p>
        </div>
      </details>

      {/* Model preference */}
      <fieldset className="mb-2">
        <legend className="mb-2 block text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {t('configure.routingLegend')}
        </legend>
        <div className="space-y-2">
          {radioOptions.map((opt) => (
            <label
              key={opt.value}
              className={`flex cursor-pointer items-start gap-3 rounded-lg p-3 transition-all duration-200 ${model === opt.value ? 'card-selected-glow' : 'hover:brightness-110'}`}
              style={{
                border: model === opt.value
                  ? '1px solid var(--c-accent)'
                  : '1px solid var(--c-border)',
                backgroundColor: model === opt.value
                  ? 'color-mix(in srgb, var(--c-accent) 8%, var(--c-bg-surface))'
                  : 'var(--c-bg-surface)',
              }}
            >
              <input
                type="radio"
                name="model-preference"
                value={opt.value}
                checked={model === opt.value}
                onChange={() => { setModel(opt.value); setRoutingTouched(true); }}
                className="mt-0.5 h-4 w-4"
                style={{ accentColor: 'var(--c-accent)' }}
              />
              <div>
                <span className="flex items-center gap-2 text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
                  <span>{opt.label}</span>
                  {opt.value !== 'local' && <FeatureTierTag featureId="cloud-models" />}
                </span>
                <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                  {opt.description}
                </p>
              </div>
            </label>
          ))}
        </div>
      </fieldset>
      {/* Shown only until the user answers for themselves, because after that
          the sentence is about a default that no longer applies.
          The wrapper keeps the spacing constant either way.

          P0-1637 replaced `configure.routingFollowsMode` here. That sentence
          -- "set to match the deployment mode you chose above" -- was TRUE of
          the old rule and is the thing that made the old rule sound harmless:
          it described `auto` under a shared server as a consequence of the
          user's own choice. The default is the same in all three modes now, so
          the sentence has to say which default it is. */}
      <div className="mb-6">
        {!routingTouched && (
          <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {t('configure.routingDefaultIsLocal')}
          </p>
        )}
      </div>

      {/* Cloud API Key (shown when cloud or auto routing is selected) */}
      {(model === 'cloud' || model === 'auto') && (
        <div className="mb-6">
          <label
            htmlFor="onboarding-cloud-key"
            className="mb-1 block text-sm font-medium"
            style={{ color: 'var(--c-text-primary)' }}
          >
            {t('configure.cloudKeyLabel')}
            <span className="ml-1 text-xs font-normal" style={{ color: 'var(--c-text-secondary)' }}>{t('configure.optional')}</span>
          </label>
          <input
            id="onboarding-cloud-key"
            type="password"
            value={cloudKey}
            onChange={(e) => setCloudKey(e.target.value)}
            placeholder="sk-or-v1-..."
            autoComplete="off"
            spellCheck={false}
            className="input-glow w-full rounded-md px-4 py-2.5"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-surface)',
              color: 'var(--c-text-primary)',
              outline: 'none',
            }}
          />
          <p className="mt-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {t('configure.cloudKeyHintBefore')}
            <a href="https://openrouter.ai/keys" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--c-accent)', textDecoration: 'underline' }}>{t('configure.cloudKeyLink')}</a>
            {t('configure.cloudKeyHintAfter')}
          </p>

          {/* FINISH.md P3-151. THE RENDER. `cloudKeyStatus` and
              `cloudKeyError` were declared, set on every path, and read by
              nothing -- so a rejected key produced a wizard that advanced in
              silence and a user who believed a key was configured and
              validated. All three non-idle states appear here, and the error
              state additionally HALTS the step (see handleSave), because a
              notice rendered on a component that unmounts in the same tick is
              not a notice. */}
          {cloudKeyStatus === 'saving' && (
            <p className="mt-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {t('configure.cloudKey.checking')}
            </p>
          )}
          {cloudKeyStatus === 'success' && (
            <p className="mt-2 text-xs font-medium" style={{ color: 'var(--c-success)' }}>
              {t('configure.cloudKey.accepted')}
            </p>
          )}
          {cloudKeyStatus === 'error' && (
            <div
              role="alert"
              className="mt-2 rounded-md px-3 py-2 text-xs"
              style={{
                border: '1px solid color-mix(in srgb, var(--c-danger) 30%, transparent)',
                backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
                color: 'var(--c-danger)',
              }}
            >
              <p className="font-semibold">{t('configure.cloudKey.errorTitle')}</p>
              <p className="mt-1 leading-relaxed">{cloudKeyError}</p>
              <div className="mt-2 flex gap-3">
                <button
                  type="button"
                  onClick={handleSave}
                  className="font-medium underline"
                  style={{ color: 'var(--c-danger)' }}
                >
                  {t('configure.cloudKey.tryAgain')}
                </button>
                {/* The key IS saved on this machine either way (P0-71 made that
                    the case), so moving on is legitimate -- it just has to be
                    the user's decision rather than something that happened to
                    them. */}
                <button
                  type="button"
                  onClick={() => onNext(backendMode)}
                  className="font-medium underline"
                  style={{ color: 'var(--c-danger)' }}
                >
                  {t('configure.cloudKey.continueAnyway')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Navigation.
          P3-43: `sticky bottom-0`. At the app's own minimum window size this
          step's primary action sat roughly 380px below the fold with nothing to
          suggest it was there, on the one screen a first run cannot proceed
          past. The buttons now ride the bottom of the viewport while the form
          scrolls underneath; the negative margins and padding let the opaque
          strip reach the card's edges so content does not show through beside
          it. */}
      {/* FINISH.md P0-129. A credential the OS secure store refused. This is
          the "say so" half of "a secret must refuse and say so" -- without a
          render it would be the P3-151 shape again: state that is set on every
          path and read by nothing. It sits ABOVE the sticky button row rather
          than inside it so it cannot be scrolled out of view while Continue
          stays on screen. */}
      {secretStoreError && (
        <div
          role="alert"
          className="mb-4 rounded-md px-3 py-2 text-xs"
          style={{
            border: '1px solid color-mix(in srgb, var(--c-danger) 30%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
            color: 'var(--c-danger)',
          }}
        >
          <p className="font-semibold">{t('configure.secretStore.errorTitle')}</p>
          <p className="mt-1 leading-relaxed">{secretStoreError}</p>
          <p className="mt-1 leading-relaxed">{t('configure.secretStore.remedy')}</p>
        </div>
      )}
      <div
        className="sticky bottom-0 -mx-8 -mb-8 px-8 pb-8 pt-4"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          borderTop: '1px solid var(--c-border)',
          /*
            FINISH.md P3-1001 -- "the sticky footer eats the control group
            beneath it, AND NOTHING SAYS THE PAGE SCROLLS."

            Both halves were measured on the 2026-09-15 packaged build, and
            they are not equally fixable. The occlusion itself is what `sticky`
            IS: the strip rides the viewport until the scroll reaches its
            natural position, and at full scroll every control below it is
            reachable -- P3-43 made it sticky on purpose, because the primary
            action used to sit 380 px below the fold on the one screen a first
            run cannot proceed past. Reserving its height would put that
            problem back.

            The half that is a defect is the SIGNAL. The strip is opaque, the
            card behind it draws no scrollbar, and the border-top alone reads
            as the edge of the page -- so "Local only" sliced horizontally
            through its middle looks like a broken render rather than content
            continuing underneath. An upward shadow is the difference between
            an edge and an overlay, and it costs one property.

            Raw rgba deliberately: a shadow is an opacity over whatever is
            behind it, not a role in the palette, and there is no shadow token
            in globals.css to spend here.
          */
          boxShadow: '0 -10px 16px -10px rgba(0, 0, 0, 0.45)',
        }}
      >
        {/* FINISH.md P0-1637 -- THE EGRESS ANSWER RIDES WITH THE BUTTON THAT
            COMMITS IT.

            The routing fieldset is the only control on this screen whose value
            is a statement about where a person's words go, and it is the one
            furthest from the button that saves it. Measured on a static
            production build: at 1600x1000 the Auto row occupies y910-974 while
            this strip covers y912-1000, so `elementFromPoint` at the row's
            centre returns this div; at 1366x768 the fieldset's own LEGEND sits
            at y739, below this strip's top edge at y680, and the OpenRouter
            key field is at y1042 -- 274px past the bottom of the window.

            The default no longer arms cloud routing (`routingDefaultFor`), so
            nothing reaches this state without a deliberate click. But a
            deliberate click is exactly what this has to survive: the person
            who chooses Cloud or Auto, scrolls back up to correct a server URL,
            and presses Continue should not have to remember what they chose.
            Same placement rule as the secret-store alert above -- not inside
            the button row, but inside the strip that stays on screen. */}
        {(model === 'cloud' || model === 'auto') && (
          <p
            data-testid="onboarding-egress-notice"
            className="mb-3 rounded-md px-3 py-2 text-xs leading-relaxed"
            style={{
              border: '1px solid color-mix(in srgb, var(--c-warning) 40%, transparent)',
              backgroundColor: 'color-mix(in srgb, var(--c-warning) 10%, transparent)',
              color: 'var(--c-text-primary)',
            }}
          >
            {t('configure.egressNotice')}
          </p>
        )}
        <div className="flex gap-3">
        <button
          type="button"
          onClick={onBack}
          className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium"
          style={{
            border: '1px solid var(--c-border)',
            color: 'var(--c-text-primary)',
          }}
        >
          {t('configure.back')}
        </button>
        <button
          type="button"
          onClick={handleSave}
          /* P0-106: only remote/shared need an address, and there the user is
             shown the field and must fill it in. Local mode needs none, so
             requiring one here is what made the pre-filled default look
             load-bearing -- gating Continue on a value nobody was asked for is
             how the wizard came to write one on their behalf. */
          disabled={((backendMode === 'remote' || backendMode === 'shared') && !backendUrl.trim()) || saving}
          className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50"
          style={{
            backgroundColor: 'var(--c-accent)',
            color: 'var(--c-bg-primary)',
          }}
        >
          {saving ? t('configure.saving') : t('configure.continue')}
        </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 3 -- Ollama Setup
// ---------------------------------------------------------------------------

function OllamaSetupStep({
  onNext,
  onBack,
  onSkip,
}: {
  onNext: () => void;
  onBack: () => void;
  onSkip: () => void;
}) {
  const { t } = useTranslation('onboarding');
  const [checking, setChecking] = useState(true);
  /**
   * P0-1649. Seconds spent on this check, and the reason it exists is that the
   * app's OWN startup screen already does this — "Starting the API 2s", with a
   * live counter — while this step showed a pulsing dot for 40-60 seconds and
   * said nothing about how long it had been there. A pulsing dot and a stopped
   * one look the same; a number that moves is the difference between waiting
   * and wondering whether it has hung.
   */
  const [checkSeconds, setCheckSeconds] = useState(0);
  /** P0-1649. A start is in flight, fired by the button this branch now has. */
  const [starting, setStarting] = useState(false);
  const [ollamaInstalled, setOllamaInstalled] = useState(false);
  const [ollamaRunning, setOllamaRunning] = useState(false);
  /**
   * The engine's own address, when the main process could name one -- P0-213.
   *
   * `null` means the answer predates the field (an older shell), which is a
   * different state from "it is on this machine" and is rendered as the old
   * screen was rather than as a claim about locality nobody made.
   */
  const [engine, setEngine] = useState<EngineFacts | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installStatus, setInstallStatus] = useState('');
  const [error, setError] = useState<string | null>(null);
  /**
   * P0-301. Non-null means the user asked to install and is being shown what it
   * costs; the inner `plan` is null only while the cost is still being read.
   * Nothing is on the wire while this is set except the size probe.
   */
  const [pendingInstall, setPendingInstall] = useState<{ plan: InstallPlan | null } | null>(null);
  /**
   * Bytes that have actually arrived, and the denominator the server declared.
   *
   * `total` null means no `Content-Length` was sent, and the screen then shows
   * bytes with NO percentage. A fraction over a denominator nobody sent is the
   * fabricated-count defect (P3-297), and on this screen it would be a
   * fabricated ETA for a 1.5 GB transfer.
   */
  const [installBytes, setInstallBytes] = useState<{ received: number; total: number | null } | null>(null);
  /**
   * Set by Cancel before it aborts -- P0-301, the same mechanism the model pull
   * uses. A cancelled download returns through the same `{ success: false }` as
   * a dead network, and "Installation failed" is a false statement about a
   * transfer the user stopped on purpose.
   */
  const cancelledInstall = useRef(false);

  const hasSetupApi = isElectronAvailable() && 'setup' in (window.rigrun ?? {});

  useEffect(() => {
    async function check() {
      if (!hasSetupApi) {
        // Browser mode: skip Ollama setup
        setChecking(false);
        return;
      }
      try {
        // P0-213: the ENGINE is asked about first, and the local binary second.
        //
        // The order was the other way round, and that is what made this screen
        // wrong on a machine whose router adopted a remote model server:
        // `checkOllama()` looks for ollama.exe ON THIS DISK, found none, and the
        // step rendered "Ollama not found" with an Install button -- offering to
        // install an engine on this computer while another one was already
        // answering every message. A remote engine that answers is the whole
        // question this step exists to settle, so nothing about this machine's
        // filesystem is consulted until the engine has been asked.
        const status = await window.rigrun!.setup.ollamaStatus();
        const facts: EngineFacts | null =
          typeof status?.host === 'string'
            ? {
                running: Boolean(status.running),
                host: status.host,
                source: status.source,
                onThisMachine: Boolean(status.onThisMachine),
                supervised: Boolean(status.supervised),
              }
            : null;
        setEngine(facts);
        setOllamaRunning(Boolean(status?.running));

        if (facts && !facts.onThisMachine) {
          // Supervise nothing. There is no local binary to look for, no local
          // process to start, and `startOllama()` would decline anyway.
          setOllamaInstalled(true);
        } else {
          const { installed } = await window.rigrun!.setup.checkOllama();
          setOllamaInstalled(installed);
          if (installed && !status?.running) {
            // Try to start it
            const { ready } = await window.rigrun!.setup.startOllama();
            setOllamaRunning(ready);
          }
        }
      } catch {
        setError(t('engine.checkFailed'));
      }
      setChecking(false);
    }
    check();
  }, [hasSetupApi, t]);

  /**
   * P0-1649. The elapsed counter, which runs only while the check is in
   * flight and is cleared with it. One interval, no timestamp arithmetic: the
   * number is seconds SPENT WAITING, which is the only thing a person on this
   * screen wants to know, and it must never outlive the wait it describes.
   */
  useEffect(() => {
    if (!checking) {
      setCheckSeconds(0);
      return;
    }
    const id = setInterval(() => setCheckSeconds((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [checking]);

  /**
   * P0-1649. Ask the shell to start the engine, from the branch that says it
   * is not running.
   *
   * This is the SAME call the check effect above makes — `setup:start-ollama`,
   * the one the packaged app already fires on launch — not a second path to
   * the same capability. It is a button here because the effect's single
   * attempt is exactly what failed, and the user had no way to ask for
   * another.
   */
  const handleStartOllama = useCallback(async () => {
    if (!hasSetupApi) return;
    setStarting(true);
    setError(null);
    try {
      const { ready } = await window.rigrun!.setup.startOllama();
      setOllamaRunning(ready);
      if (!ready) setError(t('engine.startFailed'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('engine.startFailed'));
    } finally {
      setStarting(false);
    }
  }, [hasSetupApi, t]);

  /**
   * P0-301. The button now opens the confirmation and asks what it costs; it
   * does NOT start anything. `setup:install-plan` is a read — a HEAD against
   * the installer URL, gated by the same egress policy as the download — so
   * the dialog can name the size before consent rather than after.
   */
  const handleAskToInstall = useCallback(async () => {
    if (!hasSetupApi) return;
    setError(null);
    setPendingInstall({ plan: null });
    try {
      const plan = await window.rigrun!.setup.installPlan();
      setPendingInstall({ plan });
    } catch {
      // A failed probe is not permission to skip the confirmation. The dialog
      // stays up saying the size is unknown, which is what is true.
      setPendingInstall({
        plan: { source: 'download', sizeBytes: null, host: null, freeBytes: null },
      });
    }
  }, [hasSetupApi]);

  const handleCancelInstall = useCallback(async () => {
    if (!hasSetupApi) return;
    cancelledInstall.current = true;
    try {
      await window.rigrun!.setup.cancelInstall();
    } catch {
      // The handler already aborted or there was nothing in flight. Either way
      // the pending `installOllama()` promise settles below.
    }
  }, [hasSetupApi]);

  const handleInstallOllama = useCallback(async () => {
    if (!hasSetupApi) return;
    setPendingInstall(null);
    setInstalling(true);
    setError(null);
    setInstallBytes(null);
    cancelledInstall.current = false;

    const cleanup = window.rigrun!.setup.onInstallStatus((data) => {
      setInstallStatus(data.status === 'downloading' ? t('engine.downloading') : t('engine.installing'));
      if (data.status === 'downloading' && typeof data.received === 'number') {
        setInstallBytes({
          received: data.received,
          total: typeof data.total === 'number' ? data.total : null,
        });
      }
      if (data.status !== 'downloading') setInstallBytes(null);
    });

    try {
      const { success, error: installError, cancelled } =
        await window.rigrun!.setup.installOllama();
      if (success) {
        setOllamaInstalled(true);
        // Start Ollama after install
        const { ready } = await window.rigrun!.setup.startOllama();
        setOllamaRunning(ready);
      } else if (cancelled || cancelledInstall.current) {
        // Stopped on purpose. Not an error, and nothing was left on disk --
        // the main process deletes the partial before it returns.
        setError(null);
      } else {
        setError(installError || t('engine.installFailed'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('engine.installFailed'));
    } finally {
      cleanup();
      setInstalling(false);
      setInstallStatus('');
      setInstallBytes(null);
    }
  }, [hasSetupApi, t]);

  if (!hasSetupApi) {
    // Browser mode.
    //
    // P3-43: this said "Ollama management requires the desktop app.
    // Skipping..." above a button the user then had to press. Nothing was
    // skipping; the ellipsis promised an action in progress that did not
    // exist, and a person who waited for it waited forever. It states what is
    // true instead -- the step does not apply here -- and the button is the
    // only thing that moves.
    return (
      <div className="flex flex-col items-center text-center">
        <h1 className="mb-1 text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>{t('engine.title')}</h1>
        <p className="mb-6 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          {t('engine.browserBody')}
        </p>
        <button type="button" onClick={onSkip} className="rounded-lg px-6 py-3 text-sm font-semibold" style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}>
          {t('engine.browserContinue')}
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <h1 className="mb-1 text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>{t('engine.title')}</h1>
      {/* P3-40: this used to end "No data leaves your machine." -- an absolute
          claim the routing default two screens back could already have made
          false, and one of the same class 35H is stripping from the published
          claims. What Ollama does is true and sufficient. */}
      <p className="mb-6 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
        {t('engine.subtitle')}
      </p>

      <div
        className="mb-6 rounded-lg p-5"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        {checking ? (
          <div className="flex items-center gap-3">
            <div className="h-3 w-3 animate-pulse rounded-full" style={{ backgroundColor: 'var(--c-accent)' }} />
            {/* P0-1649. The elapsed seconds, because this wait is 40-60 s on
                a machine whose engine is dead and the dot alone cannot say
                whether anything is still happening. Same affordance the app's
                own startup screen already has. */}
            <span
              className="text-sm"
              style={{ color: 'var(--c-text-primary)', fontVariantNumeric: 'tabular-nums' }}
              data-testid="engine-checking"
            >
              {t('engine.checkingElapsed', { seconds: checkSeconds })}
            </span>
          </div>
        ) : engine && !engine.onThisMachine ? (
          /* P0-213. The engine is on another machine and the user is told
             which one. Not a variant of the local sentences with a hostname
             appended: "Ollama is running" next to a Start button, about a
             process on a box across a tailnet that this app cannot touch, is
             the same defect in a friendlier voice. */
          <div data-testid="engine-remote">
            <div className="flex items-center gap-3 mb-3">
              <div
                className="h-3 w-3 rounded-full"
                /* P3-1846. Was `color-mix(in srgb, var(--c-accent) 60%, #EAB308)`
                   -- 60% of the SUCCESS colour, which resolves in the shipped
                   dark theme to rgb(140,175,109), a yellow-green. Beside a
                   success dot of #4DACB0 it reads as another go state, on a
                   line whose text says the engine is not answering.
                   `--c-warning` is the token this design system already has
                   for exactly this (#E0A84D dark, #7F5614 light), and it is
                   the colour the rest of the app warns in. */
                style={{
                  backgroundColor: engine.running
                    ? 'var(--c-accent)'
                    : 'var(--c-warning)',
                }}
              />
              <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
                {engine.running
                  ? t('engine.remoteRunning', { host: engine.host })
                  : t('engine.remoteNotAnswering', { host: engine.host })}
              </span>
            </div>
            <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {engine.running
                ? t('engine.remoteHint', { host: engine.host })
                : t('engine.remoteNotAnsweringHint', { host: engine.host })}
            </p>
          </div>
        ) : ollamaInstalled ? (
          <div>
            <div className="flex items-center gap-3 mb-3">
              {/* P3-1846, the local half. "Ollama installed but not running"
                  is as blocking as "Ollama not found" -- which gets
                  `hsl(var(--destructive))` -- and it was drawn 60% in the
                  success colour. See the remote branch above. */}
              <div className="h-3 w-3 rounded-full" style={{ backgroundColor: ollamaRunning ? 'var(--c-accent)' : 'var(--c-warning)' }} />
              <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
                {ollamaRunning ? t('engine.running') : t('engine.installedNotRunning')}
              </span>
            </div>
            <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
              {ollamaRunning ? t('engine.readyHint') : t('engine.notRunningHint')}
            </p>
            {/*
              FINISH.md P0-1649. THE FAILURE BRANCH HAD NO BUTTON AND THE
              BRANCH BELOW IT DID.

              On a machine with Ollama on PATH and the engine endpoint dead,
              this step spent 40-60 seconds on a pulsing dot and then ended
              here with "You can continue - it may start on the next attempt"
              and two buttons: Back, and Choose model. Neither starts anything.
              Fifteen lines below, the `!ollamaInstalled` branch offers Install
              Ollama — so the product offered a control when the engine was
              ABSENT and none when it was present and merely not running, which
              is the one case a retry can actually fix.

              `setup:start-ollama` exists and the effect above already called
              it once. A first failure is not a permanent one — a slow disk, a
              port still closing, a service that lost a race with this check —
              and "it may start on the next attempt" was a hope offered in
              place of the attempt.
            */}
            {!ollamaRunning && hasSetupApi && (
              <button
                type="button"
                onClick={handleStartOllama}
                disabled={starting}
                data-testid="engine-start-ollama"
                className="onboard-btn mt-4 w-full rounded-lg px-4 py-2.5 text-sm font-semibold disabled:opacity-60"
                style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
              >
                {starting ? t('engine.starting') : t('engine.startNow')}
              </button>
            )}
          </div>
        ) : (
          <div>
            <div className="flex items-center gap-3 mb-3">
              <div className="h-3 w-3 rounded-full" style={{ backgroundColor: 'hsl(var(--destructive))' }} />
              <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
                {t('engine.notFound')}
              </span>
            </div>
            <p className="text-xs mb-4" style={{ color: 'var(--c-text-secondary)' }}>
              {t('engine.notFoundHint')}
            </p>
            {installing ? (
              /* P0-301. What this replaced: a pulsing dot and the word
                 "Downloading Ollama..." for 1.57 GB — 37 s of silence on a
                 fast line, ~21 minutes on 10 Mbit — with no bytes, no bar and
                 no way out. */
              <div data-testid="engine-install-progress">
                <div className="flex items-center gap-3">
                  <div className="h-3 w-3 animate-pulse rounded-full" style={{ backgroundColor: 'var(--c-accent)' }} />
                  <span className="text-sm" style={{ color: 'var(--c-text-primary)' }}>
                    {installStatus || t('engine.installing')}
                  </span>
                </div>

                {installBytes && (
                  <div className="mt-2">
                    {/* The BAR only exists when a denominator was sent. There is
                        no half-filled bar standing in for "unknown" — see the
                        note on `installBytes`. */}
                    {installBytes.total !== null && (
                      <div
                        className="h-1.5 w-full overflow-hidden rounded-full"
                        style={{ backgroundColor: 'var(--c-bg-primary)' }}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.min(
                          100,
                          Math.floor((installBytes.received / installBytes.total) * 100),
                        )}
                      >
                        <div
                          className="h-full rounded-full transition-all"
                          style={{
                            width: `${Math.min(100, (installBytes.received / installBytes.total) * 100)}%`,
                            backgroundColor: 'var(--c-accent)',
                          }}
                        />
                      </div>
                    )}
                    <div
                      className="mt-1 text-xs"
                      style={{ color: 'var(--c-text-secondary)', fontVariantNumeric: 'tabular-nums' }}
                      data-testid="engine-install-bytes"
                    >
                      {installBytes.total !== null
                        ? t('engine.downloadedOf', {
                            done: formatDownloadSize(installBytes.received),
                            total: formatDownloadSize(installBytes.total),
                            percent: Math.min(
                              100,
                              Math.floor((installBytes.received / installBytes.total) * 100),
                            ),
                          })
                        : t('engine.downloadedNoTotal', {
                            done: formatDownloadSize(installBytes.received),
                          })}
                    </div>
                  </div>
                )}

                {/* The part most likely to be skipped, and the one that matters
                    most: twenty-one minutes on somebody's metered connection
                    with no way out was the worst thing on this screen. */}
                <button
                  type="button"
                  onClick={handleCancelInstall}
                  data-testid="engine-install-cancel"
                  className="onboard-btn mt-3 w-full rounded-lg px-4 py-2 text-sm font-medium"
                  style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-primary)' }}
                >
                  {t('engine.cancelInstall')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleAskToInstall}
                className="onboard-btn w-full rounded-lg px-4 py-2.5 text-sm font-semibold"
                style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
              >
                {t('engine.install')}
              </button>
            )}
          </div>
        )}

        {error && (
          <div
            className="mt-3 rounded-md px-3 py-2 text-sm"
            style={{
              border: '1px solid color-mix(in srgb, var(--c-danger) 30%, transparent)',
              backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
              color: 'var(--c-danger)',
            }}
          >
            {error}
          </div>
        )}
      </div>

      <div className="flex gap-3">
        <button
          type="button"
          onClick={onBack}
          className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium"
          style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-primary)' }}
        >
          {t('configure.back')}
        </button>
        {/*
          P3-1856. This branched on `ollamaInstalled || ollamaRunning`, so
          "Ollama installed but not running" -- as blocking as "not found" --
          got the full-accent primary while "not found" got the outlined skip.
          The state that can be recovered from was styled as success and the
          one needing an install was styled as retreat.

          It also made this a TWO-primary card: P0-1649's "Start now" above is
          the thing to press in exactly this state, and the button that walks
          past it was drawn identically. Continue is still offered -- the
          objection is the weight, not the affordance.
        */}
        {ollamaInstalled || ollamaRunning ? (
          <button
            type="button"
            onClick={onNext}
            className={
              ollamaRunning
                ? 'onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold'
                : 'onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium'
            }
            style={
              ollamaRunning
                ? { backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }
                : { border: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }
            }
          >
            {t('engine.chooseModel')}
          </button>
        ) : (
          <button
            type="button"
            onClick={onSkip}
            className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }}
          >
            {t('engine.skip')}
          </button>
        )}
      </div>

      {/*
        P0-301. Rendered OVER the Engine step, not instead of it, for the same
        reason P0-188's dialog is: dismissing the confirmation must leave this
        screen exactly as it was. The positioned ancestor is the wizard card,
        which is the same one `DownloadConfirm` resolves against.
      */}
      {pendingInstall && (
        <EngineInstallConfirm
          plan={pendingInstall.plan}
          onConfirm={handleInstallOllama}
          onCancel={() => setPendingInstall(null)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 4 -- Model Selection
// ---------------------------------------------------------------------------

function ModelSelectStep({
  onNext,
  onBack,
  onSkip,
  backendMode,
}: {
  /**
   * P0-188: the second argument is the installed-model list this step already
   * fetched. The confirmation has to name only what will ACTUALLY be pulled,
   * and the alternative -- a second `listModels()` call from the dialog -- is a
   * second answer that can disagree with the badges on the screen behind it.
   */
  onNext: (models: string[], installed: string[]) => void;
  onBack: () => void;
  onSkip: () => void;
  /**
   * FINISH.md P0-811 -- the deployment answer, because it is what decides
   * whether this click downloads anything.
   *
   * The primary button used to read `isModelInstalled(MODEL_OPTIONS[selected])`
   * while the parent's `onNext` decided the same question over
   * `plannedModels(models, backendMode)` -- selection PLUS the embedding model
   * local mode appends on the user's behalf. Two readers, one question, and on
   * the 2026-09-15 packaged build they disagreed: with the installed Gemma 4
   * E4B chosen the button correctly said "Continue" and then opened a modal
   * titled "Confirm this download", for a 0.3 GB model no step had ever named.
   *
   * The step cannot answer that from its own props without this, and asking it
   * to re-derive the mode would be a THIRD reader. Same value, same two
   * functions, one answer.
   */
  backendMode: string;
}) {
  const { t } = useTranslation('onboarding');
  const [selected, setSelected] = useState(0);
  const [installedModels, setInstalledModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  /**
   * Hardware facts, from the backend's single detector (P0-134).
   *
   * `null` means "not asked yet". A populated value with `vramKnown: false`
   * means "asked, and the answer is that nobody knows" — a different state,
   * rendered differently, and never collapsed into a number.
   */
  const [gpuInfo, setGpuInfo] = useState<GpuFacts | null>(null);
  /** Latest hardware answer, readable from effects that must not depend on it. */
  const gpuRef = useRef<GpuFacts | null>(null);
  /*
   * `recommendedIdx` used to be STATE, set from inside `applyGpuFacts`. P0-275
   * made it DERIVED -- see below, after `availableVramGB` -- because a
   * footprint can arrive from the backend after the hardware answer has already
   * been applied, and a stale piece of state is how the badge and the CTA would
   * have come to disagree about which row is recommended. There is nothing to
   * keep in step if there is nothing to keep.
   */
  /**
   * P0-163: re-asking is the fix, not a longer timeout.
   *
   * Backend GPU detection runs at startup, against three or four cold process
   * spawns, on a machine that is simultaneously loading a multi-gigabyte model.
   * It loses that race, and the answer it produced is what this screen renders.
   * Asking again once the machine is quiet gets the right answer — the backend
   * caches an unknown result for seconds rather than minutes precisely so that
   * this button is a real probe and not a re-read of the same failure.
   *
   * 'idle' | 'checking' | 'still-unknown'. The third state exists because a
   * button that silently does nothing is indistinguishable from a broken one.
   */
  const [recheck, setRecheck] = useState<'idle' | 'checking' | 'still-unknown'>('idle');

  const hasSetupApi = isElectronAvailable() && 'setup' in (window.rigrun ?? {});

  /**
   * Footprints THIS machine measured -- FINISH.md P0-275.
   *
   * A ref AND a state, deliberately, and they are not redundant. `applyGpuFacts`
   * is a `useCallback` the mount effect and the re-probe timer both depend on;
   * if the map were only state, the callback identity would change every time a
   * footprint arrived, the effect would re-run, and it would fetch the map
   * again -- a render loop. The ref is what the callback reads; the state is
   * what the rows render from.
   */
  const footprintsRef = useRef<FootprintMap>(NO_FOOTPRINTS);
  const [footprints, setFootprints] = useState<FootprintMap>(NO_FOOTPRINTS);

  /*
    P0-1044. Same ref-and-state pair, for the same reason as the footprints
    above: `applyGpuFacts` is a useCallback with no deps, so it cannot read
    `installedModels` state, and the list arrives in the same tick that calls
    it. The ref is what the callback reads; the state is what the rows render
    from. Neither is the definition of the other.
  */
  const installedRef = useRef<string[]>([]);

  /** Applies a fresh hardware answer to every piece of state derived from it. */
  const applyGpuFacts = useCallback((gpu: GpuFacts | null) => {
    if (gpu) { setGpuInfo(gpu); gpuRef.current = gpu; }
    const vram = knownVramGB(gpu);

    /*
      P0-1044 -- what is on disk outranks what is most capable.

      The badge below still names the most capable model that fits, and the
      "Download recommended" CTA still offers it, because both of those are
      claims about the HARDWARE and they are true. This is a claim about the
      DEFAULT, which is a claim about what this user should do next -- and for
      someone who already has a model that runs, the answer is "nothing".
      Deliberately ahead of the `vram === null` bail: a machine nobody could
      measure is exactly the machine that should not be sold a download.
    */
    const installedIdx = bestInstalledIndex(vram, footprintsRef.current, installedRef.current);
    if (installedIdx !== null) {
      setSelected(installedIdx);
      // The RETURN VALUE is about the hardware probe, not about the selection:
      // `recheckHardware` renders 'still-unknown' from it, and an installed
      // default does not make an unreadable GPU readable.
      return vram !== null;
    }

    if (vram === null) return false;
    // Largest model that fits, in capability order. P0-274 moved the loop into
    // `bestFitIndex` so that the badge, the default selection and the
    // recommended download are one expression rather than three.
    const bestIdx = bestFitIndex(vram, footprintsRef.current);
    // Only the SELECTION is set here. The badge is derived from the same
    // expression below, so this moves the radio button to the recommendation
    // without being the definition of it.
    if (bestIdx !== null) setSelected(bestIdx);
    return true;
  }, []);

  const recheckHardware = useCallback(async () => {
    if (!hasSetupApi || typeof window.rigrun?.setup.gpuInfo !== 'function') return;
    setRecheck('checking');
    try {
      const gpu = await window.rigrun.setup.gpuInfo();
      setRecheck(applyGpuFacts(gpu) ? 'idle' : 'still-unknown');
    } catch {
      setRecheck('still-unknown');
    }
  }, [hasSetupApi, applyGpuFacts]);

  useEffect(() => {
    async function loadModels() {
      if (!hasSetupApi) {
        setLoading(false);
        return;
      }
      try {
        // Load installed models and GPU info in parallel
        const [modelsResult, gpu] = await Promise.all([
          window.rigrun!.setup.listModels(),
          typeof window.rigrun!.setup.gpuInfo === 'function'
            ? window.rigrun!.setup.gpuInfo()
            : Promise.resolve(null),
        ]);
        const installedNames = modelsResult.models.map((m: { name: string }) => m.name);
        // P0-1044: the ref FIRST. `applyGpuFacts` three lines below reads it
        // synchronously, and `setInstalledModels` has not landed by then.
        installedRef.current = installedNames;
        setInstalledModels(installedNames);

        // Record the answer WHATEVER it is, including "unknown". The previous
        // code stored gpuInfo only when a number arrived, so a failed detection
        // was indistinguishable from a detection that had not run.
        applyGpuFacts(gpu);
      } catch {
        // Ignore — will show all models as available to download
      }
      setLoading(false);
    }
    loadModels();
  }, [hasSetupApi, applyGpuFacts]);

  /**
   * This machine's own footprint readings, asked for SEPARATELY -- P0-275.
   *
   * Not in the `Promise.all` above, and that is the second attempt: putting it
   * there made the whole model list wait on a backend round trip, so a step
   * that has everything it needs from Ollama sat on "Loading available
   * models..." for as long as the HTTP call took -- and on a machine with no
   * backend reachable, for the whole timeout. The footprints REFINE a screen
   * that is already correct without them, so they must never gate it.
   *
   * An empty result is not applied at all: there is nothing to refine, and
   * re-setting an empty map would re-render every row to say the same thing.
   */
  useEffect(() => {
    let live = true;
    loadMeasuredFootprints()
      .then((measured) => {
        if (!live || measured.size === 0) return;
        footprintsRef.current = measured;
        setFootprints(measured);
        // P0-1044: a footprint landing changes which installed models FIT, so
        // re-derive the default. Same argument P0-275 made for the badge.
        setSelected((current) => {
          const idx = bestInstalledIndex(knownVramGB(gpuRef.current), measured, installedRef.current);
          return idx === null ? current : idx;
        });
      })
      .catch(() => {
        // loadMeasuredFootprints already fails closed to an empty map; this is
        // here so a future edit that lets it reject cannot become an unhandled
        // rejection on the first-run screen.
      });
    return () => {
      live = false;
    };
  }, []);

  /**
   * The machine's VRAM budget, or null if nobody measured it.
   *
   * Computed ONCE and threaded through every fit decision on this screen. The
   * defect it replaces was three separate expressions — the banner's
   * `gpuInfo.vramGB`, the badge's `gpuInfo.vramGB`, and a
   * `gpuInfo?.detected ? gpuInfo.vramGB : 2` in the download block — which is
   * how the same screen managed to disagree with itself.
   */
  const availableVramGB = knownVramGB(gpuInfo);

  /**
   * The row this screen recommends: the most capable one that fits, or null
   * when nothing does or nothing measured the machine.
   *
   * DERIVED, not stored (P0-275). It is the same call the CTA makes through
   * `recommendedStack`, so the badge and the "download recommended" button
   * cannot name different models -- and when a footprint lands from the backend
   * a moment after the hardware answer, both move in the same render.
   */
  const recommendedIdx = bestFitIndex(availableVramGB, footprints);

  /**
   * RE-ASK ON OUR OWN WHILE THE ANSWER IS UNKNOWN. FINISH.md P3-280.
   *
   * The backend is right. One packaged run showed "No GPU detected on this
   * machine" on this step AFTER /health had already answered 200, and a click
   * on Check again fixed it; the next run showed the card correctly on first
   * paint. Same binary, same machine, different answer — so this was never a
   * detection defect. The renderer asked once, at mount, and whatever came
   * back became the screen for as long as the user stayed on it.
   *
   * P0-163 made the backend's unknown expire in 20 seconds rather than 5
   * minutes precisely so that asking again WORKS. It then left the asking to a
   * button. A fact that becomes available on its own, behind a control the
   * user has no reason to press, is not available.
   *
   * The schedule is the backend's, not a guess. The first retry is short
   * because the commonest cause is this screen beating the backend to the
   * question, where there is no cached answer to wait out. The rest are spaced
   * past gpuUnknownCacheDuration (20s), so each one is a genuinely fresh probe
   * rather than a re-read of the same cached failure — re-asking inside that
   * window would look like retrying and measure nothing.
   *
   * Bounded, and it says so when the budget runs out: `still-unknown` was
   * previously reachable only by pressing the button, so a user who never
   * pressed it saw an unqualified "no GPU" forever. The button stays, because
   * a machine that is still busy after a minute may well answer on the next
   * ask.
   */
  const vramIsKnown = availableVramGB !== null;
  useEffect(() => {
    if (!hasSetupApi || loading || vramIsKnown) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const delays = [2_000, 21_000, 21_000, 21_000];
    let attempt = 0;

    const probe = async () => {
      if (cancelled) return;
      setRecheck('checking');
      let measured = false;
      try {
        const fn = window.rigrun?.setup?.gpuInfo;
        if (typeof fn === 'function') {
          const gpu = await fn();
          if (cancelled) return;
          measured = applyGpuFacts(gpu ?? null);
        }
      } catch {
        measured = false;
      }
      if (cancelled) return;
      if (measured) {
        setRecheck('idle');
        return;
      }
      attempt += 1;
      if (attempt >= delays.length) {
        setRecheck('still-unknown');
        return;
      }
      timer = setTimeout(probe, delays[attempt]);
    };

    timer = setTimeout(probe, delays[0]);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [hasSetupApi, loading, vramIsKnown, applyGpuFacts]);

  return (
    <div className="flex flex-col">
      <h1 className="mb-1 text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>{t('model.title')}</h1>
      <p className="mb-2 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
        {t('model.subtitle')}
      </p>
      {/*
        The hardware banner. Three states, never two.

        P0-134: the old banner rendered whenever `detected` was true and printed
        `vramGB` as a fact — so a hardcoded 8, produced because WMI's uint32 had
        saturated, arrived on screen as "Detected Virtual Display Driver with
        8 GB VRAM". A number that nobody measured now has nowhere to appear:
        `availableVramGB` is null in that case and the unknown banner says so,
        naming the machine when the machine is known.
      */}
      {gpuInfo && (
        <div
          className="mb-4 flex items-center gap-2 rounded-md px-3 py-2 text-xs"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--c-accent) 8%, transparent)',
            border: '1px solid color-mix(in srgb, var(--c-accent) 20%, transparent)',
            color: 'var(--c-accent)',
          }}
        >
          <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4 shrink-0">
            <path fillRule="evenodd" d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z" clipRule="evenodd" />
          </svg>
          <span>{describeGpu(t, gpuInfo)}</span>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-8">
          <div className="h-3 w-3 animate-pulse rounded-full" style={{ backgroundColor: 'var(--c-accent)' }} />
          <span className="ml-3 text-sm" style={{ color: 'var(--c-text-secondary)' }}>{t('model.loading')}</span>
        </div>
      ) : (
        // P3-1821 / P3-1005. "Pick one of eleven", implemented as eleven plain
        // `<button>`s: `querySelectorAll('input[type=radio]')` returned [],
        // there was no `role="radio"`, no `aria-checked` and no `aria-pressed`,
        // and the ONLY signal of which row is chosen was a `card-selected-glow`
        // class plus a border colour. A screen reader heard eleven unrelated
        // buttons and was never told which one it would be continuing with —
        // on the screen that spends the user's disk and their download budget.
        //
        // Two lanes found this independently, and step 2 of the SAME wizard
        // already uses real `<input type="radio">` for the same question. This
        // is the accessible half of that pair arriving at step 4; the markup
        // stays `<button>` because the rows carry badges and paragraphs that do
        // not belong inside a label, and `role="radio"` + `aria-checked` is the
        // exact ARIA mapping for a chosen-one-of-many that renders its own dot.
        //
        // `aria-checked` and NOT `aria-pressed`: pressed is a toggle that
        // stands alone, checked is a member of a group where exactly one holds.
        // The visual is already a radio dot, so checked is what it looks like
        // as well as what it is.
        //
        // WHAT THIS DOES NOT DO, said rather than left to be discovered: the
        // full ARIA radiogroup pattern also makes the group ONE tab stop and
        // moves the selection with the arrow keys. These rows keep their native
        // button focus behaviour, so there are still eleven tab stops -- which
        // is P3-1006's separate finding ("reaching Skip from the top of step 4
        // costs 15 tabs") and belongs to whoever takes that row, because roving
        // tabindex changes the count that finding is written against. Nothing
        // here got harder to operate; what changed is that the tree now states
        // which row holds.
        <>
          <div className="mb-2 space-y-2" role="radiogroup" aria-label={t('model.title')}>
            {MODEL_OPTIONS.map((model, i) => {
              const isInstalled = isModelInstalled(model.name, installedModels);
              const isSelected = selected === i;
              const fit = vramFit(model, availableVramGB, footprints);
              // P0-275. ONE call, so the tag beside the row and the number
              // beside it are the same computation: `requiredVram` returns the
              // bytes and the provenance together precisely so a screen cannot
              // show one branch's number under another branch's label.
              const footprint = requiredVram(model, footprints);
              return (
                <button
                  key={model.name}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  onClick={() => setSelected(i)}
                  className={`flex w-full items-start gap-3 rounded-lg p-4 text-left transition-all duration-200 ${isSelected ? 'card-selected-glow' : 'btn-lift'}`}
                  style={{
                    border: isSelected ? '1px solid var(--c-accent)' : '1px solid var(--c-border)',
                    backgroundColor: isSelected
                      ? 'color-mix(in srgb, var(--c-accent) 8%, var(--c-bg-surface))'
                      : 'var(--c-bg-surface)',
                  }}
                >
                  <div
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-all duration-200"
                    style={{
                      border: isSelected ? '2px solid var(--c-accent)' : '2px solid var(--c-border)',
                      backgroundColor: isSelected ? 'var(--c-accent)' : 'transparent',
                    }}
                  >
                    {isSelected && (
                      <div className="h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--c-bg-primary)' }} />
                    )}
                  </div>
                  <div className="flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
                        {model.displayName}
                      </span>
                      {/*
                        Both numbers, always. The download size was the only one
                        on screen, while the badge beside it compared a hidden
                        `minVram` — which is how "Gemma 4 12B — 7.6 GB — Exceeds
                        VRAM" appeared against a stated 8 GB budget and read as
                        broken arithmetic (P0-134).
                      */}
                      {/*
                        FINISH.md P3-1004 -- AN `Installed` PILL ON A LINE THAT
                        READS "9.6 GB download".

                        The number is right and the verb was not: these bytes are
                        already on disk, and telling somebody they are about to
                        download a model the same row has just badged as
                        installed is the P0-1044 defect at a smaller scale -- the
                        product knows, and the screen ignores what it knows.
                        `isInstalled` is the SAME value the pill 40 px to the
                        right is drawn from, so the two cannot disagree.
                      */}
                      <span className="text-xs font-mono" style={{ color: 'var(--c-text-secondary)' }}>
                        {isInstalled
                          ? t('model.onDiskAndVram', { size: formatDownloadSize(model.sizeBytes), required: Math.ceil(footprint.bytes / GIB) })
                          : t('model.sizeAndVram', { size: formatDownloadSize(model.sizeBytes), required: Math.ceil(footprint.bytes / GIB) })}
                      </span>
                      <span
                        className="rounded px-1.5 py-0.5 text-[11px]"
                        style={{
                          backgroundColor: 'color-mix(in srgb, var(--c-text-secondary) 10%, transparent)',
                          color: 'var(--c-text-secondary)',
                        }}
                        data-testid={`model-vram-provenance-${model.name}`}
                      >
                        {footprintTag(t, footprint.provenance)}
                      </span>
                      {i === recommendedIdx && (
                        <span
                          className="rounded-full px-2 py-0.5 text-xs font-semibold"
                          style={{
                            backgroundColor: 'color-mix(in srgb, var(--c-accent) 15%, transparent)',
                            color: 'var(--c-accent)',
                          }}
                        >
                          {t('model.recommended')}
                        </span>
                      )}
                      {/*
                        The fit badge. Three rules, each from the live run:

                        1. UNKNOWN VRAM RENDERS NO BADGE. Not "Exceeds" — we do
                           not know that. `fit === 'unknown'` falls through.
                        2. AN INSTALLED MODEL IS NEVER TOLD IT DOES NOT FIT. The
                           screenshot said `Gemma 4 E4B — Exceeds VRAM —
                           Installed` about a model already on disk. Installed and
                           oversized is a real and different state — the model
                           runs, partly in system RAM, slowly — so it gets its own
                           sentence rather than the download-blocking one.
                        3. THE BADGE NAMES BOTH SIDES of the comparison it lost.
                      */}
                      {fit === 'exceeds' && !isInstalled && (
                        <span
                          className="rounded-full px-2 py-0.5 text-xs font-semibold"
                          style={{
                            backgroundColor: 'color-mix(in srgb, hsl(var(--destructive)) 12%, transparent)',
                            color: 'hsl(var(--destructive))',
                          }}
                        >
                          {t('model.exceedsVram', { required: Math.ceil(footprint.bytes / GIB), available: availableVramGB })}
                        </span>
                      )}
                      {isInstalled && fit === 'exceeds' && (
                        <span
                          className="rounded-full px-2 py-0.5 text-xs font-semibold"
                          style={{
                            backgroundColor: 'color-mix(in srgb, var(--c-warning, #D97706) 15%, transparent)',
                            color: 'var(--c-warning, #D97706)',
                          }}
                        >
                          {t('model.installedOversized', { available: availableVramGB })}
                        </span>
                      )}
                      {isInstalled && fit !== 'exceeds' && (
                        <span
                          className="rounded-full px-2 py-0.5 text-xs font-semibold"
                          style={{
                            backgroundColor: 'color-mix(in srgb, var(--c-accent) 15%, #22C55E 5%)',
                            color: 'var(--c-accent)',
                          }}
                        >
                          {t('model.installed')}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                      {modelDescription(t, model.name)}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
          <p
            className="mb-6 text-xs"
            style={{ color: 'var(--c-text-secondary)', opacity: 0.75 }}
            data-testid="model-vram-footnote"
          >
            {footprintFootnote(t, gpuInfo?.name ?? null)}
          </p>
        </>
      )}

      {/* Download All Recommended stack — filtered by detected VRAM */}
      {!loading && (() => {
        /*
          P3-34, the whole bug in four lines:

              const vram = gpuInfo?.detected ? gpuInfo.vramGB : 2;
              fittingRecommended = stack.filter(m => m.minVram <= vram)  // []
              missingRecommended  = [].filter(...)                       // []
              missingRecommended.length > 0 ? <download/> : <ALL INSTALLED/>

          A detection failure defaulted to 2 GB. Nothing fits 2 GB, so nothing
          was missing, so a machine with ZERO models got a green tick reading
          "All recommended models installed".

          Two changes break it. There is no 2 GB default — unknown stays null
          and the stack is offered unfiltered, with the sub-line saying fit was
          not checked. And "nothing fits" now has its own branch instead of
          falling into the success one.

          P3-240 is the half that fix left behind. "Offered unfiltered, with the
          sub-line saying fit was not checked" put this on one screen:

              header: "No GPU detected on this machine - model fit is unknown"
              button: "Download recommended for your GPU (~31 GB)"
                      "3 recommended models - GPU memory unknown, so fit was
                       not checked"

          Both sentences are true. Together they invite a stranger on a metered
          connection to pull thirty-one gigabytes on the strength of a
          recommendation the same screen has just withdrawn — and "recommended
          FOR YOUR GPU" is a claim about a machine nobody measured.

          A recommendation whose input is unknown is not a weaker
          recommendation. It is not a recommendation. So when VRAM is unknown
          this block offers no download at all: it says why, offers to measure
          again (P0-163 — re-asking usually works, because the startup probe
          lost a race rather than hitting a machine it cannot read), and leaves
          the per-model list below, where every row states what it needs and the
          person chooses deliberately.
        */
        if (availableVramGB === null) {
          return (
            <div
              className="mb-4 rounded-md px-3 py-2.5 text-xs"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--c-text-secondary) 6%, transparent)',
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-secondary)',
              }}
              data-testid="model-no-recommendation"
            >
              <div className="font-semibold" style={{ color: 'var(--c-text-primary)' }}>
                {t('model.cannotRecommendTitle')}
              </div>
              <div className="mt-1">{t('model.cannotRecommendBody')}</div>
              {recheck === 'still-unknown' && (
                <div className="mt-1">{t('model.recheckStillUnknown')}</div>
              )}
              <button
                type="button"
                onClick={recheckHardware}
                disabled={recheck === 'checking'}
                className="onboard-btn mt-2 rounded-md px-3 py-1.5 text-xs font-semibold"
                style={{
                  border: '1px solid color-mix(in srgb, var(--c-accent) 40%, transparent)',
                  color: 'var(--c-accent)',
                }}
              >
                {recheck === 'checking' ? t('model.recheckRunning') : t('model.recheckHardware')}
              </button>
            </div>
          );
        }

        /*
          P0-274. This was a hand-typed three-tag list filtered by fit, and two
          of the three tags were models `selectModelForQuery` never selects at
          any card size -- so the "recommended" button pulled up to 18.6 GB of
          them. It is DERIVED now, from the same `bestFitIndex` that draws the
          "Recommended" badge two blocks up, which makes "the CTA offers a model
          the product would pick" a property of the expression rather than a
          claim about a constant. The long argument, the measured ladder, and
          what is given up are on `recommendedStack` above.
        */
        const fittingRecommended = recommendedStack(availableVramGB, footprints);
        const missingRecommended = fittingRecommended.filter(
          (name) => !isModelInstalled(name, installedModels)
        );
        // P0-136: the THIRD place that summed download sizes, and the third
        // that did it by running a regex over a display string. It goes through
        // `downloadSizeGB` like the confirmation does, so the CTA's number and
        // the number the confirmation then states come off the same bytes.
        const totalSize = fittingRecommended.reduce(
          (sum, name) => sum + (downloadSizeGB(name) ?? 0),
          0,
        );

        // Nothing on the recommended list fits a KNOWN, small budget. Say that
        // — it is a fact about the machine, not a success.
        if (fittingRecommended.length === 0) {
          return (
            <div
              className="mb-4 flex items-center gap-2 rounded-md px-3 py-2 text-xs"
              style={{
                backgroundColor: 'color-mix(in srgb, hsl(var(--destructive)) 8%, transparent)',
                border: '1px solid color-mix(in srgb, hsl(var(--destructive)) 20%, transparent)',
                color: 'hsl(var(--destructive))',
              }}
            >
              {t('model.noneFit', { vram: availableVramGB, required: localVramRangeGB().min })}
            </div>
          );
        }

        return missingRecommended.length > 0 ? (
          <button
            type="button"
            onClick={() => onNext(fittingRecommended, installedModels)}
            className="onboard-btn mb-4 w-full rounded-lg px-4 py-3 text-sm font-semibold transition-all duration-200"
            style={{
              border: '1px solid color-mix(in srgb, var(--c-accent) 40%, transparent)',
              backgroundColor: 'color-mix(in srgb, var(--c-accent) 8%, var(--c-bg-surface))',
              color: 'var(--c-accent)',
            }}
          >
            <div className="flex items-center justify-center gap-2">
              <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
                <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm.75-11.25a.75.75 0 00-1.5 0v2.5h-2.5a.75.75 0 000 1.5h2.5v2.5a.75.75 0 001.5 0v-2.5h2.5a.75.75 0 000-1.5h-2.5v-2.5z" clipRule="evenodd" />
              </svg>
              {t('model.downloadStack', { size: totalSize.toFixed(0) })}
            </div>
            {/*
              The sub-line said "N of the recommended models fit your 8 GB
              VRAM" against a number nobody measured.

              P3-240: the unknown arm is GONE, not reworded. It used to read
              "N recommended models - GPU memory unknown, so fit was not
              checked" and sat under a button offering a 31 GB download — an
              honest caption under a dishonest offer. This block is now only
              reached when availableVramGB is a measured number, so there is
              exactly one thing the sub-line can say and it is true.
            */}
            <div className="mt-1 text-xs font-normal opacity-70">
              {/*
                P0-274 changed what this sentence can honestly say. It read
                "{{count}} of the recommended models fit your {{vram}} GB VRAM"
                -- a count out of a hand-typed list, two of whose three entries
                the product never selects. The derived recommendation is the
                model Auto mode will actually run on this card, so the sentence
                names it and says so. `{{count}}` is gone rather than left at 1.
              */}
              {t('model.downloadStackSub', {
                name: modelInfo(fittingRecommended[0])?.displayName ?? fittingRecommended[0],
                vram: availableVramGB,
              })}
            </div>
          </button>
        ) : (
          <div
            className="mb-4 flex items-center gap-2 rounded-md px-3 py-2 text-xs"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--c-accent) 8%, transparent)',
              border: '1px solid color-mix(in srgb, var(--c-accent) 20%, transparent)',
              color: 'var(--c-accent)',
            }}
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4 shrink-0">
              <path fillRule="evenodd" d="M16.704 4.153a.75.75 0 01.143 1.052l-8 10.5a.75.75 0 01-1.127.075l-4.5-4.5a.75.75 0 011.06-1.06l3.894 3.893 7.48-9.817a.75.75 0 011.05-.143z" clipRule="evenodd" />
            </svg>
            {t('model.allInstalled')}
          </div>
        );
      })()}

      <div className="flex gap-3">
        <button
          type="button"
          onClick={onBack}
          className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium"
          style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-primary)' }}
        >
          {t('model.back')}
        </button>
        <button
          type="button"
          onClick={() => onNext([MODEL_OPTIONS[selected].name], installedModels)}
          className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold"
          style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
        >
          {/*
            FINISH.md P0-811 and P0-813, and they are one line because they are
            one defect seen from two sides.

            P0-811: the label asked whether THE SELECTED MODEL is installed.
            The click asks the parent, which asks whether anything in
            `plannedModels(selection, backendMode)` is missing -- a list that in
            local mode also carries `nomic-embed-text`. So "Continue" opened
            "Confirm this download". The label now runs the same two functions
            the click runs, in the same order, over the same inputs.

            P0-813: "the button that would start it names neither the model nor
            the size" -- measured with Llama 4 Scout (67.4 GB) selected. The
            size is now on the button, and it obeys `downloadSizeGB`'s null
            discipline rather than inventing a total: if ANY missing row is
            unpriced the plain label stands, because understating a download on
            the control that starts it is the P0-188 defect wearing a number.
          */}
          {(() => {
            const missingNow = plannedModels([MODEL_OPTIONS[selected].name], backendMode)
              .filter((name) => !isModelInstalled(name, installedModels));
            if (missingNow.length === 0) return t('model.continue');
            const sizes = missingNow.map(downloadSizeGB);
            if (sizes.some((gb) => gb === null)) return t('model.downloadContinue');
            const totalGB = sizes.reduce((sum: number, gb) => sum + (gb ?? 0), 0);
            return t('model.downloadContinueSized', { size: totalGB.toFixed(1) });
          })()}
        </button>
        {/*
          FINISH.md P3-1006 -- THE RIGHT CONTROL FOR THIS USER WAS THE
          FAINTEST THING ON THE SCREEN.

          Measured on the packaged build: 11 px, `rgb(164,177,173)`, no title,
          no aria-label -- the smallest text on a screen whose other two
          controls are a filled teal primary and a full-width teal banner. For
          the user of P0-800, the one with models already installed, skipping
          was the CORRECT action.

          WHAT THIS DELIBERATELY DOES NOT DO: it does not make Skip compete.
          Three equally loud controls is the same defect with the volume up,
          and P0-1044 has since removed the reason this user was being pushed
          towards a download at all -- an installed model is now pre-selected
          and the primary reads "Continue". What is left is legibility, so
          Skip takes the same type size as the two controls beside it and
          keeps the quietest treatment of the three. It also gains an
          accessible name that says what skipping costs, which is the part a
          screen reader had no way to know.
        */}
        <button
          type="button"
          onClick={onSkip}
          className="onboard-btn rounded-lg px-4 py-2.5 text-sm font-medium"
          style={{ color: 'var(--c-text-secondary)' }}
          title={t('model.skipHint')}
          aria-label={t('model.skipHint')}
        >
          {t('model.skip')}
        </button>
      </div>
    </div>
  );
}

/**
 * How long a download may deliver nothing before the screen says so — P0-302.
 *
 * Ten seconds. Long enough that it does not flash during a normal manifest
 * fetch, short enough that the 55-second full-disk stall 49A measured stops
 * reading as a dead application at the 10-second mark rather than the 55th.
 */
const STALL_NOTICE_SECONDS = 10;

/**
 * Turn a failed pull into a sentence — FINISH.md P0-194.
 *
 * The doctrine: if RigRun knows what needs to happen, RigRun does it, and where
 * it genuinely cannot, it says exactly what is wrong and what it will do next.
 * It never hands the user a command or sends them to a website.
 *
 * So this classifies Ollama's own error text rather than printing one sentence
 * for every cause. A full disk and a bad tag needed different answers and got
 * the same one: "Could not download X. You can retry with a different model."
 * — advice that is wrong for a full disk, where retrying a DIFFERENT model
 * fails identically.
 *
 * Every branch names an in-app next step. None of them is an errand.
 */
function describePullFailure(
  t: (key: string, opts?: Record<string, unknown>) => string,
  name: string,
  reason: string | undefined,
): string {
  /*
    FINISH.md P0-302 — THE RESUME PROMISE THAT WAS NOT KEPT.
    -------------------------------------------------------
    Every other branch here ends "RigRun kept what it had already downloaded —
    Retry picks up from there", and for a dropped connection or a full disk
    that is TRUE. For a checksum failure it is false, and it is false about
    roughly an hour of somebody's time on a 3.3 GB model.

    VERIFIED IN OLLAMA'S OWN SOURCE, v0.34.0 — the version installed on this
    machine (`ollama --version` -> 0.34.0) — rather than assumed:

      server/download.go:325   os.Rename(file.Name(), b.Name)
          the `-partial` file becomes the FINAL blob before anything hashes it,
          so by the time verification runs there is no partial left to resume.

      server/images.go:1485    errDigestMismatch =
                                 "digest mismatch, file must be downloaded again"
      server/images.go:1116-26 if errors.Is(err, errDigestMismatch) {
                                 os.Remove(fp)   // the whole completed blob
                               }

    So the failing layer is DELETED IN FULL and Retry re-fetches it from zero.
    Ollama's own words are "file must be downloaded again"; RigRun was saying
    the opposite over the top of them.

    Layers that already passed their own check are NOT removed — the loop
    removes only the blob that mismatched — which is why the sentence says
    parts, not "everything".

    The match is on Ollama's error text, which is a cross-module text
    assumption (P3-361). `__tests__/p0-302-resume-promise.test.tsx` pins the
    verbatim wire string this was read from, so the day Ollama rewords it the
    assertion fails rather than the user silently getting the old lie back.
  */
  if (reason && /digest mismatch/i.test(reason)) {
    return t('download.failedDigest', { name });
  }
  // Ollama surfaces the OS message verbatim: "no space left on device" on
  // Unix, "There is not enough space on the disk" on Windows.
  //
  // The resume promise on THIS branch is true and was checked the same way:
  // server/download.go:291-293 returns immediately on syscall.ENOSPC without
  // renaming or removing anything, so the `-partial` file and its part records
  // survive and the next pull resumes from them.
  if (reason && /no space|not enough space|disk full|ENOSPC/i.test(reason)) {
    return t('download.failedDisk', { name });
  }
  if (reason && reason.trim()) {
    return t('download.failedReason', { name, reason: reason.trim() });
  }
  // Nothing came back to quote. Still RigRun's statement, not the user's
  // problem to go and diagnose.
  return t('download.failed', { name });
}

// ---------------------------------------------------------------------------
// The confirmation that stands between a click and a multi-gigabyte transfer
// ---------------------------------------------------------------------------

/**
 * FINISH.md P0-188.
 *
 * WHAT WAS WRONG
 * --------------
 * "Download & continue" and "Download recommended for your GPU (~31 GB)" both
 * called `onNext`, `onNext` set the step, and `ModelDownloadStep`'s `useEffect`
 * called `pullModel` on mount. One click, no prompt, and bytes on the wire. An
 * agent working on this repository triggered a real 3.3 GB pull into the
 * owner's `~/.ollama` by clicking that control once; the recommended stack is
 * ~31 GB. A stranger on a hotspot or a capped plan got the same treatment with
 * no statement of size, no destination, and -- because the Back button was
 * rendered only when `!downloading` -- no way out short of quitting the app.
 *
 * P3-240 made the RECOMMENDATION honest (no stack is offered when VRAM was
 * never measured). Honest labelling on the button does not make an unconfirmed
 * transfer safe; those are different defects and this is the second one.
 *
 * WHAT THIS STATES, AND WHY EACH LINE IS THERE
 * --------------------------------------------
 *   - WHAT. Every tag that will be fetched, one row each, INCLUDING
 *     `nomic-embed-text`, which local mode appends on the user's behalf and
 *     which no previous screen mentioned. Tags already on disk are listed
 *     separately as skipped, so the total cannot be inflated either.
 *   - HOW LARGE. The sum of the rows. A `null` size is not counted as zero --
 *     an unpriced row says so and the total is marked as at-least.
 *   - WHERE. From the main process, because the renderer cannot know it. Two
 *     sentences, because `confirmed: false` means the directory was not found
 *     and the path is then the NORMAL location rather than a measured fact
 *     about this machine.
 *   - ROOM. Free space on that volume when it can be read, and a warning when
 *     it is short. Nothing in the pull path checked this before; the disk-full
 *     behaviour mid-transfer is still Ollama's and still unmeasured.
 *
 * It is a dialog rendered OVER the Model step rather than a step of its own:
 * dismissing it must put the user back exactly where they were, with their
 * selection intact, and a wizard step cannot promise that.
 */

/**
 * The ONE way this product asks permission to download something — P0-301.
 *
 * Extracted from `DownloadConfirm` rather than copied out of it. P0-301 is
 * P0-188's defect one screen earlier: the Engine step pulled 1.57 GB off a
 * primary button with no size, no destination, no metered warning and no way
 * out, while the Model step one screen later had all four. Giving the engine
 * its own second dialog would have made two screens that disagree about what
 * consent to a large transfer looks like, which is a defect of its own — so
 * both callers render through this frame and inherit its shape, its roles and
 * its test ids (`<testId>-cancel`, `<testId>-start`).
 *
 * Presentational only. It holds no state and knows nothing about models,
 * installers or bytes; the two callers supply their own rows.
 */
function ConfirmDialogShell({
  testId,
  title,
  subtitle,
  children,
  cancelLabel,
  confirmLabel,
  confirmDisabled = false,
  onCancel,
  onConfirm,
}: {
  testId: string;
  title: string;
  subtitle: string;
  children: React.ReactNode;
  cancelLabel: string;
  confirmLabel: string;
  /** True while the cost is still being read. Start must not be clickable then. */
  confirmDisabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = `${testId}-title`;
  const dialogRef = useRef<HTMLDivElement>(null);

  // Guard the portal against the render where document.body is not there yet
  // (SSR / static export). Same guard create-project-dialog.tsx uses.
  const [mounted, setMounted] = useState(false);
  // DELIBERATE, and the setState is load-bearing rather than incidental.
  //
  // This repository normally RESTRUCTURES away from this rule rather than
  // silencing it -- conversation-context-menu.tsx, use-discovery.ts,
  // authenticated-image.tsx and preview-blocked-resources.ts each carry a note
  // explaining how they avoided it. The obvious restructure here is to render
  // on `typeof document !== "undefined"` with no state and no effect.
  //
  // That restructure REINTRODUCES a defect this dialog was just fixed for.
  // useFocusTrap depends on [isActive, containerRef]; on the first render this
  // component returns null and dialogRef.current is null, so the trap attaches
  // to nothing and silently no-ops -- focus stays on the page behind a modal
  // the user cannot read past. The state flip is what forces a SECOND render
  // after the ref has attached, which is the render the trap needs.
  //
  // Measured in a packaged build, not reasoned about: with this, Tab cycles
  // inside the dialog and Escape cancels; without it, neither does.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- see above
  useEffect(() => { setMounted(true); }, []);

  /*
    `mounted`, NOT a hardcoded `true` -- and the difference was measured, not
    reasoned about.

    useFocusTrap's effect depends on [isActive, containerRef]. On the first
    render `mounted` is false, this component returns null, and `dialogRef`
    is therefore still null when the effect runs; the hook does
    `if (!container) return` and, with `isActive` pinned to a constant, never
    runs again. The trap silently no-ops. Driven in the packaged build, the
    dialog came up correctly centred and correctly sized with
    `document.activeElement` STILL on `BUTTON:Continue` -- the page's own
    button behind the overlay, exactly the state P0-801 reported.

    Passing `mounted` makes isActive flip false -> true on the render where
    the ref is attached, which is the render the effect needs.

    Every gate we own called the broken version green: role="dialog",
    aria-modal="true", aria-labelledby resolving, both buttons clickable.
  */
  useFocusTrap(dialogRef, mounted);

  // Escape cancels. A modal a keyboard user cannot dismiss is the same defect
  // as one they cannot read.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);

  if (!mounted) return null;

  /*
    P0-1043 -- why this is a portal, fixed, and capped.

    It was `absolute inset-0` inside the onboarding card. That card is the
    SCROLLING page, ~1,416 px tall on step 4; `inset-0` therefore stretched the
    overlay over the whole DOCUMENT, and `items-center` centred the dialog in
    1,416 px rather than in the 735 px window. With the page scrolled to the
    bottom when the dialog opened, the measured `getBoundingClientRect().top`
    was -714: the heading "Confirm this download", the total size, the itemised
    list and the "already on disk - not downloaded again" line were all above
    the top of the window, and scrolling to the top put the buttons 800 px
    below the fold. There was NO scroll position at which the question and the
    answer were both visible, and the consent dialog passed every gate we own:
    correct role, correct aria-labelledby, both buttons clickable.

    Nothing here is new machinery. `createPortal` to document.body, `fixed
    inset-0 z-[9999]`, `max-h-[85vh]` with the body as the only scroller, and
    useFocusTrap are exactly what create-project-dialog.tsx, bulk-export-
    dialog.tsx, export-dialog.tsx and command-palette.tsx already do. This
    removes an idiom rather than adding one.
  */
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid={testId}
      className="fixed inset-0 z-[9999] flex items-center justify-center p-4"
      style={{ backgroundColor: 'color-mix(in srgb, var(--c-bg-primary) 88%, transparent)' }}
    >
      <div
        ref={dialogRef}
        className="flex w-full max-w-md max-h-[85vh] flex-col overflow-hidden rounded-lg"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <div className="shrink-0 px-5 pt-5">
          <h2 id={titleId} className="mb-1 text-base font-bold" style={{ color: 'var(--c-text-primary)' }}>
            {title}
          </h2>
          <p className="mb-3 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {subtitle}
          </p>
        </div>

        {/* The only scroller. The buttons below it never move off screen. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5">
          {children}
        </div>

        <div className="flex shrink-0 gap-3 px-5 pb-5 pt-3">
          <button
            type="button"
            onClick={onCancel}
            data-testid={`${testId}-cancel`}
            className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-primary)' }}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={confirmDisabled}
            data-testid={`${testId}-start`}
            className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold"
            style={{
              backgroundColor: confirmDisabled ? 'var(--c-bg-surface)' : 'var(--c-accent)',
              color: confirmDisabled ? 'var(--c-text-secondary)' : 'var(--c-bg-primary)',
              border: confirmDisabled ? '1px solid var(--c-border)' : undefined,
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function DownloadConfirm({
  planned,
  missing,
  onConfirm,
  onCancel,
}: {
  /** Every tag the confirmed download would cover, skipped ones included. */
  planned: string[];
  /** The subset not already on disk -- the only rows that cost bytes. */
  missing: string[];
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation('onboarding');
  const [store, setStore] = useState<ModelStoreFacts | null>(null);
  /*
    Derived at first render, not set from inside the effect.

    "There is no shell to ask" is knowable synchronously, and writing it with
    setState in an effect body means one render where the dialog says
    "Checking where these will be saved..." about a lookup that was never going
    to happen. It also trips react-hooks/set-state-in-effect, which is the lint
    rule for exactly this.
  */
  const [storeAsked, setStoreAsked] = useState(
    () => typeof (window.rigrun?.setup as { modelStore?: unknown } | undefined)?.modelStore !== 'function',
  );

  useEffect(() => {
    let live = true;
    const api = (window.rigrun ?? {}) as { setup?: { modelStore?: () => Promise<ModelStoreFacts> } };
    if (typeof api.setup?.modelStore !== 'function') return;
    api.setup
      .modelStore()
      .then((facts) => { if (live) { setStore(facts); setStoreAsked(true); } })
      .catch(() => { if (live) setStoreAsked(true); });
    return () => { live = false; };
  }, []);

  const skipped = planned.filter((name) => !missing.includes(name));
  const sizes = missing.map(downloadSizeGB);
  const unpriced = sizes.filter((v) => v === null).length;
  const totalGB = sizes.reduce((sum: number, v) => sum + (v ?? 0), 0);

  // Headroom, not a bare comparison: Ollama writes a partial blob and then a
  // final one, so a volume with exactly the download size free can still fill.
  const freeGB = store && store.freeBytes !== null ? store.freeBytes / 1e9 : null;
  const tight = freeGB !== null && freeGB < totalGB * 1.15;

  return (
    <ConfirmDialogShell
      testId="download-confirm"
      title={t('confirm.title')}
      subtitle={
        unpriced > 0
          /*
            `n`, not `count`. i18next treats `count` as the plural selector
            and looks for `confirm.subtitle_one` / `_other`; neither exists,
            so the lookup fell back to the base key with `{{n}}` still in it
            and the screen read "{{n}} model files will be downloaded". The
            size interpolated fine, which is exactly why it survived a test
            that only checked the number of gigabytes.

            FINISH.md P3-1039 — AND THAT LEFT "1 model files will be
            downloaded" ON THE CONFIRM DIALOG'S HEADLINE, which is what the
            2026-09-15 audit photographed. The note above is the reason: `n`
            was chosen over `count` precisely BECAUSE `count` is i18next's
            plural selector and the `_one`/`_other` variants did not exist,
            so dodging the broken lookup also dodged the pluralisation.

            The singular is a SEPARATE KEY rather than a plural suffix, and
            deliberately. Arabic — a shipped locale here — has six plural
            categories, so `count` would owe eight keys across two files for
            a dialog that can only ever say "one" or "several"; a translator
            writes each sentence whole instead, in whatever grammar their
            language needs, and the gate can see both keys as ordinary ones.

            AND THE KEY IS THE FIRST ARGUMENT OF ITS OWN `t(` CALL, FOUR
            TIMES, RATHER THAN A TERNARY INSIDE ONE CALL. That was written
            first and `i18n-gate` immediately reported FOUR unused keys in
            this namespace against a baseline of zero -- not the two that
            were new, but all four, because its extractor reads the literal
            that follows `t(` and a conditional expression there hides every
            branch. Two of those four had been referenced for months. The
            gate is right to read it that way: a key assembled at runtime is
            a key no static reader can prove is rendered.
          */
          ? missing.length === 1
            ? t('confirm.subtitleAtLeastOne', { size: totalGB.toFixed(1) })
            : t('confirm.subtitleAtLeast', { n: missing.length, size: totalGB.toFixed(1) })
          : missing.length === 1
            ? t('confirm.subtitleOne', { size: totalGB.toFixed(1) })
            : t('confirm.subtitle', { n: missing.length, size: totalGB.toFixed(1) })
      }
      cancelLabel={t('confirm.notNow')}
      confirmLabel={t('confirm.start')}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <>
        <div
          className="mb-3 rounded-md px-3 py-2"
          style={{ border: '1px solid var(--c-border)' }}
          data-testid="download-confirm-list"
        >
          {missing.map((name) => (
            <div key={name} className="py-0.5">
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span style={{ color: 'var(--c-text-primary)' }}>
                  {modelInfo(name)?.displayName ?? name}
                </span>
                <span
                  className="shrink-0 font-mono"
                  style={{ color: 'var(--c-text-secondary)', fontVariantNumeric: 'tabular-nums' }}
                >
                  {(() => {
                    const bytes = modelInfo(name)?.sizeBytes;
                    return typeof bytes === 'number' ? formatDownloadSize(bytes) : t('confirm.sizeUnknown');
                  })()}
                </span>
              </div>
              {/*
                WHERE THE FIT CLAIM BEHIND THIS ROW CAME FROM -- FINISH.md
                P0-275. This is the screen the row is about: the moment a
                stranger decides to spend forty minutes and forty gigabytes on
                the strength of a number, which is exactly when they are owed
                the number's provenance.

                NO MEASURED MAP IS THREADED IN HERE, AND THAT IS NOT AN
                OVERSIGHT. Every tag in `missing` is by definition NOT on disk,
                so this machine has never loaded it, so P0-237's store cannot
                hold a reading for it -- `measured-on-this-device` is
                unreachable in this list by construction, not by omission. The
                rows that ARE on disk are in `skipped` below, cost zero bytes,
                and carry no fit claim to justify.
              */}
              <div
                className="text-xs"
                style={{ color: 'var(--c-text-secondary)', opacity: 0.7 }}
                data-testid={`confirm-vram-provenance-${name}`}
              >
                {describeFootprint(
                  t,
                  modelInfo(name)
                    ? requiredVram(modelInfo(name)!).provenance
                    : 'unknown',
                )}
              </div>
            </div>
          ))}
          {/* Named, not silently dropped: a list that omits them looks like the
              wizard forgot a model the user chose. */}
          {skipped.map((name) => (
            <div key={name} className="flex items-baseline justify-between gap-3 py-0.5 text-xs opacity-60">
              <span style={{ color: 'var(--c-text-secondary)' }}>
                {modelInfo(name)?.displayName ?? name}
              </span>
              <span className="shrink-0" style={{ color: 'var(--c-text-secondary)' }}>
                {t('confirm.alreadyOnDisk')}
              </span>
            </div>
          ))}
        </div>

        <div className="mb-3 space-y-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          {/* WHERE. Three sentences for three different states of knowledge,
              and the third is not a path. */}
          <div data-testid="download-confirm-destination">
            {!storeAsked
              ? t('confirm.destinationChecking')
              : /* P0-213, and it is deliberately the FIRST branch. The three
                   below are all sentences about this computer's filesystem;
                   when the engine is elsewhere every one of them is false, and
                   the most confident of them -- a resolved `~/.ollama/models`
                   path stated as fact -- is the one that would have been
                   printed, because the old main-process code resolved it
                   unconditionally. */
                store && store.engineHost
                ? t('confirm.destinationRemote', { host: store.engineHost })
                : store && store.path
                  ? store.confirmed
                    ? t('confirm.destination', { path: store.path })
                    : t('confirm.destinationDefault', { path: store.path })
                  : t('confirm.destinationUnknown')}
          </div>
          {freeGB !== null && (
            <div data-testid="download-confirm-space" style={{ color: tight ? 'var(--c-danger)' : undefined }}>
              {tight
                ? t('confirm.spaceTight', { free: freeGB.toFixed(1), size: totalGB.toFixed(1) })
                : t('confirm.space', { free: freeGB.toFixed(1) })}
            </div>
          )}
          {storeAsked && freeGB === null && <div>{t('confirm.spaceUnknown')}</div>}
          <div>{t('confirm.metered')}</div>
        </div>
      </>
    </ConfirmDialogShell>
  );
}

/**
 * Consent to installing the ENGINE — FINISH.md P0-301.
 *
 * MEASURED, 2026-09-11: `setup:install-ollama` fired straight off the Engine
 * step's primary button and pulled 1,574,272,976 bytes with two status events
 * for the whole transfer — `downloading` at t=0 and `error` at t=37. Thirty-
 * seven seconds of silence on a fast line; roughly twenty-one minutes on
 * 10 Mbit, with no size on screen and no way to stop it.
 *
 * The size is read from the installer URL's own `Content-Length`, followed
 * through ollama.com's 307 to GitHub, so it is a measurement of the exact
 * response the download will read — not a constant typed into this file that
 * goes stale the next time Ollama ships a release. When the server will not
 * say, `sizeBytes` is null and this dialog names the download WITHOUT a size
 * rather than printing one nobody measured (P3-297).
 *
 * Three sources, three honest sentences:
 *   - `bundled`  — RigRun already has the installer; nothing is downloaded,
 *                  and warning about metered traffic there would be a lie.
 *   - `download` — the real case, with size, host, free space and the metered
 *                  warning, exactly as the model confirmation states them.
 *   - `blocked`  — egress policy refuses. The dialog says so and offers no
 *                  Start, because there is nothing to start.
 */
function EngineInstallConfirm({
  plan,
  onConfirm,
  onCancel,
}: {
  /** `null` while the cost is still being read. */
  plan: InstallPlan | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation('onboarding');

  const sizeText = plan && plan.sizeBytes !== null ? formatDownloadSize(plan.sizeBytes) : null;
  const freeGB = plan && plan.freeBytes !== null ? plan.freeBytes / 1e9 : null;
  const sizeGB = plan && plan.sizeBytes !== null ? plan.sizeBytes / 1e9 : null;
  // Headroom, not a bare comparison — the installer is written to disk and then
  // unpacked, so a volume with exactly the download size free can still fill.
  const tight = freeGB !== null && sizeGB !== null && freeGB < sizeGB * 1.15;

  const subtitle =
    plan === null
      ? t('engineConfirm.checking')
      : plan.source === 'bundled'
        ? t('engineConfirm.subtitleBundled')
        : plan.source === 'blocked'
          ? t('engineConfirm.subtitleBlocked')
          : plan.source === 'unreachable'
            ? t('engineConfirm.subtitleUnreachable')
            : sizeText
              ? t('engineConfirm.subtitle', { size: sizeText })
              : t('engineConfirm.subtitleSizeUnknown');

  return (
    <ConfirmDialogShell
      testId="engine-install-confirm"
      title={t('engineConfirm.title')}
      subtitle={subtitle}
      cancelLabel={t('confirm.notNow')}
      confirmLabel={t('engineConfirm.start')}
      confirmDisabled={
        plan === null ||
        plan.source === 'blocked' ||
        plan.source === 'unreachable' ||
        plan.source === 'unsupported'
      }
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <div className="mb-3 space-y-1 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        {plan === null && <div data-testid="engine-install-confirm-checking">{t('engineConfirm.checking')}</div>}

        {plan?.source === 'blocked' && (
          <div data-testid="engine-install-confirm-blocked" style={{ color: 'var(--c-danger)' }}>
            {plan.reason}
          </div>
        )}

        {plan?.source === 'bundled' && (
          <div data-testid="engine-install-confirm-bundled">{t('engineConfirm.bundled')}</div>
        )}

        {/* 51D. Nothing answered, so nothing here quotes a size, a host
            response or a destination — every one of those would be a claim
            about a transaction that did not take place. It names the host that
            was not reached and the one in-app place that changes the outcome,
            which is configuration rather than homework: Settings -> Backend
            points RigRun at a server the user already runs. */}
        {/* FINISH.md P3-2022. ONE SENTENCE NAMED THE WRONG PARTY.

            `engineConfirm.unreachable` told the user to check this
            computer's connection. Behind an administrator's proxy that is
            advice about a connection which is working: ollama.com answered
            nothing because nothing ASKED it, and the transport knew --
            `net::ERR_PROXY_CONNECTION_FAILED` -- while the probe discarded
            the string. `refusedBy` carries it now. */}
        {plan?.source === 'unreachable' && (
          <div data-testid="engine-install-confirm-unreachable" style={{ color: 'var(--c-danger)' }}>
            {plan.refusedBy === 'proxy'
              ? t('engineConfirm.unreachableProxy', { host: plan.host })
              : t('engineConfirm.unreachable', { host: plan.host })}
          </div>
        )}

        {plan?.source === 'download' && (
          <>
            <div data-testid="engine-install-confirm-size">
              {sizeText
                ? t('engineConfirm.size', { size: sizeText, host: plan.host })
                : t('engineConfirm.sizeUnknown', { host: plan.host })}
            </div>
            <div data-testid="engine-install-confirm-destination">
              {t('engineConfirm.destination')}
            </div>
            {freeGB !== null && (
              <div
                data-testid="engine-install-confirm-space"
                style={{ color: tight ? 'var(--c-danger)' : undefined }}
              >
                {tight && sizeGB !== null
                  ? t('confirm.spaceTight', { free: freeGB.toFixed(1), size: sizeGB.toFixed(1) })
                  : t('confirm.space', { free: freeGB.toFixed(1) })}
              </div>
            )}
            {freeGB === null && <div>{t('confirm.spaceUnknown')}</div>}
            <div>{t('confirm.metered')}</div>
            <div data-testid="engine-install-confirm-signature">{t('engineConfirm.signature')}</div>
          </>
        )}
      </div>
    </ConfirmDialogShell>
  );
}

// ---------------------------------------------------------------------------
// Step 5 -- Model Download
// ---------------------------------------------------------------------------

function ModelDownloadStep({
  modelNames,
  onComplete,
  onBack,
}: {
  modelNames: string[];
  onComplete: () => void;
  onBack: () => void;
}) {
  const { t } = useTranslation('onboarding');
  const [currentIdx, setCurrentIdx] = useState(0);
  const [status, setStatus] = useState(() => t('download.preparing'));
  /**
   * Percent of the CURRENT model, or `null` when its size is not known.
   *
   * `null` is a third state, not a zero: it means no percentage may be shown
   * at all. See the long note in the effect below — the denominator is the
   * catalogue's measured `sizeBytes`, and where that is absent this screen
   * reports bytes rather than inventing a fraction (P3-297).
   */
  const [progress, setProgress] = useState<number | null>(0);
  /** Bytes that have actually arrived for the current model, summed by layer. */
  const [bytesDone, setBytesDone] = useState(0);
  const [downloading, setDownloading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [completedModels, setCompletedModels] = useState<string[]>([]);
  /**
   * Bumped by Retry — P0-188. It is an effect dependency, and that is the
   * whole mechanism: the pull is already written as "what this effect does",
   * so re-running the effect is a retry. Ollama keeps the partial blobs of an
   * interrupted pull and resumes from them, so a retry after a cancel or a
   * dropped connection does not re-fetch what already landed.
   *
   * P0-302: that resume claim is true for a cancel, a dropped connection and a
   * full disk, and NOT for a checksum failure. See `describePullFailure`.
   */
  const [attempt, setAttempt] = useState(0);
  /**
   * P0-302 — THE STALL THAT READS AS DEAD.
   *
   * Measured on a deliberately full volume: ~55 seconds at 0% with a pulsing
   * dot and the word "Preparing..." before Ollama said anything at all. That
   * is correct behaviour rendered as a hang, and a hang is the one thing a
   * first-run screen must never look like.
   *
   * `lastMovedAt` is a ref because it is written from the progress callback on
   * every byte-bearing event — a captured gemma3:4b pull is 753 of them — and
   * a state write per event would re-render for no visible reason. The ticking
   * `now` is the only thing that re-renders, once a second, and only while a
   * download is actually in flight.
   */
  // `null` until the pull effect starts. Two lint rules shape this pair and
  // both are the right shape anyway: `react-hooks/purity` forbids `Date.now()`
  // during render, and `react-hooks/refs` forbids READING `.current` during
  // render — so the ref is written only from effects and the progress
  // callback, and the seconds are computed inside the interval, which is not
  // render. Nothing about the stall clock is derived while rendering.
  const lastMovedAt = useRef<number | null>(null);
  const [stalledSeconds, setStalledSeconds] = useState(0);
  /**
   * Set by the Cancel button before it aborts — P0-188.
   *
   * An aborted pull comes back through exactly the same `{ success: false }`
   * as a bad tag or a dead network, and "Could not download X. You can retry
   * with a different model" is a false statement about a transfer the user
   * stopped on purpose. A ref, not state, because the async body that reads it
   * closed over its render.
   */
  const cancelledByUser = useRef(false);

  const isMulti = modelNames.length > 1;
  const currentModel = modelNames[currentIdx] ?? modelNames[0];
  const hasSetupApi = isElectronAvailable() && 'setup' in (window.rigrun ?? {});
  /**
   * The DENOMINATOR, known before the first byte moves.
   *
   * `modelInfo()` resolves the picker rows and `EMBEDDING_MODEL` alike, so on
   * this screen it is always a number; `null` is what an uncatalogued tag
   * would produce, and it switches the display to bytes rather than a
   * percentage. Read the effect's note for why this is not summed from the
   * progress stream any more.
   */
  const catalogueBytes = modelInfo(currentModel)?.sizeBytes ?? null;

  useEffect(() => {
    if (!hasSetupApi) {
      setDone(true);
      setDownloading(false);
      return;
    }

    let cancelled = false;
    setProgress(0);
    setBytesDone(0);
    setStatus(t('download.preparing'));
    setError(null);
    setDownloading(true);
    cancelledByUser.current = false;
    // P0-302. A retry starts its own stall clock; carrying the previous
    // attempt's over would announce a stall the instant the new one began.
    lastMovedAt.current = Date.now();

    /*
      P0-188 — the progress bar reported 100% partway through every multi-layer
      pull, then sat there.

      Ollama's /api/pull stream reports `completed`/`total` PER LAYER. A 3.3 GB
      model is several blobs, so the pair runs 0 -> N, resets, runs 0 -> M, and
      so on. The old line was:

          setProgress((prev) => Math.max(prev, pct));

      `pct` therefore hit 100 at the end of layer one; `Math.max` pinned it
      there; and every later layer was invisible. The bar said the download had
      finished while gigabytes were still moving — on the one screen whose
      entire job is telling somebody how long this will take.

      Layers are summed instead, keyed by digest.

      THE NUMERATOR WAS THE FIX; THE DENOMINATOR WAS STILL INFERRED, and that
      is what this second pass corrects. Summing the announced `total`s means
      the denominator only ever describes the layers Ollama has mentioned so
      far, so it GROWS mid-transfer and the percentage falls when it does. The
      original comment called that dip honest. It is not: the transfer did not
      get bigger, our knowledge of it did, and P3-297's rule is that a count is
      measured or absent, never inferred.

      MEASURED AGAINST FIVE REAL MANIFESTS on 2026-09-13, because the size of
      the defect decides the shape of the fix. Ollama pulls layers in manifest
      order and the `model` (weights) layer is FIRST in all five
      (gemma3:4b, gemma4:e4b, gemma4:12b, gemma4:26b, nomic-embed-text), at
      97.6–100% of the total — so the inferred denominator is nearly right from
      the first event and a real captured gemma3:4b stream (753 events) replays
      through the old arithmetic perfectly monotonic, 0 -> 100, reaching 100%
      exactly once. The one model that DOES dip is `gemma4:12b`, whose 175 MB
      projector layer is announced after its 7.38 GB weights layer: the bar
      reaches 100%, then drops to 98%, then returns. Small, and still a bar
      going backwards on the one screen whose job is saying how long this will
      take.

      The catalogue already knows the answer. `MODEL_OPTIONS.sizeBytes` is the
      manifest total (P0-136/P3-367), and that is verified rather than assumed:
      summing the `total`s of every layer in a captured gemma3:4b pull gives
      3,338,801,804, which is `sizeBytes` for that row to the byte. Using it
      makes the denominator known BEFORE the first byte, so the percentage
      cannot fall for want of information.

      NO CLAMP. P0-188 deleted a `Math.max` monotonic clamp on purpose — it
      pinned the bar at 100% and hid gigabytes of movement. Nothing here
      reintroduces one, and that is deliberate: when `completed` genuinely
      REGRESSES the bar must follow it down. Measured on a deliberately full
      700 MB volume, Ollama's retries lose ground and the reported figure fell
      152,313,248 -> 4,358,720 bytes over 25 seconds. The bar tracking that
      from 5% to 0% is the product telling the truth about a download that is
      losing, and 115 s later it said so in words.

      WHEN THE SIZE IS NOT KNOWN, NO PERCENTAGE IS OFFERED. `progress` is null
      and the label says how many bytes have arrived instead of inventing a
      fraction. `modelInfo()` covers every tag this screen can pull — the
      picker rows and `EMBEDDING_MODEL` — so the null branch is unreachable
      from the wizard today. It is written anyway, and kept deliberately,
      because the alternative to "absent" here is the inferred denominator this
      change exists to delete.
    */
    const layers = new Map<string, { completed: number; total: number }>();

    const cleanupProgress = window.rigrun!.setup.onPullProgress((data) => {
      if (cancelled) return;
      if (data.total > 0) {
        // Phases with byte counts but no digest (older Ollama builds) are
        // still one layer at a time, so they share a single synthetic key.
        layers.set(data.digest ?? '__nodigest__', {
          completed: data.completed,
          total: data.total,
        });
        let completed = 0;
        for (const layer of layers.values()) {
          completed += layer.completed;
        }
        // P0-302. Bytes arriving is the definition of "not stalled". A status
        // line changing is NOT — "pulling manifest" repeats while nothing
        // moves, which is exactly what the full-disk run looked like.
        setBytesDone((prev) => {
          if (completed > prev) lastMovedAt.current = Date.now();
          return completed;
        });
        if (catalogueBytes !== null && catalogueBytes > 0) {
          const raw = (completed / catalogueBytes) * 100;
          setProgress(Math.max(0, Math.min(100, Math.round(Number.isFinite(raw) ? raw : 0))));
        } else {
          setProgress(null);
        }
      }
      setStatus(data.status || t('download.inProgress'));
    });

    (async () => {
      try {
        const result = await window.rigrun!.setup.pullModel(currentModel);
        const success = result.success;
        if (cancelled) return;
        if (cancelledByUser.current || result.cancelled) {
          setError(t('download.cancelled', { name: currentModel }));
          setDownloading(false);
          return;
        }
        if (success) {
          setCompletedModels((prev) => [...prev, currentModel]);
          setProgress(100);

          // If more models to download, advance to next after brief pause
          if (currentIdx < modelNames.length - 1) {
            setStatus(t('download.oneComplete', {
              name: MODEL_OPTIONS.find((m) => m.name === currentModel)?.displayName ?? currentModel,
            }));
            setTimeout(() => {
              if (!cancelled) setCurrentIdx((prev) => prev + 1);
            }, 800);
          } else {
            setDone(true);
            setStatus(t('download.allComplete'));
          }
        } else {
          // P3-43 named the model and both remedies. P0-194 adds the CAUSE:
          // the same sentence for a full disk and a bad tag is advice that is
          // wrong for one of them.
          setError(describePullFailure(t, currentModel, result.reason));
          setDownloading(false);
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : t('download.failedGeneric'));
        setDownloading(false);
      }
    })();

    return () => {
      cancelled = true;
      cleanupProgress();
    };
  }, [currentModel, currentIdx, hasSetupApi, modelNames.length, attempt, catalogueBytes, t]);

  /**
   * Stop the transfer that is running — P0-188.
   *
   * This is the control the step did not have. `ModelDownloadStep` rendered
   * Back only when `!downloading`, so between mount and completion the wizard
   * offered nothing at all: a 31 GB pull on a metered connection could be
   * stopped by quitting the application and in no other way.
   *
   * `setup.cancelPull` is guarded rather than called outright because the
   * browser build and the wizard's own tests install a shell without it; the
   * button is not rendered in that case, so the guard is a type narrowing, not
   * a silent no-op path.
   */
  const handleCancel = useCallback(async () => {
    cancelledByUser.current = true;
    setStatus(t('download.cancelling'));
    const api = (window.rigrun ?? {}) as { setup?: { cancelPull?: () => Promise<{ cancelled: boolean }> } };
    try {
      await api.setup?.cancelPull?.();
    } catch {
      // The abort still happened or the pull had already ended; either way the
      // pullModel promise below settles and drives the UI.
    }
  }, [t]);

  const canCancel =
    hasSetupApi &&
    typeof ((window.rigrun ?? {}) as { setup?: { cancelPull?: unknown } }).setup?.cancelPull === 'function';

  /**
   * The clock behind the stall notice — P0-302. It runs ONLY while a download
   * is actually in flight, so a finished or failed step costs nothing.
   */
  useEffect(() => {
    if (!downloading || done) return;
    const id = setInterval(() => {
      const since = lastMovedAt.current;
      /*
        MEASURED, not a status-line heuristic: Ollama repeats "pulling
        manifest" while nothing moves, so a screen that watched the status
        text would have called the full-disk stall healthy for all 55 seconds
        of it. Only arriving bytes reset `lastMovedAt`.

        A retry re-bases `lastMovedAt` inside the pull effect, so a notice left
        over from the previous attempt clears on the next tick rather than
        instantly. One second, and it corrects itself downward — the opposite
        failure (announcing a stall that has ended) is the one worth avoiding.
      */
      setStalledSeconds(since === null ? 0 : Math.floor((Date.now() - since) / 1000));
    }, 1000);
    return () => clearInterval(id);
  }, [downloading, done]);

  const showStall =
    downloading && !done && error === null && stalledSeconds >= STALL_NOTICE_SECONDS;

  const currentInfo = MODEL_OPTIONS.find((m) => m.name === currentModel);
  /**
   * Percent across the whole stack, or `null` when the current model's size is
   * unknown -- an overall figure derived from an unknown part is itself a
   * guess, so it is absent rather than approximated.
   */
  const overallProgress = isMulti
    ? progress === null
      ? null
      : Math.round(((completedModels.length + (done ? 0 : progress / 100)) / modelNames.length) * 100)
    : progress;

  return (
    <div className="flex flex-col">
      <h1 className="mb-1 text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>
        {done
          ? isMulti ? t('download.titleDoneMulti') : t('download.titleDone')
          : t('download.titleBusy')}
      </h1>
      <p className="mb-4 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
        {done
          ? isMulti
            ? t('download.doneMulti', { count: modelNames.length })
            : t('download.doneOne', { name: currentInfo?.displayName || currentModel })
          : isMulti
            ? t('download.busyMulti', { index: currentIdx + 1, total: modelNames.length })
            : t('download.busyOne', {
                name: currentInfo?.displayName || currentModel,
                size: currentInfo ? formatDownloadSize(currentInfo.sizeBytes) : '',
              })}
      </p>

      {/* Multi-model progress list */}
      {isMulti && (
        <div className="mb-4 space-y-1.5">
          {modelNames.map((name, i) => {
            const info = MODEL_OPTIONS.find((m) => m.name === name);
            const isComplete = completedModels.includes(name);
            const isCurrent = i === currentIdx && !done;
            return (
              <div
                key={name}
                className="flex items-center gap-2 rounded-md px-3 py-1.5 text-xs"
                style={{
                  backgroundColor: isCurrent
                    ? 'color-mix(in srgb, var(--c-accent) 8%, transparent)'
                    : 'transparent',
                  color: isComplete ? 'var(--c-accent)' : isCurrent ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
                }}
              >
                {isComplete ? (
                  <svg viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5 shrink-0" stroke="var(--c-accent)" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
                  </svg>
                ) : isCurrent ? (
                  <div className="h-3 w-3 shrink-0 animate-pulse rounded-full" style={{ backgroundColor: 'var(--c-accent)' }} />
                ) : (
                  <div className="h-3 w-3 shrink-0 rounded-full" style={{ border: '1.5px solid var(--c-border)' }} />
                )}
                <span className={isComplete || isCurrent ? 'font-medium' : ''}>
                  {info?.displayName ?? name}
                </span>
                <span className="ml-auto font-mono opacity-60">{info ? formatDownloadSize(info.sizeBytes) : ''}</span>
              </div>
            );
          })}
        </div>
      )}

      <div
        className="mb-6 rounded-lg p-5"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        {/* Overall progress bar */}
        {isMulti && (
          <div className="mb-3">
            <div className="mb-1 flex items-center justify-between">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>{t('download.overall')}</span>
              <span className="text-xs font-mono" style={{ color: 'var(--c-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                {overallProgress === null
                  ? t('download.totalUnknown', { done: formatDownloadSize(bytesDone) })
                  : `${overallProgress}%`}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
              <div
                className="h-full rounded-full"
                style={{
                  width: `${overallProgress ?? 0}%`,
                  backgroundColor: 'var(--c-accent)',
                  transition: 'width 300ms cubic-bezier(0.22, 1.0, 0.36, 1)',
                }}
              />
            </div>
          </div>
        )}

        {/* Current model progress bar */}
        <div className="mb-3">
          {isMulti && !done && (
            <div className="mb-1">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
                {currentInfo?.displayName ?? currentModel}
              </span>
            </div>
          )}
          <div
            className="h-2.5 w-full overflow-hidden rounded-full"
            style={{ backgroundColor: 'var(--c-bg-primary)' }}
          >
            <div
              data-testid="download-progress-current"
              className={`h-full rounded-full ${!done && downloading ? 'progress-shimmer' : ''}`}
              style={{
                width: `${progress ?? 0}%`,
                backgroundColor: done ? 'var(--c-accent)' : undefined,
                transition: 'width 300ms cubic-bezier(0.22, 1.0, 0.36, 1)',
              }}
            />
          </div>
        </div>

        <div className="flex items-center justify-between">
          <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {status}
          </span>
          {!isMulti && (
            <span className="text-xs font-mono" style={{ color: 'var(--c-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
              {progress === null
                ? t('download.totalUnknown', { done: formatDownloadSize(bytesDone) })
                : `${progress}%`}
            </span>
          )}
        </div>

        {/*
          P0-302. "In progress is progress", the same rule the discovery
          sweep's elapsed line follows. It states a MEASURED elapsed time and
          nothing else -- it does not guess why, because the two causes 49A
          measured (a full disk, and a slow first chunk) look identical from
          here and a wrong diagnosis is worse than none (P0-194).
        */}
        {showStall && (
          <div
            role="status"
            aria-live="polite"
            data-testid="download-stalled"
            className="mt-2 rounded-md px-3 py-2 text-xs"
            style={{
              border: '1px solid var(--c-border)',
              backgroundColor: 'var(--c-bg-primary)',
              color: 'var(--c-text-secondary)',
            }}
          >
            {t('download.stalled', { seconds: stalledSeconds })}
          </div>
        )}

        {error && (
          <div
            className="mt-3 rounded-md px-3 py-2 text-sm"
            style={{
              border: '1px solid color-mix(in srgb, var(--c-danger) 30%, transparent)',
              backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
              color: 'var(--c-danger)',
            }}
          >
            {error}
          </div>
        )}

        {done && (
          <div className="mt-4 flex items-center gap-2">
            <div className="h-3 w-3 rounded-full" style={{ backgroundColor: 'var(--c-accent)' }} />
            <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
              {isMulti
                ? t('download.readyMulti', { count: completedModels.length })
                : t('download.readyOne', { name: currentInfo?.displayName || currentModel })}
            </span>
          </div>
        )}
      </div>

      <div className="flex gap-3">
        {/*
          P0-188. The only control on this screen while bytes are moving, and
          before this there was none.
        */}
        {downloading && !done && canCancel && (
          <button
            type="button"
            onClick={handleCancel}
            data-testid="download-cancel"
            className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-primary)' }}
          >
            {t('download.cancel')}
          </button>
        )}
        {!downloading && !done && (
          <button
            type="button"
            onClick={onBack}
            className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-primary)' }}
          >
            {t('download.tryDifferent')}
          </button>
        )}
        {/*
          Retry the SAME model. The step used to offer only "Try a different
          model" and "Skip & continue" after a failure, so the one action that
          resumes an interrupted transfer — Ollama keeps the partial blobs —
          was the one action not on screen.

          P0-302: "Ollama keeps the partial blobs" holds for a dropped
          connection and for a full disk, and NOT for a checksum failure, where
          Ollama deletes the completed blob outright. Retry is still the right
          control there — it is the only thing that finishes the job — but the
          MESSAGE above it must not promise a resume that will not happen.
          See `describePullFailure`.
        */}
        {!downloading && !done && error && (
          <button
            type="button"
            onClick={() => setAttempt((a) => a + 1)}
            data-testid="download-retry"
            className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-primary)' }}
          >
            {t('download.retry')}
          </button>
        )}
        {(done || error) && (
          <button
            type="button"
            onClick={onComplete}
            className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold"
            style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
          >
            {done ? t('download.continue') : t('download.skipContinue')}
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 6 -- Ready / Connection Test
// ---------------------------------------------------------------------------

function ReadyStep({
  onComplete,
  onBack,
  backendMode = 'local',
  defaultModel,
}: {
  onComplete: () => void;
  onBack: () => void;
  backendMode?: string;
  defaultModel?: string;
}) {
  const { t } = useTranslation('onboarding');
  const [testing, setTesting] = useState(false);
  /**
   * WHICH CHECK IS RUNNING -- FINISH.md P3-200.
   *
   * Measured by polling the real app every 5 s: the last screen of setup
   * parked on a disabled button reading "Checking..." for roughly 25
   * seconds, unchanged, with exactly one working control on it (Back) and
   * nothing on screen to suggest anything was happening. The most likely
   * reading for a first-time user is that setup has hung, and the only
   * affordance they have is to go backwards.
   *
   * The time is not evenly spread and that is why a phase beats a spinner:
   * `/health` and `/v1/models` answer in milliseconds, and effectively all
   * of it is the one-token chat probe waiting for a model to load into
   * memory -- which is a bounded wait this file already knows the bound of
   * (READINESS_PROBE_TIMEOUT_MS). Naming that phase turns 25 silent seconds
   * into an expected one.
   */
  const [phase, setPhase] = useState<'health' | 'models' | 'answer'>('health');
  const [health, setHealth] = useState<HealthResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState(false);
  // Real-readiness probe result (local mode): which capabilities actually work,
  // not just whether the backend answered a health ping.
  const [caps, setCaps] = useState<{
    hasChat: boolean;
    // FINISH.md P0-193. `hasChat` is false both when /v1/models answered and
    // listed nothing AND when it did not answer at all, and those two need
    // different things from the user. The status card below already told them
    // apart (`ready.modelsUnreachable`, `ready.modelsPresentUnservable`);
    // `handleGetStarted` re-derived a coarser reason from `hasChat` and wrote
    // "no chat model is installed" onto machines with models on disk. These
    // two fields carry the distinction out of the probe so the marker can be
    // derived from what was measured rather than from what was left over.
    /** Did GET /v1/models answer at all — not whether it listed anything. */
    modelsAnswered: boolean;
    /** What Ollama itself listed; 0 also means "could not ask Ollama". */
    ollamaModelCount: number;
    hasEmbedding: boolean;
    hasVision: boolean;
    testPassed: boolean;
    testError: string | null;
  } | null>(null);

  const isMountedRef = useRef(true);

  const testConnection = useCallback(async () => {
    setTesting(true);
    setPhase('health');
    setError(null);
    setHealth(null);

    try {
      let result: HealthResult;

      if (isElectronAvailable() && typeof window.rigrun!.backend?.getHealth === 'function') {
        const raw = await window.rigrun!.backend.getHealth();
        // P0-541. The bridge has carried `sandbox` since P0-353 and this step
        // assigned the whole object through without ever naming the field, so
        // the one consolidated degradation report in the product stayed silent
        // about the container engine.
        // P3-2705: `chatBackend` is the bridge's camelCase projection of
        // `chat_backend`; the spread above copies it under that name, so the
        // Ready step would still have to reach into it. Narrowed here to the
        // two fields the screen states, the same way `sandbox` is.
        result = {
          ...raw,
          ...readSandboxIsolation(raw.sandbox),
          ...readChatEngine(raw.chatBackend),
        };
      } else {
        // Browser mode: fetch health directly from backend
        // P0-106: `|| 'http://localhost:8787'` here was the same defect one
        // layer down -- an unconfigured browser probing the default port, which
        // on a developer machine is somebody else's live backend. backendBase()
        // yields '' in the browser, so this is a RELATIVE /health that the dev
        // server's rewrites route to whatever it was actually pointed at.
        const savedUrl = await prefGet('backend_url');
        const baseUrl = backendBase(savedUrl);
        // P3-43: this threw `HTTP 401` (or, offline, the platform's raw
        // 'Failed to fetch') straight into the card below. Both went through
        // `err.message` unchanged, so the packaged default -- auth on --
        // produced a red 'Connection failed' with nothing else to read. It
        // goes through apiFetch and describeFailure now, which is where the
        // 401/HTTP/unreachable distinction and the remedy live.
        const data = await apiFetch<Record<string, unknown>>('/health', {
          baseUrl,
          timeoutMs: 5_000,
        }).catch((err) => {
          throw new Error(
            describeFailure(t, classifyBackendFailure(err), `${baseUrl || location.origin}/health`),
          );
        });
        // Map snake_case backend response to camelCase
        result = {
          status: String(data.status ?? ''),
          version: String(data.version ?? ''),
          ollamaStatus: String(data.ollama_status ?? data.ollamaStatus ?? 'unknown'),
          // P3-1009: the absent-field fallback is spelled the way the SERVER
          // spells it, so `humanHealthStatus` recognises it. It used to be
          // `'not configured'` with a space -- a sixth value invented by the
          // client, which no table could ever match.
          cloudStatus: String(data.cloud_status ?? data.cloudStatus ?? 'not_configured'),
          cacheEnabled: Boolean(data.cache_enabled ?? data.cacheEnabled ?? false),
          ...readSandboxIsolation(data.sandbox),
          ...readChatEngine(data.chat_backend ?? data.chatBackend),
        };
      }

      if (isMountedRef.current) setHealth(result);

      // Real readiness for the LOCAL path (where a fresh user lands and where a
      // "healthy backend, no usable model" state is the common trap): confirm a
      // chat model is actually installed AND that a 1-token completion returns.
      //
      // FINISH.md P0-1648. The guard was `result.status === 'ok'`, so the ONE
      // state this block exists to diagnose -- a backend that answered and
      // whose model engine did not -- skipped it entirely. The screen then had
      // nothing to say beyond "Could not reach the backend", which is a claim
      // about the transport and was false. `degraded` is the case that MOST
      // needs /v1/models, the 1-token completion and the Ollama cross-check.
      //
      // Reaching this line already MEANS the backend answered -- every failure
      // above throws into the catch below -- so a status test adds nothing
      // here, and the one that was here made a wrong claim.
      if (backendMode === 'local') {
        // P0-106: same rule as the /health probe above -- no invented port.
        const savedBaseUrl = backendBase(await prefGet('backend_url'));

        // What can the CHAT PATH actually serve?
        //
        // This used to ask Ollama, via setup.listModels(). That is the wrong
        // question in two ways. Ollama is only one of the engines the backend
        // can front — a local vLLM or llama.cpp server is equally "local" —
        // so a perfectly working backend serving nemotron-3-super reported
        // "No model installed" and the finish button degraded to "Skip".
        // And the ping below then used an OLLAMA model name against the
        // backend, which need not recognise it.
        //
        // The backend's own /v1/models is the source of truth: it lists what
        // the chat endpoint will accept, whatever engine is behind it.
        //
        // FINISH.md P0-71. This was a bare `fetch` with no Authorization header
        // and a `catch {}` that erased the reason. With auth on, a perfectly
        // healthy install got a 401 here, `hasChat` went false, and the card
        // told the user 'Models are installed, but the backend cannot serve any
        // of them' -- advice that is actively wrong, since the engine was fine
        // and only the header was missing. The finish button then degraded from
        // 'Get Started' to 'Skip'. It carries a token now, and when it still
        // fails the REASON is kept and reported instead of being flattened into
        // "no models".
        // P3-200: say so before the wait, not after it.
        if (isMountedRef.current) setPhase('models');
        let backendModels: string[] = [];
        let modelsFailure: BackendFailure | null = null;
        try {
          const data = await apiFetch<{ data?: Array<{ id?: string }> }>('/v1/models', {
            baseUrl: savedBaseUrl,
            timeoutMs: 5_000,
          });
          backendModels = (data?.data ?? []).map((m) => m?.id ?? '').filter(Boolean);
        } catch (err) {
          modelsFailure = classifyBackendFailure(err);
        }

        // Ollama's list is still worth having, but only to tell two very
        // different situations apart: "you have not installed a model" and
        // "you have installed models the backend cannot see". Those need
        // different actions from the user, and both used to read as the first.
        let ollamaModels: string[] = [];
        try {
          if (isElectronAvailable() && typeof window.rigrun!.setup?.listModels === 'function') {
            const res = (await window.rigrun!.setup.listModels()) as { models?: Array<string | { name?: string }> };
            ollamaModels = (res?.models ?? [])
              .map((m) => (typeof m === 'string' ? m : m?.name ?? ''))
              .filter(Boolean);
          }
        } catch { /* listing failed → diagnostics only, not fatal */ }

        const chatModels = backendModels.filter((m) => !/embed/i.test(m));
        const hasChat = chatModels.length > 0;

        // Capability hints can come from either list: the memory and vision
        // paths do not necessarily go through the chat endpoint.
        const allModels = [...backendModels, ...ollamaModels];
        const hasEmbedding = allModels.some((m) => /embed/i.test(m));
        const hasVision = allModels.some((m) =>
          /gemma3:(4b|12b|27b)|llava|vision|minicpm-v/i.test(m),
        );

        let testPassed = false;
        let testError: string | null = null;
        if (hasChat) {
          // P3-200: THE PHASE THAT TAKES THE TIME. Everything above answers
          // in milliseconds; this one waits for a model to load and is
          // where the ~25 s of silence lived.
          if (isMountedRef.current) setPhase('answer');
          try {
            await probeChatAnswers(savedBaseUrl, chatModels[0]);
            testPassed = true;
          } catch (err) {
            testError = describeFailure(
              t,
              classifyBackendFailure(err),
              `${savedBaseUrl || location.origin}/v1/chat/completions`,
            );
          }
        } else if (modelsFailure) {
          // FINISH.md P0-71. The list is empty because ASKING failed, which is
          // a different fact from "the list is empty". Naming which one it was
          // is the difference between an actionable message and the wrong
          // instruction: nothing the user installs fixes a missing header, and
          // nothing they sign into fixes an engine that is not running.
          testError =
            modelsFailure.kind === 'unreachable'
              ? t('ready.modelsUnreachable')
              : t('ready.modelsAuthFailed', {
                  detail: describeFailure(
                    t,
                    modelsFailure,
                    `${savedBaseUrl || location.origin}/v1/models`,
                  ),
                });
        } else if (ollamaModels.length > 0) {
          // The distinction that used to be lost. Telling someone to install a
          // model they have already installed sends them to do the one thing
          // that cannot help.
          testError = t('ready.modelsPresentUnservable');
        } else {
          testError = t('ready.capChatNoModel');
        }
        if (isMountedRef.current) setCaps({
          hasChat,
          // P0-193: `modelsFailure` is set only in the catch around the
          // /v1/models call, so "no failure recorded" is exactly "the request
          // completed". This is the fact `hasChat` cannot carry.
          modelsAnswered: modelsFailure === null,
          ollamaModelCount: ollamaModels.length,
          hasEmbedding,
          hasVision,
          testPassed,
          testError,
        });
      }
    } catch (err: unknown) {
      // The throw above is already a described failure; anything else is a
      // programming error and says so rather than being dressed as a network
      // problem.
      const message = err instanceof Error ? err.message : t('ready.notConnected');
      if (isMountedRef.current) setError(message);
    } finally {
      if (isMountedRef.current) {
        setTesting(false);
        setTested(true);
      }
    }
  }, [backendMode, t]);

  // Auto-test on mount
  useEffect(() => {
    isMountedRef.current = true;
    testConnection();
    return () => { isMountedRef.current = false; };
  }, [testConnection]);

  /**
   * FINISH.md P0-1648 -- THREE ANSWERS, NOT TWO.
   *
   * `isConnected` was `health.status === 'ok'`, and the screen printed
   * "Could not reach the backend" for everything else. The backend's own
   * `handleHealth` sets `Status = "degraded"` when its MODEL ENGINE check
   * fails (`internal/server/server.go`), and answers 200 while doing it.
   * Measured against a real `rigrun-server.exe` with `RIGRUN_BACKEND_URL`
   * pointed at a closed port: `GET /health` -> `200 OK`,
   * `{"status":"degraded","ollama_status":"unavailable", ...}` -- and the
   * wizard's last screen, the one where a first-run user decides what to go
   * and fix, said the transport had failed.
   *
   * [[P0-242]] and [[P0-365]] are the same sentence with two other causes.
   * Three causes and one string means the string is the defect, so this is a
   * classification and not a reword:
   *
   *   unreachable  nothing answered. `health` is null because the probe threw.
   *   degraded     it answered, and told us something of its own is broken.
   *   ok           it answered `ok`.
   *
   * Same shape as the three exit codes this effort's gates use, and for the
   * same reason: collapsing "wrong" into "could not check" produces a
   * confident verdict about the wrong subsystem.
   */
  const reach: 'unreachable' | 'degraded' | 'ok' =
    health === null ? 'unreachable' : health.status === 'ok' ? 'ok' : 'degraded';
  /** The backend answered. NOT "the backend is healthy" -- see `reach`. */
  const answered = reach !== 'unreachable';
  // Real readiness. For the LOCAL path, "Get Started" requires a working chat
  // model (installed AND a 1-token completion returned) — not just a 200 from
  // /health — so a fresh user can't finish into a dead chat. Remote/shared/cloud
  // backends manage their own models, so a healthy backend is sufficient there.
  //
  // P0-1648: `degraded` is never ready, in any mode. A remote server whose
  // engine is down will fail the first message exactly as a local one does,
  // and the old `isConnected` let that path through to "Get started".
  const isReady =
    reach === 'ok' &&
    (backendMode !== 'local' || (caps?.hasChat === true && caps?.testPassed === true));

  /**
   * FINISH.md P3-39. This is reached by BOTH buttons below -- the confident
   * "Get started" and the "Skip -- finish setup later" that appears when the
   * checks failed -- and it used to do the identical thing for both: mark
   * onboarding complete and hand over to a chat view that greets the user,
   * offers five suggestion chips and an Auto model selector, and looks exactly
   * like a working install. The only trace of a failed setup was a 6px amber
   * dot in the sidebar footer; the first real feedback was a toast when a
   * message failed to send.
   *
   * The wizard knows which of the two it is, and that is the fact that has to
   * survive it. So the not-ready path records the REASON in
   * src/app/setup-status.ts and src/app/page.tsx renders a banner from it,
   * with a control that comes back here.
   */
  const handleGetStarted = useCallback(async () => {
    if (isReady) {
      // Cleared, not merely "not set": a previous run may have marked it, and a
      // stale reminder over a working install is its own defect.
      clearSetupIncomplete();
    } else {
      // FINISH.md P0-193. This used to be three inline branches ending in
      // `caps?.hasChat !== true -> 'no-chat-model'`, which turned a failed
      // HTTP request into a statement about the user's disk. The rule is a
      // pure function in setup-status.ts now, next to the reason vocabulary it
      // chooses from and next to the sentences each reason renders as, and
      // __tests__/setup-reason-for.test.ts holds it to them.
      //
      // P0-1648 changed the first argument from a boolean to the three-state
      // reach. A boolean here is the defect one layer down: `degraded` used to
      // arrive as `false` and the banner then said "RigRun cannot reach its
      // own server right now" about a server that had just answered 200.
      markSetupIncomplete(setupReasonFor(reach, caps));
    }
    await prefSet('onboarding_completed', 'true');
    // Local mode: enable RigRun-managed Ollama so it auto-starts on the next
    // launch (index.ts defaults component_ollama_enabled OFF, so without this a
    // fresh install has a working wizard but a dead engine on second launch),
    // and pin default_model to what we actually pulled so the backend never
    // targets a model that isn't installed.
    if (backendMode === 'local') {
      try {
        await prefSet('component_ollama_enabled', 'true');
        if (defaultModel && defaultModel.trim()) {
          const chosen = defaultModel.trim();
          await prefSet('default_model', chosen);
          const savedBaseUrl = backendBase(await prefGet('backend_url'));
          await apiFetch('/v1/models/default', {
            baseUrl: savedBaseUrl,
            method: 'PUT',
            body: JSON.stringify({ model: chosen }),
          });
        }
      } catch { /* non-fatal — user can set these in Settings */ }
    }
    // Also mark the electron-store setupComplete flag so both flags stay in sync
    if (isElectronAvailable() && typeof window.rigrun!.setup?.complete === 'function') {
      try { await window.rigrun!.setup.complete(); } catch { /* non-fatal */ }
    }
    // Finished setup has no position to resume. Leaving the marker behind
    // would put Settings -> "Re-run onboarding wizard" on whatever step the
    // last run ended on, which is not what that button says.
    try { localStorage.removeItem(RESUME_KEY); } catch { /* best-effort */ }
    onComplete();
  }, [onComplete, backendMode, defaultModel, isReady, reach, caps]);

  return (
    <div className="flex flex-col">
      <h1 className="mb-1 text-xl font-bold" style={{ color: 'var(--c-text-primary)' }}>{t('ready.title')}</h1>
      <p className="mb-6 text-sm" style={{ color: 'var(--c-text-secondary)' }}>
        {t('ready.subtitle')}
      </p>

      {/* Status card */}
      <div
        className="mb-6 rounded-lg p-5"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        {/* Connection status.

            P0-1648: three states, three colours, three sentences. The dot was
            accent-or-destructive and the sentence was connected-or-
            "Could not reach the backend", so a 200 answer carrying
            `status: degraded` was drawn and described as a dead socket.
            Degraded takes `--c-warning` -- the same token P3-1846 put on the
            engine step's blocking-but-not-absent state, so the two screens
            now say the same thing the same way. */}
        <div className="mb-4 flex items-center gap-3">
          <div
            data-testid="ready-status-dot"
            data-reach={testing ? 'testing' : reach}
            className={`h-3 w-3 shrink-0 rounded-full ${testing ? 'animate-pulse' : ''}`}
            style={{
              backgroundColor: testing
                ? 'var(--c-accent)'
                : reach === 'ok'
                  ? 'var(--c-accent)'
                  : reach === 'degraded'
                    ? 'var(--c-warning)'
                    : 'hsl(var(--destructive))',
            }}
          />
          <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {testing
              ? readinessPhaseSentence(t, phase)
              : reach === 'ok'
                ? t('ready.connected')
                : reach === 'degraded'
                  ? t('ready.degraded')
                  : t('ready.notConnected')}
          </span>
        </div>
        {/* P0-1648. The degraded case used to get the wrong sentence AND no
            diagnosis, because the same guard gated the whole block below.
            This line says what to read next; the rows themselves say which
            part is missing. */}
        {!testing && reach === 'degraded' && (
          <p className="-mt-2 mb-4 text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
            {t('ready.degradedHint')}
          </p>
        )}

        {/* Health details.
            P0-1648: shown whenever the backend ANSWERED. The version, the
            Ollama line and the cloud line are exactly what a degraded answer
            has to report, and this was the block the old `status === 'ok'`
            guard withheld from the only state that needed it. */}
        {answered && health && (
          <div className="space-y-2 pt-3" style={{ borderTop: '1px solid var(--c-border)' }}>
            <div className="flex justify-between text-sm">
              <span style={{ color: 'var(--c-text-secondary)' }}>{t('ready.backendVersion')}</span>
              <span className="font-mono" style={{ color: 'var(--c-text-primary)' }}>
                {health.version}
              </span>
            </div>
            <div className="flex justify-between text-sm">
              <span style={{ color: 'var(--c-text-secondary)' }}>{t('ready.ollama')}</span>
              <span
                className="font-medium"
                style={{
                  /* P3-1009, second half: this compared against `'connected'`,
                     which `/health` has never sent. `ollama_status` is `ok`,
                     `unavailable` or `not_configured` (server.go:7483-7491), so
                     the success colour was unreachable on every build. */
                  color: health.ollamaStatus === 'ok'
                    ? 'var(--c-success)'
                    : 'var(--c-text-secondary)',
                }}
              >
                {humanHealthStatus(t, health.ollamaStatus)}
              </span>
            </div>
            {/* FINISH.md P3-2705 -- THE ENGINE THAT IS ACTUALLY SERVING.

                The Ollama line above is about the local Ollama engine and
                only that. After an adoption it can honestly read "Not
                available" while chat answers 200, because a DIFFERENT engine
                is serving -- and this screen showed the first field and not
                the second, as a bare machine token, on the last page of the
                first run.

                Rendered only when the server named a state this build knows.
                A backend too old to send `chat_backend` gets no row rather
                than a guessed one. */}
            {health.chatEngineState && (
              <div className="flex justify-between text-sm">
                <span style={{ color: 'var(--c-text-secondary)' }}>{t('ready.chatEngine')}</span>
                <span
                  className="font-medium"
                  style={{
                    color:
                      health.chatEngineState === 'ready' || health.chatEngineState === 'adopted'
                        ? 'var(--c-success)'
                        : 'var(--c-text-secondary)',
                  }}
                >
                  {chatEngineSentence(t, health.chatEngineState, health.chatEngineModel)}
                </span>
              </div>
            )}
            <div className="flex justify-between text-sm">
              <span style={{ color: 'var(--c-text-secondary)' }}>{t('ready.cloud')}</span>
              <span style={{ color: 'var(--c-text-secondary)' }}>
                {humanHealthStatus(t, health.cloudStatus)}
              </span>
            </div>
            <div className="flex justify-between text-sm">
              <span style={{ color: 'var(--c-text-secondary)' }}>{t('ready.cache')}</span>
              <span style={{ color: 'var(--c-text-secondary)' }}>
                {health.cacheEnabled ? t('ready.cacheEnabled') : t('ready.cacheDisabled')}
              </span>
            </div>
          </div>
        )}

        {/* Capability summary (local mode): what actually works, so the user
            knows before landing in chat. Chat is a hard gate; Memory is
            expected; Vision is optional. */}
        {answered && backendMode === 'local' && caps && (
          <div className="mt-3 space-y-2 pt-3" style={{ borderTop: '1px solid var(--c-border)' }}>
            {[
              // The bad-state text carries testError when there is one, so the
              // "installed but the backend cannot serve them" case reaches the
              // user instead of collapsing into "No model installed" — which
              // would send them to install a model they already have.
              { label: t('ready.capChat'), ok: caps.hasChat && caps.testPassed, okText: t('ready.capReady'), badText: caps.hasChat ? (caps.testError ?? t('ready.capChatNotResponding')) : (caps.testError ?? t('ready.capChatNoModel')) },
              { label: t('ready.capMemory'), ok: caps.hasEmbedding, okText: t('ready.capReady'), badText: t('ready.capMemoryBad') },
              { label: t('ready.capVision'), ok: caps.hasVision, okText: t('ready.capReady'), badText: t('ready.capVisionBad') },
              // FINISH.md P0-541. The fourth dependency this report covers, and
              // the first one on it whose bad state is a SECURITY statement
              // rather than a missing feature: without a container engine, code
              // the model writes runs on this machine.
              //
              // `ok` is true ONLY for an explicit 'isolated'. 'unknown' is not
              // green -- an unmeasured value drawn as healthy is the defect this
              // whole card exists to avoid, and here it would be the reassuring
              // direction of a claim about somebody's machine.
              //
              // The bad text names the posture and offers no errand. A machine
              // with no Docker is a legitimate degradation of this product and
              // "install Docker" would be homework in an onboarding step
              // (P0-194).
              {
                label: t('ready.capCodeExecution'),
                ok: health?.sandboxIsolation === 'isolated',
                okText: t('ready.capCodeExecutionIsolated'),
                badText:
                  health?.sandboxIsolation === 'host'
                    ? t('ready.capCodeExecutionHost')
                    : t('ready.capCodeExecutionUnknown'),
              },
            ].map((c) => (
              /* P0-1648, found by looking at the fixed screen rather than at
                 the DOM. These rows are `items-center justify-between` with
                 two free-flowing spans, so a long bad-state sentence wraps
                 AROUND the label and the two run together -- the 401 case
                 rendered as "...answered and then Chatrefused the request",
                 with the word "Chat" sitting inside the diagnosis it labels.
                 It was always possible; this row made the degraded path reach
                 it. `items-start` + a non-shrinking label + a right-aligned,
                 width-capped value keeps the label a label at any length. */
              <div key={c.label} className="flex items-start justify-between gap-4 text-sm">
                <span className="shrink-0" style={{ color: 'var(--c-text-secondary)' }}>{c.label}</span>
                <span
                  className="min-w-0 flex-1 text-right font-medium"
                  style={{ color: c.ok ? 'var(--c-success)' : 'var(--c-text-secondary)' }}
                >
                  {c.ok ? `✓ ${c.okText}` : c.badText}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Error message */}
        {error && !testing && (
          <div
            className="mt-3 rounded-md px-3 py-2 text-sm"
            style={{
              border: '1px solid color-mix(in srgb, var(--c-danger) 30%, transparent)',
              backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
              color: 'var(--c-danger)',
            }}
          >
            {error}
          </div>
        )}

        {/* Retry button. Offered for degraded too: a backend whose engine is
            still starting answers `degraded` and then answers `ok`, and
            re-probing is exactly the right move. P0-1648. */}
        {tested && !testing && reach !== 'ok' && (
          <button
            type="button"
            onClick={testConnection}
            className="onboard-btn mt-3 text-sm font-medium"
            style={{ color: 'var(--c-accent)' }}
          >
            {t('ready.retry')}
          </button>
        )}
      </div>

      {/* P3-39: the consequence of the button below, stated before it is
          pressed. The wizard used to let a person leave a failed setup with
          nothing said, into a chat that looked fully operational. */}
      {tested && !testing && !isReady && (
        <div
          className="mb-4 rounded-md px-4 py-3 text-sm"
          style={{
            border: '1px solid color-mix(in srgb, var(--c-danger) 30%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--c-danger) 8%, transparent)',
            color: 'var(--c-text-primary)',
          }}
        >
          <p className="font-semibold">{t('ready.skipWarningTitle')}</p>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
            {t('ready.skipWarningBody')}
          </p>
        </div>
      )}

      {/* Navigation */}
      <div className="flex gap-3">
        <button
          type="button"
          onClick={onBack}
          className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium"
          style={{
            border: '1px solid var(--c-border)',
            color: 'var(--c-text-primary)',
          }}
        >
          {t('ready.back')}
        </button>
        {isReady ? (
          <button
            type="button"
            onClick={handleGetStarted}
            className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold"
            style={{
              backgroundColor: 'var(--c-accent)',
              color: 'var(--c-bg-primary)',
            }}
          >
            {/* FINISH.md P3-1008. This read "Get started" -- the identical
                string to `welcome.start` on step 1, so a six-step wizard
                opened and closed with the same sentence and the last screen
                told the user to get started again. The key is unchanged and
                the VALUE now names where the button goes, in both locales;
                nothing else renders `ready.getStarted`. */}
            {t('ready.getStarted')}
          </button>
        ) : (
          // Not fully ready (health failed, or local chat model missing / not
          // responding). Allow an explicit skip rather than blocking, but don't
          // present a confident "Get Started" over a dead engine.
          <button
            type="button"
            onClick={handleGetStarted}
            disabled={testing}
            className="onboard-btn flex-1 rounded-lg px-4 py-2.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              border: '1px solid var(--c-border)',
              color: 'var(--c-text-primary)',
            }}
          >
            {testing ? t('ready.checking') : t('ready.finishLater')}
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step indicator
// ---------------------------------------------------------------------------

/**
 * The steps THIS run actually has.
 *
 * FINISH.md P3-39. The rail was a fixed six, and completion was "index below
 * the current one" -- so choosing a remote or shared server, which jumps
 * straight from Configure to Ready, drew green checkmarks over Ollama, Model
 * and Download. Three steps the wizard had just decided to skip were reported
 * as done. A progress indicator that reports work nobody did is worse than
 * none: it is the same class of untrue statement as the consent banner two
 * screens back, and it is the reason Back from Ready landed on a
 * local-download screen.
 *
 * P0-73 also renames 'Ollama' -> 'Engine'. The rail announced a product name
 * two screens before anything defined it.
 */
function stepsFor(backendMode: string): Step[] {
  return backendMode === 'remote' || backendMode === 'shared'
    ? ['welcome', 'configure', 'ready']
    : ['welcome', 'configure', 'ollama-setup', 'model-select', 'model-download', 'ready'];
}

/**
 * FINISH.md P3-1844 and P3-1838 -- THE TICK IS A CLAIM, AND IT WAS DERIVED
 * FROM POSITION.
 *
 * `isCompleted` was `i < currentIndex`. That is "you are past this", and the
 * glyph it drew is the one meaning "you did this". Two independent
 * reproductions on a static production build:
 *
 *   - Pressing "Skip for now" on the Engine step (Ollama not found) jumps to
 *     Ready, and the rail then shows Welcome / Configure / Engine / Model /
 *     Download ALL TICKED -- with Model and Download never rendered and the
 *     engine never installed.
 *   - The same five ticks appear after ONE press of Continue on step 3 in a
 *     browser, where that button is wired to the same `onSkip`.
 *
 * The body copy on that very screen is honest -- "Setup is not finished. You
 * can skip, but chat will not work yet" -- so the graphic contradicted the
 * text beside it.
 *
 * P3-39 had already fixed the remote/shared case, by shortening the RAIL
 * (`stepsFor`) so the skipped steps were not drawn at all. That works only
 * where the skip is known before the step list is built. A skip the user
 * performs cannot be handled that way, so completion is now RECORDED rather
 * than inferred: `Onboarding` owns a set, adds a step when the step's own
 * work finished, and REMOVES it when the user skips past it.
 *
 * A skipped step therefore renders exactly as an upcoming one: its number, in
 * outline. That is deliberately not a third visual state. Both mean "not
 * done", the current marker already says where the user is, and inventing a
 * fourth colour to distinguish two flavours of not-done would be decoration
 * on top of the honest answer.
 */
function StepIndicator({
  current,
  backendMode,
  completed,
}: {
  current: Step;
  backendMode: string;
  completed: ReadonlySet<Step>;
}) {
  const { t } = useTranslation('onboarding');
  const labels: Record<Step, string> = {
    welcome: t('steps.welcome'),
    configure: t('steps.configure'),
    'ollama-setup': t('steps.engine'),
    'model-select': t('steps.model'),
    'model-download': t('steps.download'),
    ready: t('steps.ready'),
  };
  const steps = stepsFor(backendMode).map((key) => ({ key, label: labels[key] }));

  const currentIndex = steps.findIndex((s) => s.key === current);

  return (
    <div className="mb-8 flex items-center justify-center gap-1">
      {steps.map((step, i) => {
        // P3-1844: what happened, not where the user is.
        const isCompleted = completed.has(step.key) && i !== currentIndex;
        const isCurrent = i === currentIndex;
        const isUpcoming = !isCompleted && !isCurrent;

        return (
          <div key={step.key} className="flex items-center gap-1.5">
            <div
              data-testid={`onboarding-step-${step.key}`}
              /* P3-1844: the rail's claim, readable without matching an SVG
                 path. `done` is the only value that means the step's own work
                 happened. */
              data-state={isCompleted ? 'done' : isCurrent ? 'current' : 'not-done'}
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold transition-all duration-300 ${isCurrent ? 'step-pulse' : ''}`}
              style={{
                backgroundColor: isUpcoming ? 'var(--c-bg-primary)' : 'var(--c-accent)',
                color: isUpcoming ? 'var(--c-text-secondary)' : 'var(--c-bg-primary)',
                border: isUpcoming ? '1px solid var(--c-border)' : '1px solid transparent',
                transform: isCurrent ? 'scale(1.1)' : 'scale(1)',
              }}
            >
              {isCompleted ? (
                <svg viewBox="0 0 16 16" fill="none" className="h-3 w-3" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
                </svg>
              ) : (
                i + 1
              )}
            </div>
            <span
              className={`hidden text-[11px] md:inline transition-colors duration-200 ${
                isCurrent ? 'font-semibold' : isCompleted ? 'font-medium' : ''
              }`}
              style={{
                color: isCurrent ? 'var(--c-accent)' : isCompleted ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
              }}
            >
              {step.label}
            </span>
            {/* P3-1844: the connector is the same claim drawn as a line. It
                filled on `i < currentIndex` too, so a skipped step left an
                accent-coloured track behind it. */}
            {i < steps.length - 1 && (
              <div
                className="h-px w-4 shrink-0 transition-all duration-300"
                style={{
                  backgroundColor: isCompleted ? 'var(--c-accent)' : 'var(--c-border)',
                  opacity: isCompleted ? 1 : 0.5,
                }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Onboarding (exported)
// ---------------------------------------------------------------------------

/**
 * Where a previous run got to, so quitting mid-setup does not start over.
 *
 * MEASURED: advanced to the Engine step, quit, relaunched -- back at Welcome
 * with all six numbers on the stepper. `step` was plain useState('welcome').
 *
 * A HINT, NOT A COMMAND. An unrecognised or stale value falls back to
 * 'welcome' rather than dropping someone into a step whose preconditions never
 * ran, which is the failure mode a resumed wizard actually has.
 */
const RESUME_KEY = 'rigrun_onboarding_step';

const ALL_STEPS: readonly Step[] = [
  'welcome',
  'configure',
  'ollama-setup',
  'model-select',
  'model-download',
  'ready',
];

function rememberedStep(valid: readonly Step[]): Step {
  try {
    const raw = localStorage.getItem(RESUME_KEY);
    return raw && (valid as readonly string[]).includes(raw) ? (raw as Step) : 'welcome';
  } catch {
    // A browser that refuses storage simply starts at the beginning, which is
    // the behaviour this replaces.
    return 'welcome';
  }
}

export function Onboarding({ onComplete }: OnboardingProps) {
  const [step, setStep] = useState<Step>(() => rememberedStep(ALL_STEPS));

  // Written on every move, so a quit at any point is recoverable.
  useEffect(() => {
    try { localStorage.setItem(RESUME_KEY, step); } catch { /* storage refused; resume is best-effort */ }
  }, [step]);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  // 'local' = bundled Ollama on this machine; 'remote'/'shared' = a RigRun
  // server; 'cloud' = OpenRouter only. Drives whether we pull models, pull the
  // embedding model, and enable Ollama on completion.
  const [backendMode, setBackendMode] = useState<string>('local');
  /**
   * Which step sent the user to Ready.
   *
   * FINISH.md P3-39. `ReadyStep`'s Back was hardcoded to 'model-select'. In
   * remote/shared mode -- where Configure jumps straight here and the model
   * steps never run -- Back therefore stranded the user on a local-download
   * screen with no route back to Configure, so a mistyped server URL could not
   * be corrected without restarting the app. Ready is reachable from three
   * different places; remembering which one is the only way Back can mean
   * anything.
   */
  const [readyFrom, setReadyFrom] = useState<Step>('model-download');
  /**
   * P0-188. Non-null means the user asked for a download and has been shown
   * what it costs, but has NOT yet agreed to it. Nothing is on the wire while
   * this is set.
   *
   * It is wizard state rather than Model-step state because the list it holds
   * is the list `ModelDownloadStep` will pull, embedding model included -- the
   * one thing the Model step does not know.
   */
  const [pendingDownload, setPendingDownload] =
    useState<{ planned: string[]; missing: string[] } | null>(null);
  /**
   * The steps whose own work actually HAPPENED -- FINISH.md P3-1844/P3-1838.
   *
   * The rail used to derive this from the step index, which is why skipping
   * the Engine step drew ticks on Engine, Model and Download. It is recorded
   * at the call sites below instead, and only at the ones that mean the step
   * finished:
   *
   *   welcome         the consent/intro screen was acknowledged
   *   configure       ConfigureStep saved the answers (`onNext`)
   *   ollama-setup    the engine was found or installed (`onNext`), NOT
   *                   `onSkip`, which is the whole point
   *   model-select    a model was chosen (`onNext`), NOT `onSkip`
   *   model-download  the pull finished (`onComplete`)
   *
   * `ready` is never added: nothing follows it, so nothing would read it.
   */
  const [completedSteps, setCompletedSteps] = useState<ReadonlySet<Step>>(
    () => new Set<Step>(),
  );
  const markStep = useCallback((key: Step, done: boolean) => {
    setCompletedSteps((prev) => {
      if (prev.has(key) === done) return prev;
      const next = new Set(prev);
      if (done) next.add(key);
      // Removal matters as much as addition: reaching the Engine step, letting
      // it succeed, going Back and then skipping it must not leave the tick
      // the successful visit earned.
      else next.delete(key);
      return next;
    });
  }, []);

  // FINISH.md P3-41 — see the note on the step container below.
  const stepRef = useRef<HTMLDivElement>(null);
  const isFirstStepRef = useRef(true);
  useEffect(() => {
    if (isFirstStepRef.current) {
      isFirstStepRef.current = false;
      return;
    }
    stepRef.current?.focus();
  }, [step]);

  return (
    <div
      /* FINISH.md P3-194. The QA capture harness used to decide "is this the
         wizard?" by matching the words U.S. GOVERNMENT INFORMATION SYSTEM / I
         ACKNOWLEDGE in the rendered text. P0-73 removed both from the default
         build, and they were never present in the four non-English locales
         anyway, so the classifier was reading a string that depends on a build
         flag AND a language. This marker does not. */
      data-testid="onboarding-wizard"
      /* FINISH.md P3-41. `src/app/layout.tsx` renders a "Skip to content" link
         on EVERY page, targeting `#main-content`. That id exists only on the
         `<main>` in page.tsx's CHAT branch, so throughout the wizard the first
         Tab stop in the whole product pointed at nothing — verified live:
         `document.getElementById('main-content') === null`.
         `tabIndex={-1}` because a fragment target that cannot take focus is
         only half a skip link. */
      id="main-content"
      tabIndex={-1}
      className="flex min-h-screen items-center justify-center px-4 focus:outline-none"
      style={{ backgroundColor: 'var(--c-bg-primary)' }}
    >
      <div
        className="relative w-full max-w-2xl rounded-lg p-8 shadow-lg"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <StepIndicator current={step} backendMode={backendMode} completed={completedSteps} />

        {/* FINISH.md P3-41. After activating a step, `document.activeElement`
            was BODY, there were no `aria-live` regions, and the `<h1>` swapped
            silently — so a screen-reader user was told nothing had changed and
            had to Tab from the top, starting at the dead skip link above.

            Focus moves to the new step instead of announcing it through a live
            region, deliberately. It is the standard SPA route-change remedy,
            it makes the reader start at the new `<h1>` rather than duplicating
            it, and it costs no new copy — an announcement sentence would need
            a key in every locale this wizard ships in.

            `key={step}` already remounts this node per step, so the ref points
            at the new element by the time the effect runs. The first mount is
            skipped: stealing focus as the app opens is a different behaviour
            from restoring it after a change the user made. */}
        <div key={step} ref={stepRef} tabIndex={-1} className="step-enter focus:outline-none">
          {step === 'welcome' && (
            <WelcomeStep
              onAcknowledge={() => {
                markStep('welcome', true);
                setStep('configure');
              }}
            />
          )}
          {step === 'configure' && (
            <ConfigureStep
              onNext={(mode) => {
                setBackendMode(mode);
                markStep('configure', true);
                // Remote / shared servers: skip Ollama setup and model pulls —
                // the server has its own models and we just point at them.
                if (mode === 'remote' || mode === 'shared') {
                  setReadyFrom('configure');
                  setStep('ready');
                } else {
                  setStep('ollama-setup');
                }
              }}
              onBack={() => setStep('welcome')}
            />
          )}
          {step === 'ollama-setup' && (
            <OllamaSetupStep
              onNext={() => { markStep('ollama-setup', true); setStep('model-select'); }}
              onBack={() => setStep('configure')}
              /* P3-1844: skipping is the case the rail got wrong. The step is
                 recorded as NOT done, and any tick an earlier successful visit
                 left is removed. */
              onSkip={() => {
                markStep('ollama-setup', false);
                setReadyFrom('ollama-setup');
                setStep('ready');
              }}
            />
          )}
          {step === 'model-select' && (
            <ModelSelectStep
              onNext={(models, installed) => {
                setSelectedModels(models);
                /*
                  P0-188. The click no longer starts anything. It computes what
                  a download would cost and asks.

                  The one case that skips the dialog is the one where the
                  answer is zero bytes: every planned tag is already on disk, so
                  the button said "Continue" rather than "Download & continue"
                  and there is nothing to confirm. Prompting there would train
                  people to dismiss the prompt, which is how a confirmation
                  stops being one.
                */
                const planned = plannedModels(models, backendMode);
                const missing = planned.filter((name) => !isModelInstalled(name, installed));
                markStep('model-select', true);
                if (missing.length === 0) {
                  setStep('model-download');
                  return;
                }
                setPendingDownload({ planned, missing });
              }}
              onBack={() => setStep('ollama-setup')}
              onSkip={() => {
                markStep('model-select', false);
                setReadyFrom('model-select');
                setStep('ready');
              }}
              /* P0-811: the same value `onNext` above passes to
                 `plannedModels`, so the button's label and the button's
                 behaviour cannot answer differently. */
              backendMode={backendMode}
            />
          )}
          {step === 'model-download' && (
            <ModelDownloadStep
              // Local mode with a real selection also pulls the embedding model
              // so semantic memory / RAG works out of the box — otherwise memory
              // silently no-ops (the backend needs nomic-embed-text).
              //
              // P0-188: this used to be an inline expression with the tag
              // written out as a literal, which is why the confirmation could
              // not have named it even if one had existed. `plannedModels` is
              // now the single definition and the dialog calls the same one.
              modelNames={plannedModels(selectedModels, backendMode)}
              onComplete={() => {
                markStep('model-download', true);
                setReadyFrom('model-download');
                setStep('ready');
              }}
              onBack={() => setStep('model-select')}
            />
          )}
          {/*
            P0-188. Rendered over whatever step is showing, not instead of it:
            dismissing the confirmation must leave the Model step exactly as it
            was, selection and hardware banner intact.
          */}
          {pendingDownload && (
            <DownloadConfirm
              planned={pendingDownload.planned}
              missing={pendingDownload.missing}
              onConfirm={() => {
                setPendingDownload(null);
                setStep('model-download');
              }}
              onCancel={() => setPendingDownload(null)}
            />
          )}
          {step === 'ready' && (
            <ReadyStep
              onComplete={onComplete}
              onBack={() => setStep(readyFrom)}
              backendMode={backendMode}
              defaultModel={selectedModels[0]}
            />
          )}
        </div>
      </div>
    </div>
  );
}
