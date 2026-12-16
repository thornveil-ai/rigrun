// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { ipcMain } from 'electron';
import log from 'electron-log';
import { getBackendBaseUrl } from '../constants';
import { assertTrustedSender } from './security';
import { pinnedFetch } from '../net-fetch';

/** The memory states GET /health documents. Anything else is 'unknown'. */
type MemoryStatus = 'ok' | 'unavailable' | 'not_configured' | 'unknown';

/**
 * Narrow the server's `memory_status` to the states it documents.
 *
 * Deliberately NOT defaulted to 'ok'. A backend that predates the field omits
 * it, and an omitted field is not evidence of health — defaulting an unmeasured
 * subsystem to healthy is the P3-22 defect pointed the other way. Mirrors
 * `parseMemoryStatus` in apps/desktop/src/hooks/use-backend-status.ts; the two
 * must agree, because the renderer sees whichever of them ran.
 */
function parseMemoryStatus(raw: unknown): MemoryStatus {
  return raw === 'ok' || raw === 'unavailable' || raw === 'not_configured'
    ? raw
    : 'unknown';
}

/** The whisper sub-object GET /health emits, or absent when unconfigured. */
type WhisperHealth = { status: string; model?: string; mode?: string; reason?: string };

/** The sandbox sub-object GET /health emits (P0-353). */
type SandboxHealth = {
  status: 'ok' | 'unavailable' | 'not_configured' | 'unknown';
  isolated?: boolean;
  hostExecution?: string;
  hostExecutionSource?: string;
  measuredAgeSeconds?: number;
  reason?: string;
  /**
   * Wave 70. The container sweep reporting on ITSELF: how long since it last
   * ran, and how many containers it could not attribute to a caller. Both are
   * documented in openapi.yaml and were dropped by the sanitiser, so the
   * measurement existed on the wire and nothing could show it.
   */
  lastSweepAgeSeconds?: number;
  unattributableContainers?: number;
  /**
   * P0-1631/P0-1641. Whether a code-execution ROUND-TRIP has been observed,
   * which is a different question from whether the engine answered.
   * `unknown` is a real third state, not an absence (P0-1500).
   */
  codeExecution?: {
    status: 'ready' | 'unavailable' | 'unknown';
    observedAgeSeconds?: number;
    image?: string;
    preparing?: boolean;
    preparingForSeconds?: number;
    reason?: string;
  };
};

/** The rolling-alias sub-object GET /health emits (P3-82). */
type RollingAliasHealth = { port?: string; bound: boolean; reason?: string };

/** Narrow to a string, or undefined. Never coerce -- a number is not a status. */
function str(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined;
}

/** Narrow to a finite number, or undefined. `'1523'` is not 1523. */
function num(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/** Narrow to a boolean, or undefined. `'true'` is not true. */
function bool(raw: unknown): boolean | undefined {
  return typeof raw === 'boolean' ? raw : undefined;
}

/**
 * Narrow `whisper` to the shape voice-service.ts reads.
 *
 * ABSENT STAYS ABSENT. WhisperHealth is a Go pointer with `omitempty`, so the
 * server omits it precisely when transcription is not configured -- an omitted
 * key is a determinate NO, and it has to stay distinguishable from a health
 * request that could not be made at all (P3-16's whole failure mode: a
 * permanently-off feature and an unreachable backend producing the same
 * silent result).
 */
function parseWhisper(raw: unknown): WhisperHealth | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const status = str(o.status);
  if (status === undefined) return undefined;
  // `reason` is why a voice switch that is ON cannot run (P3-479). Dropping it
  // here would put the renderer back in the state this whole row is about:
  // "off" and "broken" arriving as the same silence, because the only field
  // that told them apart was the one the sanitiser did not carry.
  return { status, model: str(o.model), mode: str(o.mode), reason: str(o.reason) };
}

/**
 * Narrow `chat_backend` to the four states P0-174 defined.
 *
 * The Go server resolves its chat backend asynchronously: it probes the
 * configured address once, and when that does not answer it sweeps the machine
 * in the background. `ready` / `searching` / `adopted` / `none` are the four
 * things that can be true of that search, and only the server knows which.
 *
 * `state` is the whole point and is required by the schema, so an object
 * without a recognised one is dropped entirely rather than defaulted -- a chat
 * backend reported as `ready` when we do not know is the original P3-22 defect
 * wearing this row's name. `elapsed_ms` is required too but is only a number
 * for the UI to render, so a missing one degrades to undefined rather than
 * discarding a state we do have.
 */
