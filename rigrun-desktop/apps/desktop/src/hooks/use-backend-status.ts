// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

// SHELL-H01: Added AbortController with 5s timeout and exponential backoff.
// SHELL-H02: Backend URL extracted to shared constant (no more hardcoded URL).

import { useEffect, useState, useRef } from 'react';
import {
  setRollingMemoryHealth,
  setRollingAliasHealth,
  getRollingAliasPort,
  DEFAULT_BACKEND_URL,
  type RollingAliasHealth,
} from '@/lib/api';
import {
  publishBackendHealth,
  type ChatBackendHealth,
} from '@/features/chat/model-readiness';
import { parseSandboxHealth, type SandboxHealth } from '@/lib/sandbox-posture';

interface BackendStatus {
  connected: boolean;
  version: string;
  ollamaStatus: string;
  cloudStatus: string;
  cacheEnabled: boolean;
  /**
   * Reachability of the URL this client POSTs chat completions to, which in
   * the default config is the backend host with the port swapped to 8096.
   *
   * THIS IS NOT A MEMORY INDICATOR. It was named `rollingMemoryStatus` and
   * the sidebar rendered it as "Memory layer offline", which was wrong twice
   * over (FINISH.md P3-22): port 8096 is a compatibility ALIAS that binds the
   * same handler chain as 8787 and carries no memory behaviour of its own, so
   * the probe went red on a backend that was doing real embedding work and
   * would have gone green with memory fully disabled. Whether memory works is
   * reported by the server as `memoryStatus` below — read that instead.
   *
   * The probe is kept because it has a real and different job: getChatCompletionsBase()
   * in lib/api.ts fails open to the Go backend when this says 'unreachable',
   * so it must keep being measured. It is deliberately NOT surfaced as a user
   * status, because failing open means chat keeps working and there is
   * nothing for the user to act on.
   * - 'ok'          : last probe succeeded
   * - 'unreachable' : last probe failed (or was never reached)
   * - 'unknown'     : no separate chat-completions URL to probe
   */
  chatEndpointStatus: 'ok' | 'unreachable' | 'unknown';
  /**
   * Whether the SERVER says semantic memory processing is available —
   * context injection, /api/v1/memory/search, and post-chat write-back.
   * Read verbatim from GET /health `memory_status`, which the handler
   * derives from the same embeddingService+vectorStore predicate that
   * decides whether a search request 503s.
   *
   * 'unknown' is a real state and must not be rendered as healthy: it means
   * either the backend is unreachable, or it predates the `memory_status`
   * field and genuinely cannot tell us. Guessing here is what produced the
   * false alarm this field replaces.
   */
  memoryStatus: 'ok' | 'unavailable' | 'not_configured' | 'unknown';
  /**
   * FINISH.md P0-185. The four-state chat-backend search the Go server has
   * reported on /health since P0-174 (`ready` / `searching` / `adopted` /
   * `none`), and the sentence it wrote to go with it.
   *
   * It had NO reader anywhere in the renderer. The server distinguished "still
   * looking", "found one", and "looked everywhere and found nothing"; this hook
   * polled /health every 30 seconds, received all three, and dropped them on
   * the floor. The chat surface consequently had nothing better to say than
   * "Request failed. Please try again." while a Retry button offered the user a
   * button that could not work.
   *
   * `null` means the backend did not report it (older build, or unreachable) —
   * never that the search succeeded. Published to the module cache in
   * features/chat/model-readiness.ts on EVERY cycle, failures included, because
   * the chat error path needs an answer the moment a send fails and cannot wait
   * for the next poll.
   */
  chatBackend: ChatBackendHealth | null;
  /**
   * FINISH.md P0-541. Whether code submitted to this backend would be
   * contained, and how old that reading is.
   *
   * Reported by the Go server since P0-353 and aged since P0-432, and until
   * this field it had NO reader anywhere in the renderer — `grep sandbox` over
   * apps/desktop/src returned three test fixtures. On the default
   * configuration of this product, which is a machine with no Docker, the app
   * therefore said nothing at all about the fact that code execution would run
   * on the user's own machine.
   *
   * `null` means this backend reported nothing this build recognises. It is
   * NOT "not isolated" and must never render as one — see `sandboxTone`.
   */
  sandbox: SandboxHealth | null;
}

/**
 * Narrow /health's `chat_backend` from either transport.
 *
 * The IPC path hands over the sanitiser's camelCase projection; the browser
 * path hands over the server's raw snake_case. Both spellings are read here
 * because both genuinely arrive — unlike the two-spelling reads this file
 * warns about elsewhere, which accepted two names for ONE transport.
 *
 * A state this build does not recognise yields null. A chat backend reported as
 * healthy when nobody established that is the P3-22 defect with a new subject.
 */
