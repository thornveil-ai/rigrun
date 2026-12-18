// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-541 — the one reader of `/health`'s `sandbox` block.
 *
 * WHAT WAS BROKEN
 * ---------------
 * P0-353 put a `sandbox` block on `/health`; P0-432 gave it an age; P0-409
 * filed the freshness risk. Three waves of work, and `grep sandbox` over the
 * renderer returned **three test fixtures and nothing else**. `SystemStatusCard`
 * had no row, the Capabilities tab's Code Execution section said nothing, and
 * the Ready step — the product's one consolidated degradation report — covered
 * three dependencies of eight.
 *
 * So on the default configuration of this product, which is a machine with no
 * Docker, the app said NOTHING about the fact that code execution would not be
 * contained. That is [[P3-494]]: the product measured the thing and threw the
 * measurement away before it reached a screen.
 *
 * WHY THIS IS A MODULE AND NOT THREE INLINE READS
 * -----------------------------------------------
 * Three surfaces must agree, and the history of this repo is that hand-written
 * projections in three places drift (P3-285, P0-280). More to the point, the
 * NULL case below is subtle enough that writing it three times is writing it
 * wrong twice.
 *
 * NO SENTENCES LIVE HERE. Every string is resolved by the calling component
 * through `t()`, because this is a `.ts` file and i18n-gate's `.ts` half fails
 * a new non-JSX file that carries user-facing prose — correctly, since a
 * sentence here would be one no locale file can reach.
 */

/**
 * The four statuses the Go handler publishes (`sandboxIsolationPosture`).
 *
 * `unknown` is not a gap in the list: it is what the server says when a
 * container backend is wired and this server has no CURRENT reading of whether
 * it is reachable (P0-432).
 */
export type SandboxStatus = 'ok' | 'unavailable' | 'not_configured' | 'unknown';

const SANDBOX_STATUSES: readonly string[] = ['ok', 'unavailable', 'not_configured', 'unknown'];

/**
 * `/health`'s `sandbox` block, as this renderer reads it.
 *
 * Deliberately re-declared rather than imported from the generated OpenAPI
 * types: those describe the server's snake_case wire shape, and this object
 * arrives in TWO spellings — the main-process sanitiser's camelCase projection
 * over IPC, and the server's raw snake_case in a browser. Both genuinely
 * arrive, which is the one circumstance where reading two names for one value
 * is correct rather than the P3-285 defect.
 */
export interface SandboxHealth {
  status: SandboxStatus;
  /**
   * Whether an execution would be contained, AS OF `measuredAgeSeconds` AGO.
   *
   * `undefined` is a real and load-bearing answer: the server sends an
   * explicit `null` when it has no current reading, and a backend predating
   * the field sends nothing. Neither is `false`. See `sandboxTone`.
   */
  isolated?: boolean;
  /** The operator policy for what still runs when isolation is unavailable. */
  hostExecution?: string;
  hostExecutionSource?: string;
  /** How old the reading is. Undefined when there is no reading to be the age of. */
  measuredAgeSeconds?: number;
  /** The server's own words for a non-ok status. Never a third party's stderr. */
  reason?: string;
  /**
   * Whether code has actually RUN in a container on this machine, as opposed to
   * whether the container engine answered a version query.
   *
   * FINISH.md P0-1631 / P0-1641. Every field above this one describes the
   * DEPENDENCY, and this file's own `sandboxTone` was turning one of them into
   * a green-ticked SECURITY claim about where the user's code runs — on a box
   * where no container could ever start, because the image the product names
   * was built by nothing and shipped by nothing.
   *
   * `undefined` is a real answer and means the backend did not send the block:
   * an older server, a truncating proxy. It is NOT "ready", and it is not
   * "unavailable" either.
   */
  codeExecution?: CodeExecutionReading;
}

/**
 * `/health`'s `sandbox.code_execution` block.
 *
 * `status` is the server's `sandbox.Capability.String()`. `unknown` is a real
 * third state — no round-trip has ever been observed, or the last one is too
 * old to describe the present — and is not a synonym for either of the others
 * (P3-297, P0-1500).
 */
export type CodeExecutionStatus = 'ready' | 'unavailable' | 'unknown';

const CODE_EXECUTION_STATUSES: readonly string[] = ['ready', 'unavailable', 'unknown'];