const CHAT_BACKEND_STATES = ['ready', 'searching', 'adopted', 'none'] as const;
type ChatBackendState = (typeof CHAT_BACKEND_STATES)[number];

function parseChatBackend(
  raw: unknown,
): { state: ChatBackendState; elapsedMs?: number; baseUrl?: string; model?: string; modelRequested?: string; detail?: string }
  | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const state = str(o.state);
  if (!state || !(CHAT_BACKEND_STATES as readonly string[]).includes(state)) return undefined;
  return {
    state: state as ChatBackendState,
    elapsedMs: num(o.elapsed_ms),
    baseUrl: str(o.base_url),
    model: str(o.model),
    // FINISH.md P3-2706, wave 70. /health names the model IN USE and
    // publishes model_requested only when a substitution actually happened,
    // so the pair answers "what did I ask for and what am I getting". This
    // side dropped the second half, which leaves the answer unfalsifiable:
    // a substituted model is indistinguishable from the requested one.
    modelRequested: str(o.model_requested),
    // FINISH.md P0-185. `detail` is the only field on this object written FOR A
    // PERSON -- "no model server answered; still checking every 30s" -- and it
    // was the one field this function did not copy. The schema has carried it
    // since P0-174 and the Go handler has always emitted it; it died here, four
    // layers before the screen, which is why the chat surface could only say
    // "Request failed. Please try again.". Same shape as P3-77 and P3-277: a
    // projection that names fields by hand, where the field nobody thought to
    // name is the one a user would have read.
    //
    // The sanitiser test derives its key list from openapi.yaml's
    // HealthResponse PROPERTIES, which stop at `chat_backend` -- nested
    // properties are not walked, so nothing was ever going to catch this. The
    // case in backend-health-sanitiser.test.ts named for this row is the
    // assertion that does.
    detail: str(o.detail),
  };
}

/**
 * Narrow `sandbox` to the shape P0-353 defined.
 *
 * WHY THIS FIELD IS DIFFERENT FROM THE OTHERS HERE. Every other field on this
 * object describes whether a feature works. This one describes whether the
 * user's code ran inside a container or on their own machine, and a user who
 * believes execution is sandboxed will paste code they would not otherwise
 * run. Getting it wrong in the reassuring direction is a security consequence,
 * not a cosmetic one.
 *
 * `status` gates the object, the way `state` gates parseChatBackend: it is
 * enumerated, it is the thing the server actually measured, and an object
 * carrying an unrecognised one tells us nothing we may repeat.
 *
 * ISOLATED IS CARRIED, NEVER DERIVED. The schema defines it as `status ===
 * "ok"` restated, so computing it here would create a second source of truth
 * for one fact -- the precise mistake the note above about reading two names
 * for one value warns against. A backend that omits it leaves this undefined,
 * and undefined is not `false`: `false` asserts "your code was not isolated",
 * which is a claim about a machine we never measured.
 *
 * HOST_EXECUTION KEEPS ITS EMPTY STRING. The schema is explicit that EMPTY is a
 * third state -- the policy could not be resolved -- and that a caller must not
 * read it as permission in either direction. `str()` preserves '' because ''
 * is a string; do NOT "tidy" this with `|| undefined`, which would collapse
 * "unresolvable" into "absent" and hand the renderer a two-state answer to a
 * three-state question.
 *
 * KNOWN LIMIT, and it belongs on the screen this feeds rather than only here:
 * the server computes availability ONCE at process start and never re-pings
 * (52B's named risk on P0-353). A server started with Docker up and the daemon
 * then stopped keeps reporting `isolated: true` while execution silently falls
 * to the host. Nothing this function can do detects that -- it is a freshness
 * defect at the source -- but a renderer presenting `isolated` as a live fact
 * is presenting a start-up measurement as a current one.
 */
const SANDBOX_STATUSES = ['ok', 'unavailable', 'not_configured', 'unknown'] as const;