function parseChatBackendHealth(raw: unknown): ChatBackendHealth | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const state = o.state;
  if (state !== 'ready' && state !== 'searching' && state !== 'adopted' && state !== 'none') {
    return null;
  }
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
  return {
    state,
    baseUrl: str(o.baseUrl) ?? str(o.base_url),
    model: str(o.model),
    elapsedMs: num(o.elapsedMs) ?? num(o.elapsed_ms),
    detail: str(o.detail),
  };
}

/**
 * Narrow /health's `rolling_alias` from either transport. FINISH.md P3-307.
 *
 * Same two-spelling rule as parseChatBackendHealth above: the IPC path hands
 * over the main-process sanitiser's camelCase projection, the browser path the
 * server's raw snake_case, and both genuinely arrive.
 *
 * A missing or unreadable `bound` yields null, NOT `{bound: false}`. `bound:
 * false` is the server asserting that it does not serve the alias port; a
 * backend predating P3-82 asserted nothing, and manufacturing the assertion
 * here would route chat away from a proxy that is working — the P3-22 defect
 * with the sign flipped. electron/main/ipc/backend.ts's parseRollingAlias
 * makes the identical choice on the other side of the boundary.
 */
function parseRollingAlias(raw: unknown): RollingAliasHealth | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.bound !== 'boolean') return null;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return { port: str(o.port), bound: o.bound, reason: str(o.reason) };
}

// ---------------------------------------------------------------------------
// SHELL-H02 + DC-04: Backend health URL.
// In Electron, health checks go through IPC (window.rigrun.backend.getHealth).
// In browser fallback mode, this URL is used for direct fetch.
// The URL is resolved from the preference store when available, falling back
// to the hardcoded default to match BACKEND_BASE_URL in constants.ts.
// ---------------------------------------------------------------------------
const DEFAULT_BACKEND_HEALTH_URL = '/health';

/** Resolve the health-check URL, preferring the configured backend_url. */
async function resolveHealthUrl(): Promise<string> {
  if (typeof window !== 'undefined' && 'rigrun' in window) {
    try {
      const stored = await window.rigrun.preferences.get('backend_url');
      if (stored) return `${stored}/health`;
    } catch {
      // Preference store unavailable — use default
    }
  }
  // Browser fallback: check localStorage
  if (typeof window !== 'undefined') {
    const stored = localStorage.getItem('rigrun_backend_url');
    if (stored) return `${stored}/health`;
  }
  return DEFAULT_BACKEND_HEALTH_URL;
}

// ---------------------------------------------------------------------------
// SHELL-H01: Timeout and backoff constants
// ---------------------------------------------------------------------------

/** Health check fetch timeout (5 seconds). */
const HEALTH_CHECK_TIMEOUT_MS = 5_000;

/** Normal polling interval when backend is reachable (30 seconds). */
const POLL_INTERVAL_MS = 30_000;

/** Maximum backoff interval between retries (30 seconds). */
const MAX_BACKOFF_MS = 30_000;

/** Initial backoff delay (1 second). */
const INITIAL_BACKOFF_MS = 1_000;

/**
 * Resolve the rolling-memory health URL by reading the configured
 * chat-completions base. When mode is 'off' we have no separate proxy to
 * probe, so we return null and the status falls through to 'unknown'.
 */
