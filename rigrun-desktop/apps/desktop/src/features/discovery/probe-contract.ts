// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// ref-absent: _private_docs/INFERENCE-DISCOVERY-DESIGN.md — internal design note,
//   gitignored; cited for provenance. The contract itself is this file.
// The discovery contract, as frozen in _private_docs/INFERENCE-DISCOVERY-DESIGN.md
// section 9.
//
// This file is a TRANSCRIPTION, not a design. Wave 35.5 froze one shape so that
// the prober (35.5A), `rigrun doctor` (35.5B) and this ledger (35.5D) cannot
// drift into three dialects of the same JSON. If the shape has to change, the
// change goes in section 9 first and here second.
//
// The single load-bearing sentence of that section:
//
//   > Nothing in this shape says "available". Availability is a CONCLUSION a
//   > caller draws from `answered: true`, never a field a producer asserts.
//
// So this module exports the conclusion functions and the UI imports them. A
// component that wants to know whether an endpoint can be offered asks
// `endpointVerdict()`; it never reads `.serving.models.length` and decides for
// itself, because "it listed some models" is exactly the reasoning that made
// :8090 -- which advertised three models and served none -- look healthy.
//
// The other rule this file enforces is the one about UNKNOWN. Section 9 says
// exactly one of `serving` / `reachable_not_serving` / `refused` is non-null.
// When a payload violates that, `parseProbeResult` blanks all three and the
// ledger renders the endpoint as unknown. This repo has shipped `unknown` as
// "Down" (P3-132), never-measured as "Healthy" (P3-166) and a fabricated
// `last_check` (P3-188). Three is enough.
// ---------------------------------------------------------------------------

/** Where an endpoint came from. Section 9 `source`. */
export type DiscoverySource = 'local' | 'tailscale' | 'lan' | 'cloud' | 'configured';

export const DISCOVERY_SOURCES: readonly DiscoverySource[] = [
  'local',
  'tailscale',
  'lan',
  'cloud',
  'configured',
] as const;

/**
 * Which field the probe's answer arrived in.
 *
 * `reasoning` is not a curiosity: vLLM emits the answer under `reasoning`, and
 * a consumer that reads only `content` marked two of three live models dead.
 */
export type ContentField = 'content' | 'reasoning' | 'none';

/** One model id that completed (or failed) a real round-trip. */
export interface ProbedModel {
  id: string;
  answered: boolean;
  completion_ms: number | null;
  content_field: ContentField;
  reasoning_model: boolean;
  probe_tokens: number | null;
}

/** A model `/v1/models` listed that could not answer. Section 9 `advertised_but_dead[]`. */
export interface DeadModel {
  id: string;
  reason: string;
  /**
   * True when the probe was CANCELLED rather than answered badly.
   *
   * The sweep has a budget; when it runs out the remaining probes are cut,
   * and those models produced no evidence either way. Reporting them beside
   * genuine failures put four models this machine chats with happily under
   * "Found but not usable" with the reason "context canceled".
   *
   * Defaults to false for a server that predates the field, which is the safe
   * direction: an older server's cancellations keep their old (wrong) heading
   * rather than every failure silently becoming "not checked".
   */
  unchecked: boolean;
}

export interface ServingInfo {
  models: ProbedModel[];
  advertised_but_dead: DeadModel[];
  duplicate_ids: string[];
}

export interface RefusalInfo {
  reason: string;
}

/** Section 9 ProbeResult -- one endpoint, one moment in time. */
export interface ProbeResult {
  endpoint: string;
  source: DiscoverySource;
  peer: string | null;
  latency_ms: number | null;
  probed_at: string;
  serving: ServingInfo | null;
  reachable_not_serving: RefusalInfo | null;
  refused: RefusalInfo | null;
}

/**
 * A GPU the BACKEND detected. Section 2 rule 5; section 3.3's "(from backend)".
 *
 * The renderer does not detect GPUs. It had a path that did -- it enumerated
 * display adapters and told a user with an RX 9070 XT that he had a "Virtual
 * Display Driver, 8 GB" while the backend's own log named the card correctly.
 * 35.5C owns detection; this type is the wire it arrives on.
 */