/**
 * The code-execution reading AFTER the IPC boundary.
 *
 * Deliberately not named for the generated `openapi.yaml` schema it comes
 * from. That schema is the WIRE shape (`observed_age_seconds`); this is
 * what the renderer receives once `parseSandbox` camelCases it. Two
 * different objects sharing one name is [[P0-1012]] exactly -- fourteen
 * hand-written types carrying a generated name, where which one a module
 * gets depends on what it imported. This was the fifteenth, added by
 * wave 61, and rule 3 of second-front-door-gate caught it because that
 * ratchet may only shrink.
 */
export interface CodeExecutionReading {
  status: CodeExecutionStatus;
  /**
   * How long ago a container last ran code. Undefined when none ever has,
   * which is DIFFERENT from a long time ago and must stay so.
   */
  observedAgeSeconds?: number;
  /** The image the server would run code in. */
  image?: string;
  /** True while the server is building that image — once per machine, ~91 s. */
  preparing?: boolean;
  preparingForSeconds?: number;
  /** The server's own words. Never a third party's stderr, never homework. */
  reason?: string;
}

/** Narrow to a string, or undefined. A number is not a status. */
function str(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined;
}

/** Narrow to a finite number, or undefined. `'12'` is not 12. */
function num(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/** Narrow to a boolean, or undefined. `null` is NOT false, and neither is `'false'`. */
function bool(raw: unknown): boolean | undefined {
  return typeof raw === 'boolean' ? raw : undefined;
}

/**
 * Read the `sandbox` block off a `/health` body, in either transport's
 * spelling, or return null.
 *
 * `status` gates the object the way `state` gates `parseChatBackendHealth`: it
 * is enumerated and it is the thing the server actually measured, so an object
 * carrying a status this build has never heard of tells us nothing we may
 * repeat.
 *
 * NULL IS NOT "NOT ISOLATED". It means this backend said nothing this build
 * recognises — an older server, an unreachable one, a truncating proxy. The
 * caller renders that as not-known.
 */
export function parseSandboxHealth(raw: unknown): SandboxHealth | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const status = str(o.status);
  if (!status || !SANDBOX_STATUSES.includes(status)) return null;
  return {
    status: status as SandboxStatus,
    isolated: bool(o.isolated),
    hostExecution: str(o.hostExecution) ?? str(o.host_execution),
    hostExecutionSource: str(o.hostExecutionSource) ?? str(o.host_execution_source),
    measuredAgeSeconds: num(o.measuredAgeSeconds) ?? num(o.measured_age_seconds),
    reason: str(o.reason),
    codeExecution: parseCodeExecution(o.codeExecution ?? o.code_execution),
  };
}

/**
 * Read the `code_execution` sub-block, in either transport's spelling.
 *
 * Returns undefined — not a fabricated 'unknown' object — when the block is
 * absent or carries a status this build does not recognise. The difference
 * matters to `sandboxTone`: a server that did not send the block and a server
 * that sent `unknown` are both "not ready", but only the second one has said
 * anything, and a renderer that invents the first into the second is doing the
 * P0-352 thing of turning an absent key into a fact.
 */
function parseCodeExecution(raw: unknown): CodeExecutionReading | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const status = str(o.status);
  if (!status || !CODE_EXECUTION_STATUSES.includes(status)) return undefined;
  return {
    status: status as CodeExecutionStatus,
    observedAgeSeconds: num(o.observedAgeSeconds) ?? num(o.observed_age_seconds),
    image: str(o.image),
    preparing: bool(o.preparing),
    preparingForSeconds: num(o.preparingForSeconds) ?? num(o.preparing_for_seconds),
    reason: str(o.reason),
  };
}

/**
 * The three things a surface may SAY about isolation.
 *
 *   'isolated' — the server says an execution would be contained, as of a
 *                measurement taken `measuredAgeSeconds` ago. It is a
 *                PREDICTION about a run that has not happened, which is why
 *                every sentence built on it carries the age. The report of
 *                where a run actually went is the per-execution `isolation`
 *                field, rendered by codegen-message-block.tsx (P0-540), and
 *                that one is authoritative.
 *   'host'      — the server says it would NOT be contained. A claim, and a
 *                legitimate degradation: a Docker-less machine is the default
 *                configuration of this product. Saying so is the job; blaming
 *                the user's machine for it is not.
 *   'unknown'   — nobody established either. Rendered as not known.
 *
 * THE WHOLE POINT OF THIS FUNCTION IS THAT IT IS NOT `!!s?.isolated`.
 *
 * `isolated` is `boolean | null | undefined` and a falsy check collapses two
 * of those three into "not isolated". That is the `?? false` mistake Wave 53
 * deleted from the composer, and this is the more consequential place to
 * repeat it: a user who believes their code was sandboxed will paste code they
 * otherwise would not.
 */