async function resolveRollingMemoryHealthUrl(): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  let mode: string | null = null;
  let customUrl: string | null = null;
  try {
    if ('rigrun' in window) {
      mode = await window.rigrun.preferences.get('rolling_memory_mode');
      customUrl = await window.rigrun.preferences.get('rolling_memory_url');
    } else {
      mode = localStorage.getItem('rigrun_rolling_memory_mode');
      customUrl = localStorage.getItem('rigrun_rolling_memory_url');
    }
  } catch {
    // Preference store unavailable (e.g. transient Electron IPC failure).
    // Skip THIS probe cycle rather than guessing: deriving a URL from
    // defaults here can probe the wrong host, publish a false
    // 'unreachable', and cause fail-open to reroute chat away from a
    // healthy proxy. The 30s poll retries naturally once IPC recovers.
    return null;
  }
  if (mode === 'off') return null;
  if (mode === 'custom' && customUrl && customUrl.trim()) {
    return `${customUrl.trim().replace(/\/+$/, '')}/health`;
  }
  // 'auto': mirror getChatCompletionsBase (api.ts) exactly. Remote
  // (funnel) mode never derives a :8096 URL — the funnel serves chat at
  // /desktop and exposes no separate proxy port, so probing one is
  // structurally guaranteed to fail and would pin a false offline banner.
  if (!('rigrun' in window) && localStorage.getItem('rigrun_backend_mode') === 'remote') {
    return null;
  }
  let backendUrl: string | null = null;
  try {
    if ('rigrun' in window) {
      backendUrl = await window.rigrun.preferences.get('backend_url');
    } else {
      backendUrl = localStorage.getItem('rigrun_backend_url');
    }
  } catch {
    // Same transient-failure posture as above: defer to the next poll.
    return null;
  }
  if (!backendUrl) {
    // Fresh install, nothing configured (2026-06-15 robustness fix: don't
    // leave rmStatus 'unknown' forever). Default to localhost ONLY in Electron,
    // where this process spawned the backend and therefore knows where it is.
    //
    // P0-61: the browser branch used to do the same thing for any loopback
    // origin, on the reasoning that a dev browser is served from the same
    // machine as the backend. That reasoning is the defect. A dev server can be
    // pointed at another backend with RIGRUN_SERVER_URL, and lib/api.ts now
    // routes every call through its proxy precisely so that setting is obeyed —
    // at which point deriving `localhost:8096` from a default nobody chose
    // probes a proxy belonging to a DIFFERENT instance and reports its health
    // as this one's. There is no same-origin path to a Rolling Memory proxy, so
    // the honest answer in the browser is "no separate proxy is known".
    // Configure one explicitly (Settings → Backend → Advanced) and the 'custom'
    // branch above probes it.
    if (!('rigrun' in window)) return null;
    // FINISH.md P0-205. The literal `http://localhost:8787` stood here, which
    // made this the FOURTH spelling of an address api.ts exports precisely so
    // there is one. The port is not fixed -- electron/main/backend-port.ts
    // moves the backend to 8800-8809 when 8787 is taken -- and a literal that
    // cannot follow it is the same defect the line below already fixed for the
    // alias port, one level up in the URL. Reading the exported constant does
    // not by itself make this follow a moved backend (nothing can, when no
    // preference was written), but it collapses the literal to the one site
    // that is allowed to hold it, so a move updates every derivation at once.
    backendUrl = DEFAULT_BACKEND_URL;
  }
  try {
    const u = new URL(backendUrl);
    // P3-307. The alias port the SERVER reported on this same /health body,
    // falling back to the derived default only when it reported none. The
    // literal '8096' that used to sit here could not follow
    // RIGRUN_ROLLING_MEMORY_PORT, so on any machine whose 8096 was already
    // taken — the exact machine an operator had to move it on — this probe
    // reported the alias down while the alias was up somewhere else.
    u.port = String(getRollingAliasPort());
    return `${u.toString().replace(/\/+$/, '')}/health`;
  } catch {
    return null;
  }
}

/**
 * Narrow GET /health `memory_status` to the states the server documents.
 *
 * Anything else — a missing key (backend predates the field), a null, or a
 * value from some future build we do not understand — is 'unknown'. It is
 * deliberately not defaulted to 'ok': the defect this replaces (P3-22) was a
 * memory indicator that reported a state it had not measured, and defaulting
 * an unmeasured field to healthy is the same mistake pointed the other way.
 */
function parseMemoryStatus(raw: unknown): BackendStatus['memoryStatus'] {
  return raw === 'ok' || raw === 'unavailable' || raw === 'not_configured'
    ? raw
    : 'unknown';
}