export interface DetectedGpu {
  name: string;
  /**
   * Null when the machine's VRAM was not measured.
   *
   * P0-163: this used to be derived HERE, by mapping the producer's 0 to null,
   * because `GPUObservation.VRAMGB` was a plain uint32 and 0 was its only way
   * of saying "unknown". That defence was correct and still insufficient: the
   * backend's CPU fallback did not return 0, it returned a hardcoded 4, so the
   * ledger printed "CPU Only, 4 GB - detected by backend detector" on a machine
   * holding a 16 GB card. The renderer was never wrong; it was never sent a
   * knownness to read. The producer now sends `vram_gb: null` outright.
   */
  vram_gb: number | null;
  /** False when no probe produced the figure. Authoritative over vram_gb. */
  vram_known: boolean;
  /**
   * WHICH PROBE produced the figure, or which one came back empty --
   * "windows-registry-qwMemorySize", "probe-failed". A different claim from
   * `source`: a provenance label on a hardcoded constant converts a guess into
   * evidence, which is what "detected by backend detector" did.
   */
  vram_source: string | null;
  type: string | null;
  driver: string | null;
  /** Which component saw this. Printed, so a future mismatch is attributable. */
  source: string | null;
  /** Non-empty when detection ran and failed. Rendered, never swallowed. */
  error: string | null;
}

/**
 * One source, swept once. Mirrors `discovery.SweepResult`.
 *
 * The three fields beyond `results` are the ones that stop an empty list from
 * reading as "there is nothing out there":
 *
 *   - `endpoints_scanned` is the SCOPE. A sweep of speculative ports reports
 *     what answered, not one refusal per closed port, so without this number an
 *     omission is indistinguishable from an absence.
 *   - `refused` is the source itself failing -- tailscale not installed, the
 *     daemon stopped. Never a silent empty success.
 *   - `notes` are the decisions a sweep made, verbatim: "not probed, reported
 *     offline by tailscale: [...]". "I skipped these and why" is the same class
 *     of honesty as the :8090 line.
 */
export interface SweepResult {
  source: DiscoverySource;
  started_at: string | null;
  duration_ms: number | null;
  endpoints_scanned: number | null;
  results: ProbeResult[];
  refused: RefusalInfo | null;
  notes: string[];
}

/** A source, or part of one, that was not probed -- and why. */
export interface SkippedSource {
  source: string;
  reason: string;
}

/**
 * The report. Mirrors `cli.InferenceReport` -- the `inference` block of
 * `rigrun doctor --json`.
 *
 * This is NOT a shape 35.5D invented. An earlier draft of this file did invent
 * one, and the wave lead's clarification replaced it with the producer's, which
 * is better in the way that matters: `swept` and `not_swept_reason` are
 * first-class, so "no sweep ran" can never arrive as an empty results list.
 * That is the exact confusion the whole wave exists to prevent -- a ledger that
 * never looked reads identically to a ledger that looked and found nothing,
 * and there were three models and 96 GB out there.
 *
 * `features` is deliberately NOT modelled here. 35.5E owns the agentic gate and
 * that field is its input; a second renderer of the same verdicts is how two
 * screens come to disagree about whether a feature works.
 */
export interface DiscoveryReport {
  /** False when no sweep ran in this invocation. Then `sweeps` is empty BY DESIGN. */
  swept: boolean;
  not_swept_reason: string | null;
  generated_at: string;
  gpus: DetectedGpu[] | null;
  sweeps: SweepResult[];
  sources_skipped: SkippedSource[];
  /** Which ports were tried. A rig on an unlisted port is a gap, not an absence. */
  ports_probed: number[];
}

/** Every probe result in the report, flattened, in sweep order. */
export function allResults(report: DiscoveryReport): ProbeResult[] {
  return report.sweeps.flatMap((s) => s.results);
}

// ---------------------------------------------------------------------------
// Parsing. Tolerant of absence, intolerant of contradiction.
// ---------------------------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseRefusal(v: unknown): RefusalInfo | null {
  if (!isObject(v)) return null;
  const reason = str(v.reason);
  return reason === null ? null : { reason };
}