function parseSandbox(raw: unknown): SandboxHealth | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const status = str(o.status);
  if (!status || !(SANDBOX_STATUSES as readonly string[]).includes(status)) return undefined;
  return {
    status: status as SandboxHealth['status'],
    isolated: bool(o.isolated),
    hostExecution: str(o.host_execution),
    hostExecutionSource: str(o.host_execution_source),
    // Wave 70, the container sweep. Both of these are the sweep REPORTING
    // ON ITSELF -- how long since it last ran, and how many containers it
    // could not attribute to a caller. A sweep whose own liveness is
    // unobservable is the shape P3-2082 is about, and dropping them here
    // made the server-side measurement unreachable by anything that could
    // show it.
    lastSweepAgeSeconds: num(o.last_sweep_age_seconds),
    unattributableContainers: num(o.unattributable_containers),
    // 53B/P0-409. How old the reading is. The server measures container
    // availability lazily and does NOT re-ping on every poll, because
    // `docker info` costs ~760 ms with the daemon down and a synchronous
    // probe on a polled endpoint would be a worse defect than staleness.
    //
    // So `isolated` is a claim about a FUTURE execution taken at a KNOWN
    // moment, and no refresh interval can make it true -- the daemon can
    // stop between the poll and the run. Carrying the age is what lets a
    // renderer say "true when this server last looked" rather than "true".
    // Past the server-side horizon the status is "unknown" and `isolated`
    // arrives null, which bool() narrows to undefined. Undefined must NOT
    // render as "not isolated": that is the `?? false` mistake 53B deleted
    // from the composer, and this is a more consequential place to repeat it.
    measuredAgeSeconds: num(o.measured_age_seconds),
    reason: str(o.reason),
    // P0-1631/P0-1641. THE CAPABILITY, which is a different question from
    // `isolated` and must never be derived from it: `isolated` says a
    // container ENGINE answered, `code_execution.status` says a complete
    // round-trip was OBSERVED -- container created, script written, executed,
    // output returned. The engine answered on every machine this product has
    // ever run on while the image it names existed on none of them.
    //
    // This projection HAND-ENUMERATES its members, which is the defect this
    // file is named for (P3-285): the server grew the field, the parser did
    // not, and the reading died here silently -- `sandboxTone` requires
    // `codeExecution.status === "ready"`, so the capability could never be
    // reported working no matter what the server observed. Caught by the
    // sanitiser test only once its own walk was made recursive.
    codeExecution: parseCodeExecution(o.code_execution),
  };
}

const CODE_EXECUTION_STATUSES = ['ready', 'unavailable', 'unknown'] as const;

/**
 * Narrow `sandbox.code_execution`.
 *
 * An unrecognised status yields undefined rather than a default, for the same
 * reason `parseSandbox` refuses one: a value the renderer invented is
 * indistinguishable from one the server measured. `unknown` is a real state
 * here, not an absence -- it means no round-trip has been observed yet -- so it
 * is in the list and survives.
 */
function parseCodeExecution(raw: unknown): SandboxHealth['codeExecution'] {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const status = str(o.status);
  if (!status || !(CODE_EXECUTION_STATUSES as readonly string[]).includes(status)) {
    return undefined;
  }
  return {
    status: status as NonNullable<SandboxHealth['codeExecution']>['status'],
    observedAgeSeconds: num(o.observed_age_seconds),
    image: str(o.image),
    preparing: bool(o.preparing),
    preparingForSeconds: num(o.preparing_for_seconds),
    reason: str(o.reason),
  };
}

/**
 * Narrow `rolling_alias` to the shape P3-82 defined.
 *
 * A missing key yields undefined rather than `{ bound: false }`. `bound: false`
 * is an assertion -- "this process does not serve the alias port" -- and a
 * backend predating the field made no such assertion. Inventing one here would
 * let the renderer warn about a backend that was never asked, which is the
 * mirror image of the P3-22 defect this file already carries a fix for.
 */
function parseRollingAlias(raw: unknown): RollingAliasHealth | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const bound = bool(o.bound);
  if (bound === undefined) return undefined;
  return { port: str(o.port), bound, reason: str(o.reason) };
}