export function useBackendStatus() {
  const [status, setStatus] = useState<BackendStatus>({
    connected: false,
    version: 'unknown',
    ollamaStatus: 'unknown',
    cloudStatus: 'unknown',
    cacheEnabled: false,
    chatEndpointStatus: 'unknown',
    memoryStatus: 'unknown',
    chatBackend: null,
    sandbox: null,
  });
  const [loading, setLoading] = useState(true);

  // Track consecutive failures for exponential backoff
  const failureCountRef = useRef(0);
  const timeoutIdRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let mounted = true;
    // SHELL-H01: AbortController for cleanup
    let abortController: AbortController | null = null;
    // Re-entrancy guard (dumb-user C1 follow-up): forceCheck aborts an
    // in-flight check() and synchronously starts a new one. The aborted run's
    // finally block would otherwise fire AFTER the new run started, nulling
    // the new run's shared abortController (disabling its timeout-abort and
    // unmount cleanup) and scheduling an extra setTimeout(check) — forking a
    // duplicate poll loop on every focus event that lands mid-probe. Each run
    // captures a generation token; only the newest run may touch shared state.
    let generation = 0;

    /**
     * Calculate the next poll delay using exponential backoff on failure.
     * On success, resets to the normal POLL_INTERVAL_MS.
     */
    function getNextDelay(succeeded: boolean): number {
      if (succeeded) {
        failureCountRef.current = 0;
        return POLL_INTERVAL_MS;
      }
      // Exponential backoff: 1s, 2s, 4s, 8s, ... capped at MAX_BACKOFF_MS
      const backoff = Math.min(
        INITIAL_BACKOFF_MS * Math.pow(2, failureCountRef.current),
        MAX_BACKOFF_MS,
      );
      failureCountRef.current++;
      return backoff;
    }

    async function check() {
      const myGen = ++generation;
      // SHELL-H01: Create a fresh AbortController for each check
      const controller = new AbortController();
      abortController = controller;
      const timeoutId = setTimeout(() => {
        controller.abort();
      }, HEALTH_CHECK_TIMEOUT_MS);

      let succeeded = false;

      try {
        let data: Record<string, unknown> | undefined;

        if (typeof window !== 'undefined' && 'rigrun' in window) {
          // Electron IPC path — the main process handles the fetch
          data = await window.rigrun!.backend.getHealth();
        } else {
          // SHELL-H02 + DC-04: Resolve URL from preferences, then fetch
          // SHELL-H01: Pass AbortController signal for timeout
          const healthUrl = await resolveHealthUrl();
          const res = await fetch(healthUrl, {
            signal: controller.signal,
          });
          data = await res.json();
        }

        // Polish wave 4: probe rolling-memory independently. The Go backend
        // doesn't know whether its sibling proxy is up because chat goes
        // direct from browser to proxy in custom/auto mode. We do this in
        // parallel with the backend probe and merge into the same state
        // update so the sidebar reflects both at once.
        //
        // P3-307. Read `rolling_alias` FIRST, and publish it before anything
        // resolves an alias URL — resolveRollingMemoryHealthUrl() and
        // getChatCompletionsBase() both ask lib/api.ts for the port, so the
        // server's answer has to be in place before either of them runs.
        // Publishing `null` when the backend said nothing is deliberate: a
        // stale claim from a previous cycle is exactly the "infer identity from
        // something other than this backend" defect this field exists to end.
        const alias = parseRollingAlias(
          (data?.rollingAlias as unknown) ?? (data?.rolling_alias as unknown),
        );
        setRollingAliasHealth(alias);

        let rmStatus: 'ok' | 'unreachable' | 'unknown' = 'unknown';
        if (alias && alias.bound === false) {
          // The server positively disowned the alias listener. DO NOT PROBE.
          // A probe here does not fail — that is the danger. Something else is
          // holding that port, it answers, and a green probe would route the
          // conversation into it. internal/server/server.go logs the same fact
          // from the bind failure: "a client that probes it may reach a
          // different backend". 'unreachable' is the honest verdict for THIS
          // backend's alias, and it is the value getChatCompletionsBase()
          // already fails open on, so chat lands on the backend we did
          // establish and RollingMemoryDegradedBanner tells the user context
          // is limited to this turn.
          rmStatus = 'unreachable';
        } else {
          try {
            const rmHealthUrl = await resolveRollingMemoryHealthUrl();
            if (rmHealthUrl) {
              const rmController = new AbortController();
              const rmTimeout = setTimeout(
                () => rmController.abort(),
                HEALTH_CHECK_TIMEOUT_MS,
              );
              try {
                const rmRes = await fetch(rmHealthUrl, { signal: rmController.signal });
                rmStatus = rmRes.ok ? 'ok' : 'unreachable';
              } catch {
                rmStatus = 'unreachable';
              } finally {
                clearTimeout(rmTimeout);
              }
            }
          } catch {
            rmStatus = 'unknown';
          }
        }

        // Stale runs (superseded by forceCheck) must not publish results.
        //
        // FINISH.md P3-1880: this used to read 'the Electron IPC path has no
        // abort signal', which was true and is the row that closed it -- the
        // main process now arms its own 5 s deadline in ipc/backend.ts. The
        // generation check still stands and is NOT made redundant by that:
        // `ipcRenderer.invoke` has no cancellation of its own, so a superseded
        // run can still resolve here with data older than the new run's. A
        // deadline bounds how long a probe takes; it does not make a reply the
        // current answer.
        if (mounted && data && myGen === generation) {
          const chatBackend = parseChatBackendHealth(
            (data.chatBackend as unknown) ?? (data.chat_backend as unknown),
          );
          // P0-185. Published BEFORE setStatus so the plain-function chat error
          // path sees it even on a cycle where React bails out of the render.
          publishBackendHealth(data.status !== 'unreachable', chatBackend);
          setStatus({
            connected: data.status !== 'unreachable',
            version: (data.version as string) ?? 'unknown',
            ollamaStatus:
              (data.ollamaStatus as string) ?? (data.ollama_status as string) ?? 'unknown',
            cloudStatus:
              (data.cloudStatus as string) ?? (data.cloud_status as string) ?? 'unknown',
            cacheEnabled:
              (data.cacheEnabled as boolean) ?? (data.cache_enabled as boolean) ?? false,
            chatEndpointStatus: rmStatus,
            // Whatever the server said, or 'unknown' when it said nothing we
            // recognise. A backend predating memory_status omits the key, and
            // an omitted key is not evidence of health.
            memoryStatus: parseMemoryStatus(
              (data.memoryStatus as unknown) ?? (data.memory_status as unknown),
            ),
            chatBackend,
            // P0-541. Both spellings, because both genuinely arrive: the IPC
            // path hands over the main-process sanitiser's camelCase
            // projection and the browser path the server's raw snake_case.
            // `parseSandboxHealth` yields null for anything it cannot vouch
            // for, and null renders as "not known" — never as "not isolated".
            sandbox: parseSandboxHealth(data.sandbox),
          });
          // Robustness pass: mirror rolling-memory health into the api.ts
          // module-level cache so getChatCompletionsBase() can fail-open to
          // the Go backend when the proxy is down. This bridges the React
          // state into the plain-function chat router.
          setRollingMemoryHealth(rmStatus);
          succeeded = true;
        }
      } catch {
        if (mounted && myGen === generation) {
          // memoryStatus is the SERVER's answer, so losing the server means
          // losing the answer. Leaving the last-known value here would keep
          // rendering "memory ok" off a backend we can no longer reach.
          // P0-185: the search is the SERVER's state too, so losing the server
          // loses the answer. Keeping the last one would let chat tell a user
          // "a model server is connected" off a backend we can no longer reach.
          // P3-307: the alias claim is the SERVER's too. Holding the last one
          // across an outage is how a `bound: true` from before a restart
          // keeps chat pointed at a port this backend no longer owns — the
          // same reasoning as the two fields above, applied to the field that
          // decides WHERE the conversation is POSTed rather than what a badge
          // says.
          setRollingAliasHealth(null);
          publishBackendHealth(false, null);
          setStatus((prev) => ({
            ...prev,
            connected: false,
            memoryStatus: 'unknown',
            chatBackend: null,
            // P0-541: the isolation posture is the SERVER's answer, so losing
            // the server loses the answer. Keeping the last one would let this
            // card go on saying "isolated" about a backend it can no longer
            // reach — the same reasoning as the three fields above, applied to
            // the field where being wrong in the reassuring direction has a
            // security consequence rather than a cosmetic one.
            sandbox: null,
          }));
        }
      } finally {
        clearTimeout(timeoutId);
        // Only the current generation may clear the shared controller and
        // schedule the next poll; an aborted predecessor doing this would
        // orphan/duplicate the poll chain (see guard comment above).
        if (myGen === generation) {
          abortController = null;
          if (mounted) {
            setLoading(false);
            // Schedule next check with appropriate delay
            const delay = getNextDelay(succeeded);
            timeoutIdRef.current = setTimeout(check, delay);
          }
        }
      }
    }

    check();

    // DUMB-USER C1: Force-probe on tab focus and browser online events.
    // Without this, after a backend restart the user has to wait up to
    // MAX_BACKOFF_MS (~30s) to see the "unreachable" pill clear. Refocusing
    // the window or coming back online is a strong signal that something
    // changed — re-check immediately.
    const forceCheck = () => {
      if (!mounted) return;
      failureCountRef.current = 0;
      if (timeoutIdRef.current !== null) {
        clearTimeout(timeoutIdRef.current);
        timeoutIdRef.current = null;
      }
      // Abort any in-flight check so the new one starts cleanly.
      abortController?.abort();
      check();
    };
    window.addEventListener('focus', forceCheck);
    window.addEventListener('online', forceCheck);

    // SHELL-H01: Cleanup — abort in-flight request and cancel scheduled poll
    return () => {
      mounted = false;
      abortController?.abort();
      window.removeEventListener('focus', forceCheck);
      window.removeEventListener('online', forceCheck);
      if (timeoutIdRef.current !== null) {
        clearTimeout(timeoutIdRef.current);
        timeoutIdRef.current = null;
      }
    };
  }, []);

  return { ...status, loading };
}