function parseModel(v: unknown): ProbedModel | null {
  if (!isObject(v)) return null;
  const id = str(v.id);
  if (id === null) return null;
  const field = v.content_field;
  const contentField: ContentField =
    field === 'content' || field === 'reasoning' || field === 'none' ? field : 'none';
  return {
    id,
    // Strictly `=== true`. A missing `answered` is not an answer, and this is
    // the single boolean the whole ledger's honesty rests on.
    answered: v.answered === true,
    completion_ms: num(v.completion_ms),
    content_field: contentField,
    reasoning_model: v.reasoning_model === true,
    probe_tokens: num(v.probe_tokens),
  };
}

function parseServing(v: unknown): ServingInfo | null {
  if (!isObject(v)) return null;
  const models = Array.isArray(v.models)
    ? v.models.map(parseModel).filter((m): m is ProbedModel => m !== null)
    : [];
  const dead = Array.isArray(v.advertised_but_dead)
    ? v.advertised_but_dead
        .map((d): DeadModel | null => {
          if (!isObject(d)) return null;
          const id = str(d.id);
          if (id === null) return null;
          return { id, reason: str(d.reason) ?? '', unchecked: d.unchecked === true };
        })
        .filter((d): d is DeadModel => d !== null)
    : [];
  const duplicates = Array.isArray(v.duplicate_ids)
    ? v.duplicate_ids.filter((d): d is string => typeof d === 'string' && d.length > 0)
    : [];
  return { models, advertised_but_dead: dead, duplicate_ids: duplicates };
}

/**
 * Parse one section-9 ProbeResult, or return null when it has no identity.
 *
 * A row that names no endpoint or carries no timestamp is dropped, because
 * there is nothing to print on either side of the line. A row that names an
 * endpoint but contradicts itself is KEPT with all three branches blanked, so
 * the endpoint still appears -- under "unknown". Dropping it would read as
 * "not found", which is a claim nobody made.
 */
export function parseProbeResult(v: unknown): ProbeResult | null {
  if (!isObject(v)) return null;
  const endpoint = str(v.endpoint);
  const probedAt = str(v.probed_at);
  if (endpoint === null || probedAt === null) return null;

  const source = DISCOVERY_SOURCES.includes(v.source as DiscoverySource)
    ? (v.source as DiscoverySource)
    : 'configured';

  const serving = parseServing(v.serving);
  const reachable = parseRefusal(v.reachable_not_serving);
  const refused = parseRefusal(v.refused);

  // Section 9: EXACTLY ONE of these three is non-null. Zero or two is a
  // producer bug, and guessing which one it meant is how a dead endpoint gets
  // rendered as a live one. Keep the row, drop the claim.
  const present = [serving, reachable, refused].filter((x) => x !== null).length;
  const contradictory = present !== 1;

  return {
    endpoint,
    source,
    peer: str(v.peer),
    latency_ms: num(v.latency_ms),
    probed_at: probedAt,
    serving: contradictory ? null : serving,
    reachable_not_serving: contradictory ? null : reachable,
    refused: contradictory ? null : refused,
  };
}

function parseSweep(v: unknown): SweepResult | null {
  if (!isObject(v)) return null;
  const source = DISCOVERY_SOURCES.includes(v.source as DiscoverySource)
    ? (v.source as DiscoverySource)
    : null;
  if (source === null) return null;
  return {
    source,
    started_at: str(v.started_at),
    duration_ms: num(v.duration_ms),
    // Go emits `endpoints_scanned` as a plain int, so 0 arrives rather than
    // being absent. 0 is a real answer here -- "this source was enabled and
    // nothing was attempted" -- and is kept, not turned into unknown.
    endpoints_scanned: num(v.endpoints_scanned),
    results: Array.isArray(v.results)
      ? v.results.map(parseProbeResult).filter((r): r is ProbeResult => r !== null)
      : [],
    refused: parseRefusal(v.refused),
    notes: Array.isArray(v.notes)
      ? v.notes.filter((n): n is string => typeof n === 'string' && n.length > 0)
      : [],
  };
}