/**
 * Project the backend health response into the shape the renderer is typed for.
 *
 * WHAT THIS IS. A typed projection across the IPC boundary: snake_case
 * normalised to camelCase once, each value narrowed to a documented state or
 * dropped. Every field GET /health emits comes through.
 *
 * WHAT THIS IS NOT -- and the comment that used to sit here got this wrong.
 * It is not a confidentiality boundary. `features/chat/services/voice-service.ts`
 * reads the same `/health` straight over HTTP from the renderer via apiFetch
 * and receives the response intact, so nothing this function omits is actually
 * withheld from anyone. Treating it as a security control is what made it
 * dangerous: an allow-list on ONE of two paths to the same endpoint is not a
 * boundary, it is a filter that silently breaks whichever feature was added
 * last, on the packaged app only (`use-backend-status.ts` takes the IPC branch
 * whenever `'rigrun' in window`).
 *
 * FINISH.md P3-22 -> P3-47 -> P3-77, the same defect three times. P3-22 fixed
 * the Go handler, the OpenAPI schema, the generated types and the renderer,
 * and the memory badge was still green on a backend with no memory, because
 * this list named five fields. P3-47 added a sixth. P3-77 is the remaining
 * six: `cache_entries`, `cache_hit_rate`, `fips_mode`, `fips_available`,
 * `whisper` and `rolling_alias` -- of which `whisper` decides whether the
 * microphone button exists at all (P3-16) and `rolling_alias` is the field
 * P3-82 added so the desktop would STOP inferring backend identity from a port
 * probe. Both were live features that the packaged build could not see.
 *
 * WHAT STOPS A FOURTH ROUND. Not this comment. `backend-health-sanitiser.test.ts`
 * reads the HealthResponse property list out of go-server/openapi.yaml -- which
 * TestHealthSchemaMatchesTheHandler pins to the Go struct by reflection -- and
 * asserts this function returns a key for every one of them. Adding a field to
 * GET /health fails a Go test until openapi.yaml grows, then fails that test
 * until this function grows. The preload declaration in electron/preload/api.ts
 * is typed from the same list by hand and must be updated alongside.
 *
 * ABSENCE. New fields are `undefined` when the backend omits them, never 0 /
 * false / 'ok'. An unmeasured subsystem reported as a specific healthy-looking
 * value is the original P3-22 defect. The four original scalars keep their
 * long-standing 'unknown' / false defaults because the renderer is typed for
 * non-optional values there; that asymmetry is deliberate, not an oversight.
 */
function sanitizeHealthResponse(data: unknown): Record<string, unknown> {
  const raw: Record<string, unknown> =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};

  // Both spellings accepted for the original four only, which predate the
  // generated types and have shipped under camelCase in the wild. New fields
  // are snake_case, full stop -- reading two names for one value is how a
  // contract stops being one (see checkWhisperAvailable's note on the same).
  const ollamaStatus = raw.ollamaStatus ?? raw.ollama_status;
  const cloudStatus = raw.cloudStatus ?? raw.cloud_status;
  const cacheEnabled = raw.cacheEnabled ?? raw.cache_enabled;
  const memoryStatus = raw.memoryStatus ?? raw.memory_status;

  // FINISH.md P2-2523 / StartupDegradation. The sanitiser is an ALLOWLIST:
  // a field it does not name never reaches the renderer. Both of these were
  // added to /health and to openapi.yaml this wave and neither was added
  // here, so both were documented, on the wire, and unreachable.
  //
  // `boot_id` may legitimately be EMPTY -- the schema says so, for the case
  // where the system entropy source fails -- so an empty string is preserved
  // rather than dropped. "The server could not mint one" and "the server did
  // not send one" are different facts and only the first is survivable.
  const rawProcess = raw.process as Record<string, unknown> | undefined;
  const processIdentity =
    rawProcess && typeof rawProcess === 'object'
      ? {
          bootId: str(rawProcess.boot_id) ?? '',
          startedAt: str(rawProcess.started_at),
          uptimeSeconds: num(rawProcess.uptime_seconds),
        }
      : undefined;

  const rawDegraded = raw.degraded;
  const degraded = Array.isArray(rawDegraded)
    ? rawDegraded
        .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object')
        .map((d) => ({
          subsystem: str(d.subsystem),
          effect: str(d.effect),
          cause: str(d.cause),
        }))
    : undefined;

  return {
    status: str(raw.status) ?? 'unknown',
    version: str(raw.version) ?? 'unknown',
    airGapped: bool(raw.air_gapped),
    ollamaStatus: str(ollamaStatus) ?? 'unknown',
    cloudStatus: str(cloudStatus) ?? 'unknown',
    cacheEnabled: bool(cacheEnabled) ?? false,
    cacheEntries: num(raw.cache_entries),
    cacheHitRate: num(raw.cache_hit_rate),
    fipsMode: bool(raw.fips_mode),
    fipsAvailable: bool(raw.fips_available),
    memoryStatus: parseMemoryStatus(memoryStatus),
    whisper: parseWhisper(raw.whisper),
    sandbox: parseSandbox(raw.sandbox),
    rollingAlias: parseRollingAlias(raw.rolling_alias),
    chatBackend: parseChatBackend(raw.chat_backend),
    process: processIdentity,
    degraded,
  };
}