export type SandboxTone = 'isolated' | 'host' | 'unknown';

export function sandboxTone(s: SandboxHealth | null | undefined): SandboxTone {
  if (!s) return 'unknown';

  // THE DEGRADED HALF IS UNTOUCHED AND THAT IS DELIBERATE.
  //
  // FINISH.md P0-1641's surprise is that the DEGRADED path told the truth and
  // the HAPPY path lied: with a bogus DOCKER_HOST this product correctly said
  // "the container engine this server would use is not responding", while with
  // a healthy engine it said "Isolated in a container" on a box where no
  // container could ever start. Fixing the second half by weakening the first
  // would trade one wrong sentence for another, so `isolated === false` still
  // means host, immediately, before anything below is consulted.
  if (s.isolated === false) return 'host';

  // 'isolated' NOW REQUIRES AN OBSERVATION, NOT A DEPENDENCY.
  //
  // `isolated` is a probe of `docker version`. It was published here as a
  // green-ticked security claim about where the user's code runs, in two
  // surfaces (system-status-card.tsx and settings-capabilities-tab.tsx), and
  // it was false on every machine on earth for as long as rigrun-sandbox:latest
  // existed on none of them (P0-1631).
  //
  // A missing `codeExecution` block resolves to 'unknown' rather than
  // 'isolated'. That is a real behaviour change against a backend older than
  // this field, and it is the correct direction: such a renderer genuinely
  // cannot tell, and "cannot tell" is not a tick.
  if (s.isolated === true && s.codeExecution?.status === 'ready') return 'isolated';
  return 'unknown';
}

/**
 * Whether the server is BUILDING the container it runs code in.
 *
 * P0-1631 chose to ship the 1.9 KB recipe rather than the 1.35 GB image, so on
 * exactly one launch per machine there is a ~91 s window in which code
 * execution is genuinely unavailable and genuinely about to work. That is not
 * the same situation as a machine that cannot do it, and a product that cannot
 * tell them apart has to describe both as failure.
 *
 * It is a separate predicate rather than a fourth `SandboxTone` on purpose:
 * widening that union would make every existing consumer's switch wrong, which
 * is the mistake WAVES.md records against inventing a status for a fact.
 */
export function sandboxIsPreparing(s: SandboxHealth | null | undefined): boolean {
  return s?.codeExecution?.preparing === true;
}

/**
 * The age to quote beside an 'isolated' claim.
 *
 * It is the age of the OBSERVATION (a container actually ran code), not of the
 * engine probe. Quoting `measuredAgeSeconds` beside "Isolated in a container"
 * was part of what made that sentence believable: a fresh number attached to a
 * claim the number was not about. A fresher wrong answer is a more believable
 * wrong answer (P0-432's own words).
 */
export function sandboxObservedAgeSeconds(
  s: SandboxHealth | null | undefined
): number | undefined {
  return s?.codeExecution?.observedAgeSeconds;
}

/**
 * The sentence to show when the posture is not 'isolated'.
 *
 * The code-execution reason wins when there is one, because it is the specific
 * thing ("RigRun is preparing the container it runs code in") and the sandbox
 * reason is the general one. Both are written by the server, in the product's
 * words, naming no terminal and no website (P0-194, P0-1624), so they are
 * rendered verbatim rather than paraphrased.
 */
export function sandboxReason(s: SandboxHealth | null | undefined): string | undefined {
  return s?.codeExecution?.reason || s?.reason || undefined;
}

/**
 * Whether this posture is worth a green tick.
 *
 * Only 'isolated' is, and 'unknown' deliberately is not — an unmeasured value
 * rendered as healthy is the P3-22 defect, and here it would be the reassuring
 * direction of a security statement.
 */
export function sandboxIsGood(s: SandboxHealth | null | undefined): boolean {
  return sandboxTone(s) === 'isolated';
}