function parseGpu(v: unknown): DetectedGpu | null {
  if (!isObject(v)) return null;
  const name = str(v.name);
  const error = str(v.error);
  // A detection that failed still has something to say. It arrives with an
  // empty name and a populated error, and dropping it would render as "the
  // backend reported no GPU" -- which is a different, quieter claim than
  // "detection ran and this is what went wrong".
  if (name === null && error === null) return null;
  const vram = num(v.vram_gb);
  // The producer now sends an explicit knownness. Require it: a payload from an
  // older backend that omits `vram_known` has, by definition, not been through
  // the code that stopped fabricating figures, so its number is not trusted.
  const vramKnown = v.vram_known === true;
  return {
    name: name ?? '',
    // Belt AND braces. The knownness governs; the `=== 0` check stays because
    // a producer that says known-and-zero is self-contradicting, and "0 GB"
    // printed as a fact is the P3-166 shape.
    vram_gb: !vramKnown || vram === null || vram === 0 ? null : vram,
    vram_known: vramKnown && vram !== null && vram !== 0,
    vram_source: str(v.vram_source),
    type: str(v.type),
    driver: str(v.driver),
    source: str(v.source),
    error,
  };
}

export function parseDiscoveryReport(v: unknown): DiscoveryReport | null {
  if (!isObject(v)) return null;
  const generatedAt = str(v.generated_at);
  if (generatedAt === null) return null;
  const gpus = Array.isArray(v.gpus)
    ? v.gpus.map(parseGpu).filter((g): g is DetectedGpu => g !== null)
    : null;
  return {
    // Strictly `=== true`, for the same reason `answered` is. A payload that
    // forgot to say whether it swept has not told us that it did.
    swept: v.swept === true,
    not_swept_reason: str(v.not_swept_reason),
    generated_at: generatedAt,
    gpus,
    sweeps: Array.isArray(v.sweeps)
      ? v.sweeps.map(parseSweep).filter((s): s is SweepResult => s !== null)
      : [],
    sources_skipped: Array.isArray(v.sources_skipped)
      ? v.sources_skipped
          .map((s): SkippedSource | null => {
            if (!isObject(s)) return null;
            const source = str(s.source);
            const reason = str(s.reason);
            if (source === null && reason === null) return null;
            return { source: source ?? '', reason: reason ?? '' };
          })
          .filter((s): s is SkippedSource => s !== null)
      : [],
    ports_probed: Array.isArray(v.ports_probed)
      ? v.ports_probed.filter((p): p is number => typeof p === 'number' && Number.isFinite(p))
      : [],
  };
}

// ---------------------------------------------------------------------------
// Conclusions. The only place "available" is decided.
// ---------------------------------------------------------------------------

export type EndpointVerdict =
  /** At least one model completed a round-trip. These, and only these, are offered. */
  | 'serving'
  /** It answered `/v1/models` and served none of them. The :8090 case. */
  | 'advertising-nothing-usable'
  /** It answered, but not with a model list. */
  | 'reachable-not-serving'
  /** Nothing answered. */
  | 'refused'
  /** The payload contradicted itself or arrived unreadable. Nothing is claimed. */
  | 'unknown';

/** Models that completed a round-trip. The ONLY models a caller may offer. */
export function answeredModels(result: ProbeResult): ProbedModel[] {
  return result.serving?.models.filter((m) => m.answered) ?? [];
}

/**
 * A model that was claimed and could not deliver, with everything known about
 * why. `probe_tokens` rides along because it is the one number that separates
 * "the budget was too small" from "the model is broken": at `max_tokens: 16`
 * two working models spent the whole budget thinking and returned empty. A
 * dead id that burned 256 tokens is a different problem from one that answered
 * a 502 in no tokens at all, and the ledger should not make them look the same.
 */
export interface UnusableModel {
  id: string;
  reason: string;
  probe_tokens: number | null;
  /** True when the probe was cancelled, so nothing was learned either way. */
  unchecked: boolean;
}

/**
 * Models the endpoint claimed and could not deliver.
 *
 * Two populations, deliberately merged: ids `/v1/models` listed that failed the
 * round-trip (`advertised_but_dead`), and ids that were probed and came back
 * `answered: false`. A producer may report the same failure either way; a user
 * asking "why isn't my model in the list" needs it named once, in one place.
 */