// Exported for electron/main/__tests__/backend-health-sanitiser.test.ts, which
// is the only test in the tree that crosses this boundary (P3-47). Not used by
// product code — registerBackendHandlers calls it directly.
export { sanitizeHealthResponse };

/**
 * How long the health probe waits before calling the backend unreachable.
 *
 * The same 5 s SHELL-H01 chose for the browser path and `backend:test-connection`
 * uses eleven lines further down. One number, named once: three probes to the
 * same endpoint disagreeing about how long to wait is how this row happened.
 */
const HEALTH_PROBE_TIMEOUT_MS = 5_000;

export function registerBackendHandlers(): void {
  ipcMain.handle('backend:health', async (event) => {
    assertTrustedSender(event);
    // FINISH.md P3-1880. SHELL-H01 armed a 5 s AbortController -- and passed
    // it only to the BROWSER-FALLBACK fetch in use-backend-status.ts. This,
    // the path a packaged build takes, had no signal and no timeout, so a
    // backend that accepts the connection and never answers stalled the poll
    // loop with no deadline. `backend:test-connection` fifty lines below does
    // exactly this, which is the evidence it was an oversight and not a
    // decision: two probes, same endpoint, same client, one bounded.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
    try {
      const response = await pinnedFetch(`${getBackendBaseUrl()}/health`, {
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await response.json()) as Record<string, unknown>;
      // Validate response shape before forwarding to renderer
      return sanitizeHealthResponse(data);
    } catch (err) {
      log.error('Backend health check failed:', err);
      // An unreachable backend told us nothing about memory, so say 'unknown'.
      // Omitting the key here would land on the renderer's `?? 'unknown'` by
      // luck rather than by decision, and the next refactor gets to re-learn
      // P3-47 from scratch.
      return {
        status: 'unreachable',
        version: 'unknown',
        ollamaStatus: 'unknown',
        cloudStatus: 'unknown',
        cacheEnabled: false,
        memoryStatus: 'unknown',
      };
    } finally {
      // Always: a probe that answered in 40 ms must not leave a 5 s timer
      // holding the event loop, and an abort after the answer is a wasted
      // signal on a controller nothing is listening to any more.
      clearTimeout(timer);
    }
  });

  // P3-307: 'backend:version' deleted with its bridge member. It fetched
  // /health -- NOT /v1/version, which is where min_desktop_version lives --
  // and projected `version` out of it, which 'backend:health' already returns
  // and features/sidebar/system-status-card.tsx already renders.

  // F-43: Removed backend:baseUrl handler - renderer should not know backend URL directly

  /**
   * Test an arbitrary backend URL from the main process. Bypasses renderer
   * CSP so users can verify a new URL BEFORE saving (or immediately after
   * saving without waiting for a page reload).
   */
  ipcMain.handle(
    'backend:testConnection',
    async (event, url: string, token?: string) => {
      assertTrustedSender(event);

      // Basic URL validation — only http(s) allowed
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return { ok: false, message: 'Invalid URL' };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, message: 'Only HTTP and HTTPS URLs are supported' };
      }

      const target = url.replace(/\/+$/, '');
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const resp = await pinnedFetch(`${target}/health`, {
          headers,
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (resp.ok) {
          const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
          const version = typeof data.version === 'string' ? data.version : null;
          return {
            ok: true,
            message: version ? `Connected (backend v${version})` : 'Connected',
          };
        }
        if (resp.status === 401) {
          return { ok: false, message: 'Authentication failed — check bearer token' };
        }
        return { ok: false, message: `Backend responded ${resp.status}` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Network error';
        return {
          ok: false,
          message: msg.includes('abort') ? 'Timed out after 5s' : msg,
        };
      }
    },
  );
}