export function unusableModels(result: ProbeResult): UnusableModel[] {
  if (!result.serving) return [];
  const out: UnusableModel[] = result.serving.advertised_but_dead.map((d) => ({
    id: d.id,
    reason: d.reason,
    probe_tokens: null,
    unchecked: d.unchecked,
  }));
  const byId = new Map(out.map((d) => [d.id, d]));
  for (const m of result.serving.models) {
    if (m.answered) continue;
    const existing = byId.get(m.id);
    if (existing) {
      // Same failure reported twice, from both halves of `serving`. Merge the
      // token count in rather than emitting the id a second time.
      if (existing.probe_tokens === null) existing.probe_tokens = m.probe_tokens;
      continue;
    }
    // A model that ANSWERED the list but failed its own probe did produce a
    // result, so it is not 'unchecked' -- only a cancelled probe is.
    const entry: UnusableModel = { id: m.id, reason: '', probe_tokens: m.probe_tokens, unchecked: false };
    out.push(entry);
    byId.set(m.id, entry);
  }
  return out;
}

/** How many distinct ids the endpoint claimed to serve. */
export function advertisedCount(result: ProbeResult): number {
  if (!result.serving) return 0;
  const ids = new Set<string>();
  for (const m of result.serving.models) ids.add(m.id);
  for (const d of result.serving.advertised_but_dead) ids.add(d.id);
  return ids.size;
}

export function endpointVerdict(result: ProbeResult): EndpointVerdict {
  // The exactly-one rule is checked HERE and not only in `parseProbeResult`,
  // because a conclusion that depends on someone having sanitised the input
  // first is a conclusion that will one day be drawn from unsanitised input.
  // Ordering the branches without this check silently picks a winner: a row
  // carrying both `serving` and `refused` would read as refused purely because
  // `refused` is tested first.
  const branches = [result.serving, result.reachable_not_serving, result.refused];
  if (branches.filter((b) => b !== null).length !== 1) return 'unknown';

  if (result.refused) return 'refused';
  if (result.reachable_not_serving) return 'reachable-not-serving';
  if (!result.serving) return 'unknown';
  if (answeredModels(result).length > 0) return 'serving';
  return 'advertising-nothing-usable';
}

/**
 * The one reason string to print for an endpoint that advertised and served
 * nothing. :8090 returned `502 Backend unavailable` for all three ids, so the
 * line reads "3 advertised, 0 answered - 502 Backend unavailable".
 */
export function dominantFailureReason(result: ProbeResult): string | null {
  const dead = unusableModels(result).filter((d) => d.reason.length > 0);
  if (dead.length === 0) return null;
  const tally = new Map<string, number>();
  for (const d of dead) tally.set(d.reason, (tally.get(d.reason) ?? 0) + 1);
  let best: string | null = null;
  let bestN = 0;
  for (const [reason, n] of tally) {
    if (n > bestN) {
      best = reason;
      bestN = n;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Staleness. Section 2 rule 4: never present a stale answer as a live one.
// ---------------------------------------------------------------------------

/**
 * How long a probe result is treated as describing the present.
 *
 * Five minutes. A model can be unloaded, an SSH tunnel can drop and a laptop
 * can leave the tailnet inside that window, so this is not "when it expires" --
 * it is when the UI stops stating it without a qualifier. The timestamp is
 * printed either way.
 */
export const STALE_AFTER_MS = 5 * 60 * 1000;

export function probeAgeMs(result: ProbeResult, now: number): number | null {
  const t = Date.parse(result.probed_at);
  if (Number.isNaN(t)) return null;
  return now - t;
}

export function isStale(result: ProbeResult, now: number): boolean {
  const age = probeAgeMs(result, now);
  // An unparseable timestamp is NOT fresh. P3-188 shipped a fabricated
  // `last_check`; the lesson is that the absence of a time is not "now".
  if (age === null) return true;
  return age > STALE_AFTER_MS;
}

/**
 * Within a source, results are grouped by peer so section 3.3's
 * "Tailscale - rigrun-elite (4ms)" header can carry the machine and its
 * latency once instead of repeating them on four port lines.
 */
export function groupByPeer(results: ProbeResult[]): { peer: string | null; results: ProbeResult[] }[] {
  const order: (string | null)[] = [];
  const byPeer = new Map<string | null, ProbeResult[]>();
  for (const r of results) {
    if (!byPeer.has(r.peer)) {
      byPeer.set(r.peer, []);
      order.push(r.peer);
    }
    byPeer.get(r.peer)!.push(r);
  }
  return order.map((peer) => ({ peer, results: byPeer.get(peer)! }));
}
