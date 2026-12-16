// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Shared authenticated fetch utility
//
// All API calls MUST use this module to ensure auth headers are always present.
// This eliminates duplicated apiFetch helpers across stores and services, and
// ensures every request carries the Authorization header.
//
// Findings addressed: F-01 through F-13 (V1 Security Audit)
// W6 fixes: NET-F01 (error sanitization + internal logging), NET-F03 (timeouts),
//           NET-F04 (retry with backoff), NET-F05 (401 auto-refresh)
// ---------------------------------------------------------------------------

// FINISH.md P3-206. The ONLY static import in this module, and it is here to
// delete a duplicate: `isRetryableStatus` was implemented in this file AND in
// packages/network/src/retry.ts, with different answers for 501. The retry
// policy decides how long a failing egress is re-attempted; it gets one home.
// `@rigrun/network` does not import this module, so there is no cycle.
import { DEFAULT_RETRY_CONFIG, isRetryableStatus as isRetryableHttpStatus } from '@rigrun/network';

// ---------------------------------------------------------------------------
// Dynamic API base URL
//
// In Electron the renderer loads from app:// or a local dev server, so
// relative fetch paths like "/api/v1/…" won't reach the Go backend. We detect
// the Electron environment via the preload-exposed window.rigrun and route
// requests directly to the Go backend, whose address the main process keeps in
// the encrypted preference store (seeded from RIGRUN_SERVER_URL — see
// electron/main/ipc/preferences.ts).
//
// Chat engine routes live under /api/v1/… (e.g. /api/v1/conversations).
// Chat completions (streaming) live under /v1/chat/completions.
// In browser / Next.js dev mode, rewrites proxy both prefixes to the backend.
//
// ---------------------------------------------------------------------------
// FINISH.md P0-61 — WHY THE BROWSER PATH IS RELATIVE AND HAS NO DEFAULT
// ---------------------------------------------------------------------------
//
// This file used to answer `http://localhost:8787` in the browser when nothing
// was configured, and every caller below turns that answer into an ABSOLUTE
// URL. An absolute URL does not pass through next.config.mjs's rewrites, so the
// one mechanism that exists for pointing a dev UI somewhere else —
// RIGRUN_SERVER_URL — was read by the dev server, applied to its proxy, and
// then bypassed entirely by the client it was serving.
//
// The consequence was not a broken page. Wave 26B started a backend on :8799,
// pointed its dev server at it, and got a working UI showing JESSE'S
// conversations, because :8787 is his production backend; its test message was
// written into his store. Two RigRun instances on one machine silently shared
// one data directory, and nothing on screen said so.
//
// So in the browser there is no default backend address at all. The API base is
// SAME-ORIGIN and relative, which means the dev server's own rewrites decide
// where it goes — the proxy is authoritative, which is the only arrangement in
// which configuring the proxy is meaningful.
//
// AND THERE IS NO FALLBACK. If the configured backend is down, requests fail
// against the proxy. They are never retried against :8787. A "helpful" fallback
// to the default is precisely the behaviour that caused the contamination: it
// turns a misconfigured or dead backend into a silent connection to somebody
// else's data. A dev server pointed at :8799 reaches :8799 or it reaches
// nothing. apps/desktop/e2e/backend-isolation.spec.ts holds that line.
//
// An EXPLICIT `rigrun_backend_url` in localStorage still wins, and still
// produces absolute URLs. That is configuration a person performed (Settings →
// Backend, or an e2e helper pinning a stub origin), not an assumption this file
// made on their behalf, and it is how the static-export QA pass reaches a
// backend when there is no proxy in front of it at all.
//
// ---------------------------------------------------------------------------
// FINISH.md P0-106 / P3-144 — THAT PREMISE WAS FALSE, AND THE DEFECT CAME BACK
// ---------------------------------------------------------------------------
//
// "Configuration a person performed" is an assumption about a DIFFERENT file,
// and it did not hold. src/app/onboarding.tsx pre-filled its backend field with
// `http://localhost:8787` and wrote it to the preference store unconditionally
// — in every mode, including "Run everything on this computer", where the field
// is not even on screen. Completing the wizard therefore stored an explicit
// override that nobody typed, and this file, keeping its side of the bargain,
// dutifully emitted absolute URLs from it.
//
// Two audit agents reproduced it independently on real machines, from different
// starting points. One, on a dev server pointed at another port, had its own
// interceptor catch 46 requests aimed at :8787 including
// `GET /api/v1/conversations?limit=50`. The other RENDERED the developer's real
// project list before it pinned the key. Absent those blocks, a dev browser was
// reading — and one send away from writing — someone else's data.
//
// The repair is at the writer: onboarding stores `backend_url` only when the
// value came from a keyboard, and DELETES it when the field is blank, so
// absence is reachable again. This file keeps one narrow guard for profiles
// already poisoned by the old wizard — see readBrowserBackendOverride below —
// because a fix that only helps fresh installs does not help the machines the
// defect was found on.
// ---------------------------------------------------------------------------

/**
 * Default backend URL for ELECTRON ONLY, where there is no proxy in front of
 * the renderer and the packaged app's own backend really does listen here.
 *
 * It is deliberately unreachable from the browser path. See the P0-61 note
 * above: this constant leaking into browser mode is the entire defect.
 */
export const DEFAULT_BACKEND_URL = 'http://localhost:8787';

// FINISH.md P3-316(3): EXPORTED, so it is the renderer's one literal for this
// address. The Backend settings tab used to spell `localhost:8787` three more
// times — in the Local-mode radio's description, in the URL placeholder, and in
// the default it writes when you pick Local — which meant the panel asserted a
// port while the app was serving on another one. The port is not fixed:
// electron/main/backend-port.ts moves to 8800-8809 when 8787 is taken and
// electron/main/index.ts rewrites the `backend_url` preference to match, so the
// panel reads that preference and only falls back to this constant when no
// backend has been resolved yet. Same defect P0-189 removed from the Go server,
// surviving in copy.

/**
 * The browser's backend base: same origin, so every path stays relative and the
 * dev server's rewrites route it. Empty string rather than '/' because every
 * caller concatenates (`${base}/api/v1`).
 */
const SAME_ORIGIN = '';

/** True when the preload bridge is present, i.e. we are inside Electron. */
function isElectron(): boolean {
  return typeof window !== 'undefined' && 'rigrun' in window;
}

/**
 * The base to use when nothing is stored — decided by environment rather than
 * by one constant that is right in one of the two environments.
 *
 * Server-side rendering also gets SAME_ORIGIN: there is no window to ask, and a
 * relative path is the only answer that cannot be wrong about someone's ports.
 */
function environmentDefaultBackendUrl(): string {
  return isElectron() ? DEFAULT_BACKEND_URL : SAME_ORIGIN;
}

/**
 * An explicit browser-side override, or null.
 *
 * localStorage is synchronous, and that matters: it lets the cache below be
 * correct on the first tick instead of after a promise resolves. The old code
 * seeded the cache asynchronously and answered with the hardcoded default in
 * the meantime, so the earliest requests of a cold page load — the ones that
 * populate the sidebar — went to :8787 even when a preference said otherwise.
 */
function readBrowserBackendOverride(): string | null {
  if (typeof window === 'undefined' || isElectron()) return null;
  try {
    const stored = localStorage.getItem('rigrun_backend_url');
    if (stored === null) return null;

    // An empty or whitespace value is not an address. It reads as "present"
    // to every `if (stored)` in this file's history, and concatenating it
    // produces a relative path by accident rather than on purpose. Absence
    // should be spelled absence.
    const trimmed = stored.trim();
    if (!trimmed) return null;

    // P0-106 / P3-144. The one value this file will not accept as configuration
    // in the BROWSER: the Electron default, stored while the user's chosen mode
    // is 'local'. That exact pair is the signature of the old onboarding writing
    // its own pre-filled placeholder on behalf of someone who was never shown
    // the field — and profiles carrying it already exist, so declining to write
    // it again does not clear it.
    //
    // Ignoring it costs a browser user nothing and can only NARROW where a
    // request goes: with no override, the API base is same-origin and the dev
    // server's rewrites decide, and those default to `http://localhost:8787`
    // anyway when RIGRUN_SERVER_URL is unset (next.config.mjs). The only case
    // where the two differ is the case this exists for — a dev server pointed
    // somewhere else — and there the proxy's answer is the correct one.
    //
    // Deliberately NOT applied in Electron: getBackendUrlAsync's Electron branch
    // reads the preference store, where the packaged app's own backend really
    // does listen on this address.
    if (trimmed.replace(/\/+$/, '') === DEFAULT_BACKEND_URL) {
      const mode = localStorage.getItem('rigrun_backend_mode');
      if (mode === null || mode === 'local') return null;
    }

    return stored;
  } catch {
    // Storage can be denied (file:// origins, hardened profiles). Same-origin
    // is the right answer then, not a guess at a port.
    return null;
  }
}

// Cached backend URL for synchronous access. Seeded synchronously in the
// browser; Electron fills it in from the preference store just below.
let _cachedBackendUrl: string | null = readBrowserBackendOverride();

/**
 * The configured backend URL, synchronously.
 *
 * Returns '' in the browser when nothing is explicitly configured — same
 * origin, i.e. "let the dev server's proxy decide". Callers concatenate paths
 * onto this, so '' yields a relative URL, which is the intent and not a
 * degenerate case.
 */
export function getBackendUrl(): string {
  return _cachedBackendUrl ?? environmentDefaultBackendUrl();
}

// Populate the cache at module load time
getBackendUrlAsync().then(url => { _cachedBackendUrl = url; });

/**
 * Force-refresh the cached backend URL from preferences. Call this after
 * the user changes the URL in Settings → Backend so subsequent apiFetch
 * calls hit the new target without a page reload. Also refreshes the
 * Rolling Memory cache so mode changes take effect immediately.
 */
export async function refreshBackendUrlCache(): Promise<void> {
  try {
    const url = await getBackendUrlAsync();
    _cachedBackendUrl = url;
    await refreshRollingMemoryCache();
  } catch {
    // keep previous cache on failure
  }
}

// -----------------------------------------------------------------------
// Rolling Memory v4 — disk-backed session stitching that gives RigRun
// VIRTUALLY UNLIMITED conversation context. This is one of the product's
// core selling points, so it is ENABLED BY DEFAULT in 'auto' mode: the
// chat-completions URL is derived from `backend_url` by swapping the
// port to 8096. Users can override or disable via Settings → Backend →
// Advanced.
//
// Modes:
//   'auto'   (default) — derive from backend_url (swap port to 8096)
//   'custom'           — use explicit `rolling_memory_url` pref
//   'off'              — disable; chat routes to backend_url directly
// -----------------------------------------------------------------------

const ROLLING_MEMORY_DEFAULT_PORT = 8096;

type RollingMemoryMode = 'auto' | 'custom' | 'off';
type RollingMemoryHealth = 'ok' | 'unreachable' | 'unknown';

// -----------------------------------------------------------------------
// P3-307 — the client half of P3-82, which nothing had ever read.
//
// The comment block above says the alias URL is "derived from `backend_url`
// by swapping the port to 8096". That derivation is ARITHMETIC, and the one
// thing arithmetic cannot answer is WHOSE listener is on the other end.
//
// The server answers it. GET /health has reported `rolling_alias` since P3-82
// -- `{port, bound, reason}` -- precisely so the desktop would stop inferring
// backend identity from a port probe. internal/server/server.go says so at the
// bind site, in the failure branch, verbatim: "the alias port is NOT served by
// this process; a client that probes it may reach a different backend". The
// field crossed the main-process sanitiser and the preload bridge and then had
// ZERO readers in the renderer, which is why the inference it was built to
// replace was still the only thing running.
//
// Two things go wrong without it, and neither is hypothetical:
//
//   1. THE PORT MOVES. RIGRUN_ROLLING_MEMORY_PORT lets an operator whose 8096
//      is spoken for move the server's alias. Arithmetic cannot follow it, so
//      the feature silently stops existing on exactly the machine that had to
//      configure it.
//   2. SOMEBODY ELSE HOLDS 8096. The server's bind fails, it does not crash,
//      it records `bound: false` -- and the probe of the derived URL SUCCEEDS,
//      against a stranger's listener. `_cachedRollingMemoryHealth` goes 'ok',
//      no banner fires, and getChatCompletionsBase() POSTs the user's
//      conversation to another process.
//
// `bound: false` is a POSITIVE claim and is treated as one. An ABSENT
// rolling_alias is not: a backend predating P3-82 made no claim either way, so
// the derivation stands and nothing here changes. That asymmetry is the same
// one parseRollingAlias applies in electron/main/ipc/backend.ts, for the same
// reason -- inventing `bound: false` for a backend nobody asked would warn
// about a healthy install, which is the P3-22 defect pointed the other way.
// -----------------------------------------------------------------------

/** GET /health `rolling_alias`, as the main-process sanitiser projects it. */
export interface RollingAliasHealth {
  port?: string;
  bound: boolean;
  reason?: string;
}

let _serverRollingAlias: RollingAliasHealth | null = null;

/**
 * Record what the server said about its alias listener. Called on every health
 * cycle by use-backend-status.ts, including the cycles where it says nothing
 * (`null`), because a backend we can no longer reach has withdrawn its claim.
 */
export function setRollingAliasHealth(next: RollingAliasHealth | null): void {
  _serverRollingAlias = next;
}

export function getRollingAliasHealth(): RollingAliasHealth | null {
  return _serverRollingAlias;
}

/**
 * The alias port to talk to: the one the SERVER says it attempted, falling
 * back to the derived default when it has not said.
 *
 * An unusable value falls back rather than being used -- the Go side refuses
 * the same way in rollingAliasPort(), and a port of 0 here would serialise to
 * a URL with no port at all, i.e. the backend's own origin wearing the alias's
 * name.
 */
export function getRollingAliasPort(): number {
  const raw = _serverRollingAlias?.port;
  if (raw) {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  }
  return ROLLING_MEMORY_DEFAULT_PORT;
}

/**
 * True when the server has POSITIVELY said it does not own the alias listener.
 * Absent/unknown is false: see the asymmetry note above.
 */
export function rollingAliasDisowned(): boolean {
  return _serverRollingAlias !== null && _serverRollingAlias.bound === false;
}

let _cachedRollingMemoryMode: RollingMemoryMode = 'auto';
let _cachedRollingMemoryUrl: string | null = null;

// Robustness pass (2026-06-15): fail-open routing for chat completions.
// useBackendStatus already probes rolling-memory independently; we mirror
// the latest known state here so getChatCompletionsBase() can fall back
// to the Go backend when the proxy is unreachable in 'auto' mode.
//
// Without this, a fresh dev checkout fails-CLOSED: rolling-memory isn't
// part of the dev startup script, so every chat send dies with an
// opaque ERR_CONNECTION_REFUSED until someone digs into localStorage.
let _cachedRollingMemoryHealth: RollingMemoryHealth = 'unknown';

const RM_HEALTH_CHANGED_EVENT = 'rigrun:rolling-memory:health-changed';

/**
 * Update the cached rolling-memory health and broadcast a change event so
 * consumers (e.g. a chat-layout banner) can react.
 */
export function setRollingMemoryHealth(next: RollingMemoryHealth): void {
  if (_cachedRollingMemoryHealth === next) return;
  _cachedRollingMemoryHealth = next;
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(RM_HEALTH_CHANGED_EVENT, { detail: { status: next } }));
    } catch {
      // dispatch failed — non-fatal
    }
  }
}

export function getRollingMemoryHealth(): RollingMemoryHealth {
  return _cachedRollingMemoryHealth;
}

export const ROLLING_MEMORY_HEALTH_EVENT = RM_HEALTH_CHANGED_EVENT;

/**
 * Given any backend URL, compute the Rolling Memory URL by preserving
 * scheme/host/path and swapping the port to the alias port. Returns null when
 * the input can't be parsed.
 *
 * P3-307: the port is `getRollingAliasPort()`, not the 8096 literal — the
 * server's own answer when it has given one, the derived default when it has
 * not. Exported so the health probe in use-backend-status.ts resolves the same
 * address chat is routed to; two independent derivations of one URL is how the
 * probe ends up reporting on a listener the chat router never uses.
 */
export function deriveRollingMemoryFromBackend(backendUrl: string): string | null {
  try {
    const u = new URL(backendUrl);
    u.port = String(getRollingAliasPort());
    // URL serialises with trailing slash on root paths; strip to keep
    // a clean base for string concatenation with '/v1/chat/completions'.
    return u.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export async function refreshRollingMemoryCache(): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    let modeRaw: string | null = null;
    let customRaw: string | null = null;
    if ('rigrun' in window) {
      modeRaw = await window.rigrun.preferences.get('rolling_memory_mode');
      customRaw = await window.rigrun.preferences.get('rolling_memory_url');
    } else {
      modeRaw = localStorage.getItem('rigrun_rolling_memory_mode');
      customRaw = localStorage.getItem('rigrun_rolling_memory_url');
    }
    const mode: RollingMemoryMode =
      modeRaw === 'custom' || modeRaw === 'off' ? modeRaw : 'auto';
    _cachedRollingMemoryMode = mode;
    _cachedRollingMemoryUrl =
      customRaw && customRaw.trim() ? customRaw.trim().replace(/\/+$/, '') : null;
  } catch {
    // leave cache as-is
  }
}

// Populate cache at module load
refreshRollingMemoryCache();

/** Current Rolling Memory mode (sync). */
export function getRollingMemoryMode(): RollingMemoryMode {
  return _cachedRollingMemoryMode;
}

/** True when Rolling Memory is active (mode !== 'off'). */
export function isRollingMemoryActive(): boolean {
  return _cachedRollingMemoryMode !== 'off';
}

/**
 * Returns the base URL to POST chat completions to. Rolling Memory
 * proxy wins in 'auto' and 'custom' modes; 'off' falls back to backend.
 *
 * In Remote mode, auto-derive is skipped because the backend URL points
 * to a Tailscale funnel (single-port entry point). The smart-router
 * behind the funnel already routes /v1/chat/completions to the right
 * backend (vLLM or Rolling Memory). Swapping the port would create an
 * unreachable HTTPS URL.
 */
export function getChatCompletionsBase(): string {
  const backend = getBackendUrl();
  if (_cachedRollingMemoryMode === 'off') return backend;
  if (_cachedRollingMemoryMode === 'custom' && _cachedRollingMemoryUrl) {
    // Checked BEFORE the same-origin return below: an explicitly configured
    // proxy is reachable from a dev browser even when the backend itself is
    // same-origin, and it is the supported way to use Rolling Memory there.
    //
    // In custom mode we trust the explicit URL — no fail-open. If the user
    // pointed at a specific proxy and it's down, that's a config issue they
    // should see, not a silent fallback.
    return _cachedRollingMemoryUrl;
  }
  // P0-61: 'auto' derives a SECOND origin by swapping the backend's port to
  // 8096, and it can only do that to an ABSOLUTE backend. On a same-origin
  // base there is no port to swap, and inventing one would reintroduce the
  // defect this file's header describes with a different number on the end:
  // localhost:8096 is no more "this dev server's backend" than localhost:8787
  // was. Chat goes through the proxy like everything else.
  //
  // Rolling Memory is still reachable from a dev browser — by CONFIGURING it,
  // Settings → Backend → Advanced → custom URL (handled above), which is an
  // address someone chose rather than one derived from an assumption.
  if (backend === SAME_ORIGIN) return SAME_ORIGIN;
  // 'auto' — derive from backend, but only for local/shared mode.
  // Remote mode uses the funnel URL directly (smart-router handles routing).
  const backendMode = typeof window !== 'undefined'
    ? (('rigrun' in window) ? null : localStorage.getItem('rigrun_backend_mode'))
    : null;
  if (backendMode === 'remote') return `${backend}/desktop`;
  // Robustness pass (2026-06-15): fail-open in 'auto' mode. If the most
  // recent rolling-memory probe failed, route chat directly to the Go
  // backend instead of futile retries against a dead proxy. The user-
  // visible side of this is a non-blocking banner in chat-layout that
  // tells them context is limited to the current session.
  if (_cachedRollingMemoryHealth === 'unreachable') {
    return backend;
  }
  // P3-307. The server said, in so many words, that it does NOT own the alias
  // listener. Whatever answers there belongs to somebody else — a different
  // data directory, a different set of conversations — and a probe cannot tell
  // the difference, which is the whole reason `rolling_alias` exists. Route to
  // the backend we did establish, and let the degraded banner say context is
  // limited to this turn. This check sits AFTER the fail-open above, not
  // instead of it: an unreachable alias and a disowned one are different facts
  // with the same remedy, and both have to hold.
  if (rollingAliasDisowned()) {
    return backend;
  }
  return deriveRollingMemoryFromBackend(backend) ?? backend;
}

function getApiBase(): string {
  // Electron + browser both route to the Go backend. We read the live
  // cached backend URL (seeded at module init from localStorage, and from the
  // preference store in Electron) so Remote / Shared modes hit the
  // user-configured URL. When nothing is configured this is SAME_ORIGIN in the
  // browser, giving the relative '/api/v1' the dev proxy rewrites — see the
  // P0-61 note at the top of this file.
  if (typeof window === 'undefined') return '/api/v1';
  return `${getBackendUrl()}/api/v1`;
}

/**
 * Live getter for the API base. Unlike the `API_BASE` export (frozen at
 * module load), this reads `_cachedBackendUrl` on every call so changes
 * from the Backend settings panel take effect immediately.
 */
export function getApiBaseLive(): string {
  return getApiBase();
}

/**
 * Async helper that reads the backend URL from the preference store before
 * falling back to the environment default (Electron: localhost:8787; browser:
 * same origin, so the dev proxy routes it).
 */
export async function getApiBaseAsync(): Promise<string> {
  const base = await getBackendUrlAsync();
  if (typeof window === 'undefined') return '/api/v1';
  return `${base}/api/v1`;
}

/**
 * Return the base backend URL (without path suffix) for streaming.
 * Streaming hits /v1/chat/completions (OpenAI-compatible endpoint).
 * Reads from the preference store when running inside Electron.
 *
 * P0-61: the browser branch has no hardcoded default. An explicit
 * `rigrun_backend_url` wins; otherwise the answer is SAME_ORIGIN and the dev
 * server's rewrites decide the destination.
 */
export async function getBackendUrlAsync(): Promise<string> {
  if (isElectron()) {
    try {
      const stored = await window.rigrun.preferences.get('backend_url');
      if (stored) return stored;
    } catch {
      // Preference store unavailable — use the Electron default, which is the
      // backend this very process spawned.
    }
    return DEFAULT_BACKEND_URL;
  }
  if (typeof window !== 'undefined') {
    return readBrowserBackendOverride() ?? SAME_ORIGIN;
  }
  return SAME_ORIGIN;
}

export const API_BASE = getApiBase();

/**
 * Base URL for file-related endpoints (POST /v1/files, chunked uploads,
 * templates, memory facts). The Go backend serves these under /v1/…
 * (OpenAI-compatible prefix), NOT /api/v1/… (chat engine prefix).
 *
 * Resolved per-call from the configured backend URL. This was previously a
 * module-load const frozen to the compile-time default (localhost:8787),
 * which silently broke files/templates/memory-facts whenever the user
 * configured a remote backend.
 */
export function getFileApiBase(): string {
  if (typeof window === 'undefined') return '/v1';
  return `${getBackendUrl()}/v1`;
}

// ---------------------------------------------------------------------------
// Timeout constants (NET-F03)
// ---------------------------------------------------------------------------

/** Default request timeout for standard API calls (30 seconds). */
const DEFAULT_TIMEOUT_MS = 30_000;

/** Extended timeout for streaming / long-running requests (120 seconds). */
const STREAMING_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Retry constants (NET-F04)
// ---------------------------------------------------------------------------

/**
 * Maximum number of automatic retries for retryable failures.
 *
 * P3-206: derived, not restated. This was a second `3` sitting beside a second
 * status policy, and the pair is what made api.ts and packages/network able to
 * disagree about how hard a failing egress gets hit.
 */
const MAX_RETRIES = DEFAULT_RETRY_CONFIG.maxRetries;

/**
 * Retry delay schedule in milliseconds: 1s, 2s, 4s.
 *
 * This is `calculateDelay`'s schedule (baseDelayMs 1000, doubling) with the
 * jitter left off, and it stays a fixed ladder ON PURPOSE: `calculateDelay`
 * multiplies by `1 - jitter + random() * 2 * jitter`, which would make every
 * timing assertion in the transport tests nondeterministic. The number that had
 * to stop being duplicated is WHICH failures get retried, not the spacing.
 */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

/** HTTP methods that are NOT safe to retry (non-idempotent). */
const NON_IDEMPOTENT_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

// ---------------------------------------------------------------------------
// Error sanitization (NET-F01)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// FINISH.md P0-462 — WHAT NET-F01 ACTUALLY REQUIRES, AND WHAT WAS BUILT
// ---------------------------------------------------------------------------
//
// WHAT WAS HERE. `sanitizeApiError(status, rawDetail)` sent the server's body
// to `console.error` and threw one of ELEVEN canned sentences chosen by the
// HTTP status alone, at all 194 `apiFetch` call sites. Measured casualties from
// one packaged run (build 303adfd):
//
//   412 "no architect model configured; set an OpenRouter key and architect
//       model in Settings"                -> "Request failed. Please try again."
//   502 "architect: gemma4:12b produced 4758 chars of reasoning and no answer
//       (finish_reason=\"length\", completion_tokens=1413); raise max_tokens"
//                                         -> "A server error occurred. …"
//
// and `features/chat/components/build-plan-review.tsx` carries a comment
// demanding the server's precise explanation be shown, renders `{error}` to do
// it, and had been rendering a sentence this module had already emptied one
// layer below. A repair built for exactly that panel was inert.
//
// WHAT THE CONTROL SAYS. NET-F01 is finding `F-NET-01` (CVSS 8.6) of this
// project's internal February-2026 network review, which is NOT in the
// repository and is not going to be (FINISH.md P0-279); 66A removed the path
// that stood here, because it named a document no clone contains. The finding
// is reproduced in the two sentences that matter and nothing below depends on
// reading it: its risk sentence is *"Server error responses MAY CONTAIN
// internal URLs, stack traces, database identifiers, or CUI"*, and it cites
// "NIST 800-171 3.4.5 (Restrict error information disclosed to users)".
//
// Three things are true about that citation and all three are load-bearing:
//
//  1. THE CONTROL NUMBER IS WRONG. NIST SP 800-171 §3.4.5 is a Configuration
//     Management requirement — access restrictions associated with CHANGES to
//     systems (CM-5). It says nothing about error messages. This repository's
//     own `go-server/docs/POAM.md` (P-009) correctly names the error-handling
//     control: SI-11. The sibling audit `V2_AUTH.md:224` cites the same 3.4.5
//     as "information system component inventory" — a third gloss. One number,
//     three readings, none of them the control.
//
//  2. THE REAL CONTROL IS A CONJUNCTION, AND THIS CODE FAILED HALF OF IT.
//     SI-11a: *"Generate error messages that provide information necessary for
//     corrective actions WITHOUT revealing information that could be
//     exploited."* Actionable AND non-exploitable. `buildSanitizedError`
//     satisfied the second clause by destroying the first. It was not an
//     over-implementation of SI-11; it failed SI-11a.
//
//  3. AS BUILT, IT DID NOT MITIGATE ITS OWN THREAT. `apiFetch` already put
//     the raw `detail` into a TOAST for every `status >= 500`: the class most
//     likely to carry a stack trace was on screen the whole time. The policy
//     suppressed the messages a user needs and shipped the ones the threat is
//     about.
//
//     THIS PARAGRAPH USED TO SAY the remediation moved the raw body to
//     `console.error`, "which electron-log writes to disk", and cited the
//     finding's own "logging infrastructure" risk sentence. FINISH.md
//     P0-1690: THAT WAS NEVER TRUE. `log.initialize()` is called nowhere in
//     `electron/`, and electron-log 5.4.3 installs the renderer bridge only
//     from `initialize()`, whose `spyRendererConsole` option — the one that
//     captures `console.*` — defaults to false. A renderer `console.error`
//     reaches DevTools and nothing else. The raw-body log that sentence
//     justified has been removed below (see apiErrorFrom); the justification
//     is corrected here rather than deleted, because a reader who remembers
//     the old claim needs to be told it was wrong, not to find it silently
//     absent.
//
// WHY THE FIX IS NOT "DELETE THE SANITISER". The packaged lane's argument was
// that RigRun's backend is loopback and first-party so nothing needs guarding.
// That premise is FALSE on this branch: `getBearerToken()` exists precisely
// because onboarding can point this client at a REMOTE operator-owned backend,
// and FINISH.md P0-365 is a row about testing exactly that. A fix resting on
// "it is always localhost" would be wrong the first time someone configures a
// remote server.
//
// WHAT IS BUILT INSTEAD: a carrier keyed on ENVELOPE PROVENANCE, which holds
// for a remote backend too. A message is surfaced only when the response
// arrived in one of the two envelopes THIS PRODUCT'S SERVER WRITES:
//
//   - RFC 7807 `application/problem+json` with a `urn:rigrun:` type — 700
//     `WriteProblem` call sites in go-server. Strings authored in
//     `internal/httputil/problems.go`.
//   - the OpenAI-compatible `{"error":{"message","type","code"}}` that
//     `httputil.WriteError` writes — 121 call sites, and the one the four
//     measured casualties above travel in.
//
// Anything else — an HTML error page from a proxy, plain text, unknown JSON, an
// unparseable body — keeps a canned sentence, because an unrecognised body is
// exactly the "may contain a stack trace" case the finding was about. The
// product's own words are shown; a stranger's are not.
//
// Two further guards, which are what SI-11a's "without revealing information
// that could be exploited" asks for on the text that IS shown: known secret
// shapes are redacted, and control/bidi characters are stripped. Both are
// defence in depth — the server-side redactor (`internal/security/audit.go`
// RedactSecrets) is the primary control and the right place for it.
//
// The internal `console.error` log is UNCHANGED. Nothing this file used to
// record stopped being recorded.
// ---------------------------------------------------------------------------

/**
 * Error subtype carrying the HTTP status and, when the server explained itself
 * in a first-party envelope, its own words and machine-readable operands.
 *
 * `serverMessage` is the untruncated first-party text (the same text that lands
 * in `message`); `problemType` is the `urn:rigrun:error:…` URN, which is what a
 * call site should branch on rather than matching sentences; `extensions`
 * carries RFC 7807 section 3.2 extension members, which go-server flattens to
 * top-level members of the problem document (see `problem_extensions.go`).
 *
 * Callers that need to branch on the status (e.g. "conversation no longer
 * exists" rollback on 404) read it via apiErrorStatus() instead of parsing
 * message strings.
 */
export interface HttpError extends Error {
  status?: number;
  /** `urn:rigrun:error:…` when the server sent an RFC 7807 problem document. */
  problemType?: string;
  /** The problem document's trace id, for correlating with the server log. */
  traceId?: string;
  /** The server's own explanation, verbatim and unclamped, when it sent one. */
  serverMessage?: string;
  /** RFC 7807 extension members: the machine-readable operands of the URN. */
  extensions?: Record<string, unknown>;
}

/** Returns the HTTP status attached to an apiFetch error, if any. */
export function apiErrorStatus(err: unknown): number | undefined {
  return err instanceof Error ? (err as HttpError).status : undefined;
}

/**
 * The server's own explanation, if this error carries one.
 *
 * `undefined` means the server did not explain itself in an envelope this
 * client recognises — NOT that it said nothing. A call site that wants to know
 * whether the sentence on screen is the product's or this module's asks here.
 */
export function apiErrorServerMessage(err: unknown): string | undefined {
  return err instanceof Error ? (err as HttpError).serverMessage : undefined;
}

/** The `urn:rigrun:error:…` type of the problem document, if there was one. */
export function apiErrorProblemType(err: unknown): string | undefined {
  return err instanceof Error ? (err as HttpError).problemType : undefined;
}

/**
 * RFC 7807 extension members from the problem document, if there were any.
 *
 * These are the operands of the URN — the model name, the limit that was
 * exceeded, the field that failed — and they are what makes a refusal
 * actionable without parsing prose.
 */
export function apiErrorExtensions(err: unknown): Record<string, unknown> | undefined {
  return err instanceof Error ? (err as HttpError).extensions : undefined;
}

/**
 * What came back on a failing response, and whether this client can vouch for
 * where it came from.
 */
interface ServerFailure {
  /**
   * Which first-party envelope the body arrived in. `unrecognised` is the
   * gate: no message from an unrecognised envelope reaches a screen.
   */
  envelope: 'problem+json' | 'error-json' | 'unrecognised';
  /** The server's own words, when the envelope was recognised. */
  message?: string;
  problemType?: string;
  traceId?: string;
  extensions?: Record<string, unknown>;
  /** Everything, for the internal log. Never shown. */
  raw: string;
}

/** The six core members of an RFC 7807 problem document; the rest are extensions. */
const PROBLEM_CORE_MEMBERS = new Set(['type', 'title', 'status', 'detail', 'instance', 'trace_id']);

/**
 * The server's word for "the route is real, the capability is not wired up
 * here" — `httputil.ProblemCapabilityUnavailable`, answered as 501.
 *
 * FINISH.md P3-1281. It is a designed refusal that names what still works, not
 * a server failure, and the toast rule below excludes it for every caller. Kept
 * as a constant next to the envelope reader so the URN this module matches on
 * sits beside the code that parses the document carrying it.
 *
 * P0-1623 EXPORTED it. `imagegenStore.fetchProviders` has to tell a
 * DETERMINATE "this build does no image generation" apart from "the question
 * could not be answered", and this URN is the server's own word for the first
 * one. The alternative was a second spelling of the string in the store, which
 * is how two halves of one feature come to disagree — the same argument
 * `IMAGEGEN_FILE_PURPOSE` makes about a string it could not avoid respelling.
 */
export const CAPABILITY_NOT_CONFIGURED = 'urn:rigrun:error:capability:not_configured';

/**
 * Known secret shapes, stripped from any text this module puts on a screen.
 *
 * Defence in depth and nothing more: the server's `RedactSecrets`
 * (`go-server/internal/security/audit.go`) is the control, and it covers the
 * same classes. This exists because the text crossing this boundary is about to
 * be rendered and possibly screenshotted, and SI-11a's second clause is a
 * requirement about what is revealed, not about who revealed it.
 */
const SECRET_PATTERNS: [RegExp, string][] = [
  [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-[REDACTED]'],
  [/\bghp_[A-Za-z0-9]{16,}/g, 'ghp_[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[JWT_REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/gi, 'Bearer [REDACTED]'],
  [/\b(password|passwd|secret|api[_-]?key|token)\s*[=:]\s*\S+/gi, '$1=[REDACTED]'],
  // P0-1042. An artifact nonce is a capability token -- it is what says "this
  // markup is allowed to run" -- and the 2026-09-15 audit photographed one on
  // Settings -> Capabilities. It is redacted wherever first-party text is put
  // on a screen, not only in error envelopes.
  [/\bnonce\s*=\s*"?[A-Za-z0-9_-]{8,}"?/gi, 'nonce="[REDACTED]"'],
];

/** Longest server sentence this module will put in an Error message. */
const MAX_DISPLAYED_SERVER_MESSAGE = 400;

/**
 * Make a first-party string safe to render: redact known secret shapes, strip
 * control and bidi-override characters, collapse runaway whitespace, clamp.
 *
 * Returns `undefined` for anything that is empty once cleaned, so an empty
 * `detail` falls through to the canned sentence rather than producing a blank
 * error — a blank message is the vacuous version of this whole defect.
 */
export function redactSecretsForDisplay(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * True when redaction changed the text -- i.e. this string carried something
 * secret-shaped.
 *
 * A screen that redacts silently is telling the user the stored text is what
 * they see. Callers use this to say that something was removed.
 */
export function containsSecretShape(text: string): boolean {
  return redactSecretsForDisplay(text) !== text;
}

function safeForDisplay(text: string): string | undefined {
  let out = redactSecretsForDisplay(text);
  // C0/C1 controls (keeping \n and \t) and the bidi overrides.
  out = out.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '');
  out = out.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (!out) return undefined;
  if (out.length > MAX_DISPLAYED_SERVER_MESSAGE) {
    return `${out.slice(0, MAX_DISPLAYED_SERVER_MESSAGE - 1).trimEnd()}…`;
  }
  return out;
}

/**
 * Join an RFC 7807 `title` and `detail` into one sentence.
 *
 * `title` is a short summary of the problem TYPE and `detail` is about this
 * occurrence, so both carry information and neither subsumes the other. When
 * `detail` already begins with the title (some handlers write it that way),
 * the title is dropped rather than said twice.
 */
function joinProblem(title: string | undefined, detail: string | undefined): string | undefined {
  const t = title?.trim();
  const d = detail?.trim();
  /*
    P3-1242 -- the rule was already right; the comparison was case-sensitive.

    `ProblemCapabilityUnavailable` (go-server/internal/httputil/
    problems_capability.go) writes Title "Image generation Is Not Set Up" and
    Detail "Image generation is not set up on this machine, so RigRun did not
    start it. ...". That IS a handler writing the detail to begin with the
    title, which is the case this branch exists to catch -- but `startsWith`
    compares "Is Not" against "is not", misses, and the user reads

        Image generation Is Not Set Up: Image generation is not set up on
        this machine...

    an error code's Title-Cased human name used as a mid-sentence prefix to
    the sentence it duplicates. Case-insensitive, so the rule catches the
    handlers it was written for. Nothing is shortened: when the detail does
    NOT restate the title, both still appear in full.
  */
  if (t && d) return d.toLowerCase().startsWith(t.toLowerCase()) ? d : `${t}: ${d}`;
  return t || d || undefined;
}

/**
 * Read a failing response and decide whether this client can vouch for the
 * provenance of what it says.
 *
 * The body is read ONCE, as text, and parsed from the string. The previous
 * `extractErrorDetail` called `res.json()` and fell back to `res.text()` in the
 * catch — but `res.json()` consumes the stream even when it throws, so the
 * fallback threw too and every non-JSON body degraded silently to
 * `res.statusText`. That is a second measurement this path was dropping.
 */
async function readServerFailure(res: Response): Promise<ServerFailure> {
  let raw = '';
  try {
    raw = await res.text();
  } catch {
    return { envelope: 'unrecognised', raw: res.statusText };
  }
  if (!raw.trim()) return { envelope: 'unrecognised', raw: res.statusText };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Not JSON. Could be an HTML error page from something between us and the
    // backend, and that is precisely the body NET-F01 is about.
    return { envelope: 'unrecognised', raw };
  }
  if (typeof parsed !== 'object' || parsed === null) return { envelope: 'unrecognised', raw };
  const body = parsed as Record<string, unknown>;

  // Envelope 1 — RFC 7807, written by httputil.WriteProblem.
  //
  // BOTH conditions are required. The content type alone would let anything
  // that sets a header speak; the `urn:rigrun:` prefix is what makes the
  // strings ones this repository authored.
  const contentType = res.headers.get('content-type') ?? '';
  const problemType = typeof body.type === 'string' ? body.type : '';
  if (contentType.includes('application/problem+json') && problemType.startsWith('urn:rigrun:')) {
    const message = safeForDisplay(
      joinProblem(
        typeof body.title === 'string' ? body.title : undefined,
        typeof body.detail === 'string' ? body.detail : undefined,
      ) ?? '',
    );
    const extensions: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (!PROBLEM_CORE_MEMBERS.has(key)) extensions[key] = value;
    }
    return {
      envelope: 'problem+json',
      message,
      problemType,
      traceId: typeof body.trace_id === 'string' ? body.trace_id : undefined,
      extensions: Object.keys(extensions).length > 0 ? extensions : undefined,
      raw,
    };
  }

  // Envelope 2 — the OpenAI-compatible shape httputil.WriteError writes.
  const err = body.error;
  if (typeof err === 'object' && err !== null) {
    const m = (err as Record<string, unknown>).message;
    if (typeof m === 'string') return { envelope: 'error-json', message: safeForDisplay(m), raw };
  }
  if (typeof err === 'string') {
    return { envelope: 'error-json', message: safeForDisplay(err), raw };
  }

  // JSON, but not a shape this product's server writes.
  return { envelope: 'unrecognised', raw };
}

/**
 * A failure this CLIENT is describing, not the server.
 *
 * Used for the token-refresh paths, whose "detail" strings are written in this
 * file. They are not the server's words and must not be dressed up as them.
 */
function clientFailure(detail: string): ServerFailure {
  return { envelope: 'unrecognised', raw: detail };
}

/**
 * Build the Error a caller receives.
 *
 * FINISH.md P0-1690. This used to be
 *
 *     console.error(`[API] Error ${status}:`, failure.raw);
 *
 * and the header above justified it as NET-F01's durable audit trail, on the
 * ground that electron-log writes the renderer console to disk. It does not:
 * `log.initialize()` is called nowhere in this app, so that line put the FULL
 * RAW FAILURE BODY — which on this product can be a chat response, a file
 * name, or CUI — into DevTools on every non-401 and into no audit trail at
 * all. It paid the whole exposure and bought nothing.
 *
 * What is kept is the fact of the failure and its PROVENANCE, which is what a
 * developer watching the console actually needs to tell "the server refused
 * me" from "a proxy returned HTML": no response bytes, so there is nothing
 * here to leak, and the decision the carrier made is visible. The server-side
 * record is the one that is durable, and it always was.
 */
function apiErrorFrom(status: number, failure: ServerFailure): HttpError {
  console.error(`[API] Error ${status} (${failure.envelope} envelope)`);

  const err: HttpError = failure.message
    ? new Error(failure.message)
    : buildSanitizedError(status);
  err.status = status;
  if (failure.message) err.serverMessage = failure.message;
  if (failure.problemType) err.problemType = failure.problemType;
  if (failure.traceId) err.traceId = failure.traceId;
  if (failure.extensions) err.extensions = failure.extensions;
  return err;
}

/**
 * The status-keyed sentence, used ONLY when the server did not explain itself
 * in an envelope this client recognises.
 *
 * It is not a fallback for a measurement that exists — it is what there is to
 * say when no first-party explanation was sent. The eleven sentences are
 * deliberately unchanged: the defect was applying them to responses that DID
 * carry an explanation, not the wording.
 */
/**
 * The sanitised timeout/abort Error, WITH THE NAME THAT SAYS WHICH IT WAS.
 *
 * FINISH.md P0-2960. Both fetch wrappers below caught a native `TimeoutError`
 * or `AbortError` -- checked by `name`, which is the stable part -- and then
 * rethrew `new Error(...)`, whose name is the string `'Error'`. Everything the
 * caller could have used to tell "the deadline expired" from "the host is not
 * there" was destroyed one line after being read.
 *
 * That is not hypothetical. `onboarding.tsx`'s `classifyBackendFailure` grew a
 * fourth failure kind for exactly this case (P0-2609) and tests it the correct
 * way, by SHAPE: `name === 'AbortError' || name === 'TimeoutError'`. Every
 * onboarding request goes through these wrappers, so that branch could never
 * be entered, and a client-side abort kept rendering `failure.unreachable` --
 * "Nothing answered at {{url}}. Check the address, and that the server is
 * running and reachable from this computer." -- on a machine whose server was
 * answering. That sentence is the subject of P0-2580, and the fix filed
 * against it was a branch nothing could reach.
 *
 * The message is unchanged: NET-F01 is about what the SERVER said, and this
 * error carries nothing from the server. Only the name is restored, and it is
 * the name the platform already chose.
 */
function abortShapedError(name: string): Error {
  const e = new Error('The request timed out. Please try again.');
  e.name = name;
  return e;
}

function buildSanitizedError(status: number): Error {
  switch (status) {
    case 400:
      return new Error('Bad request. Please check your input and try again.');
    case 401:
      return new Error('Authentication required. Please sign in again.');
    case 403:
      return new Error('You do not have permission to perform this action.');
    case 404:
      return new Error('The requested resource was not found.');
    case 408:
      return new Error('The request timed out. Please try again.');
    case 409:
      return new Error('A conflict occurred. Please refresh and try again.');
    case 413:
      return new Error('The request payload is too large.');
    case 422:
      return new Error('The request could not be processed. Please check your input.');
    case 429:
      return new Error('Too many requests. Please wait a moment and try again.');
    case 500:
    case 502:
    case 503:
    case 504:
      return new Error('A server error occurred. Please try again later.');
    default:
      return new Error('Request failed. Please try again.');
  }
}

// `extractErrorDetail` lived here. It was the half of NET-F01 that read the
// body, and it is replaced by `readServerFailure` above, which reads the body
// ONCE (as text) and reports which envelope it arrived in rather than returning
// a bare string with no provenance. See the P0-462 note above.

// ---------------------------------------------------------------------------
// Token accessor
// ---------------------------------------------------------------------------

/**
 * Optional global token accessor. Call `setTokenAccessor` once at app
 * initialization (e.g., from your AuthProvider) to wire up automatic token
 * retrieval. If set, callers do not need to pass a token explicitly.
 */
let globalTokenAccessor: (() => string | null) | null = null;

export function setTokenAccessor(accessor: () => string | null): void {
  globalTokenAccessor = accessor;
}

/**
 * Read the current token from the global accessor. Returns null if no
 * accessor has been set or the accessor itself returns null.
 * Falls back to localStorage bearer token for browser dev mode.
 *
 * P3-1830 -- THERE ARE TWO TOKEN SOURCES AND ONE OF THEM EXISTS ONLY IN DEV.
 * The `localStorage` fallback is reached ONLY when `!('rigrun' in window)`, i.e.
 * a browser with no preload. In the PACKAGED app the token lives in the React-
 * held accessor above, fed by `auth:login-local`, so a harness that authenticates
 * by seeding `localStorage.rigrun_backend_bearer_token` gets a green dev run and
 * a 401 on every authenticated route packaged. That cost lane 60A a whole run.
 *
 * THE PACKAGED ROUTE, recorded here so the next lane does not rediscover it:
 *
 *     await window.rigrun.auth.loginLocal()   ->  { session: { accessToken } }
 *
 * then pass that token, or call `setTokenAccessor(() => token)`.
 */
export function getToken(): string | null {
  const fromAccessor = globalTokenAccessor?.() ?? null;
  if (fromAccessor) return fromAccessor;
  // Browser fallback: pre-shared bearer token from localStorage
  if (typeof window !== 'undefined' && !('rigrun' in window)) {
    return localStorage.getItem('rigrun_backend_bearer_token');
  }
  return null;
}

/**
 * Cache for the pre-shared remote bearer token. Loaded on first use from
 * encrypted preferences (Electron safeStorage via `window.rigrun`).
 * Used when the user has configured a remote operator-owned backend
 * during onboarding — the token is entered once, then every subsequent
 * apiFetch picks it up automatically.
 *
 * Falls back to getToken() (JWT login) if no pre-shared token is set,
 * preserving existing behaviour.
 */
let _cachedBearerToken: string | null | undefined; // undefined = not yet loaded

async function loadBearerTokenOnce(): Promise<string | null> {
  if (_cachedBearerToken !== undefined) return _cachedBearerToken;
  if (typeof window !== 'undefined' && 'rigrun' in window) {
    try {
      const anyWin = window as unknown as { rigrun: { preferences: { get: (k: string) => Promise<string | null> } } };
      const stored = await anyWin.rigrun.preferences.get('backend_bearer_token');
      _cachedBearerToken = stored || null;
      return _cachedBearerToken;
    } catch {
      _cachedBearerToken = null;
      return null;
    }
  }
  // Browser fallback: check localStorage
  if (typeof window !== 'undefined') {
    const stored = localStorage.getItem('rigrun_backend_bearer_token');
    _cachedBearerToken = stored || null;
    return _cachedBearerToken;
  }
  _cachedBearerToken = null;
  return null;
}

/**
 * Clear the cached bearer token. Call after logout or after the user
 * changes the remote backend configuration so the next request re-reads
 * preferences.
 */
export function invalidateBearerTokenCache(): void {
  _cachedBearerToken = undefined;
}

/**
 * Resolve the effective auth token. Order:
 *   1. Pre-shared remote bearer token from preferences (operator-owned server)
 *   2. JWT from globalTokenAccessor (login flow)
 *   3. null
 */
export async function getBearerToken(): Promise<string | null> {
  const preShared = await loadBearerTokenOnce();
  if (preShared) return preShared;
  return getToken();
}

// ---------------------------------------------------------------------------
// 401 handler & token refresh (NET-F05)
// ---------------------------------------------------------------------------

/**
 * Optional global handler for 401 Unauthorized responses (e.g., trigger
 * token refresh or force logout). Set once at app initialization.
 */
let globalOnUnauthorized: (() => void) | null = null;

export function setOnUnauthorized(handler: () => void): void {
  globalOnUnauthorized = handler;
}

/**
 * Optional async token refresh function. When set, 401 responses will
 * attempt a token refresh before falling back to the unauthorized handler.
 * Should return the new access token, or null if refresh failed.
 */
let globalTokenRefresh: (() => Promise<string | null>) | null = null;

export function setTokenRefresh(refresh: () => Promise<string | null>): void {
  globalTokenRefresh = refresh;
}

/**
 * Mutex to prevent concurrent token refresh attempts (NET-F05).
 * When a refresh is in progress, subsequent 401 handlers wait for
 * the same refresh promise instead of firing multiple refreshes.
 */
let activeRefreshPromise: Promise<string | null> | null = null;

async function attemptTokenRefresh(): Promise<string | null> {
  if (!globalTokenRefresh) return null;

  // If a refresh is already in progress, wait for it
  if (activeRefreshPromise) {
    return activeRefreshPromise;
  }

  activeRefreshPromise = globalTokenRefresh().finally(() => {
    activeRefreshPromise = null;
  });

  return activeRefreshPromise;
}

/**
 * Public wrapper around the internal mutex-protected token refresh.
 * Used by SSE streaming paths that can't go through apiFetch's own 401
 * handler — streaming errors surface via onError callbacks, and the
 * caller needs to recreate the stream with fresh auth headers.
 *
 * Returns the new access token, or null when refresh is unavailable
 * or fails.
 */
export async function refreshAuthToken(): Promise<string | null> {
  return attemptTokenRefresh();
}

// ---------------------------------------------------------------------------
// Retry helpers (NET-F04)
// ---------------------------------------------------------------------------

/**
 * Returns true if the status code indicates a retryable server error.
 *
 * FINISH.md P3-206 / P3-203. This used to read `status >= 500 && status <= 599`
 * -- a SECOND implementation of a policy `packages/network/src/retry.ts`
 * already owned, and the two disagreed. retry.ts ENUMERATES [500, 502, 503,
 * 504]; this range swept in 501 Not Implemented, so an unimplemented endpoint
 * was re-requested three times for ~7s of backoff before the error surfaced --
 * a statement about server capability retried as though it might come out
 * differently. 35.5D had to carry `{ timeout: 15_000 }` on two transport tests
 * to work around it.
 *
 * There is no local policy left to diverge from: the set comes from
 * DEFAULT_RETRY_CONFIG, so a hardening change to retryable statuses lands once.
 */
function isRetryableStatus(status: number): boolean {
  return isRetryableHttpStatus(status, DEFAULT_RETRY_CONFIG);
}

/**
 * Returns true if the request method is safe to retry automatically.
 * Only GET and HEAD are unconditionally retryable. Non-idempotent methods
 * (POST, PUT, DELETE, PATCH) are NOT retried to prevent duplicate side effects.
 */
function isRetryableMethod(method: string | undefined): boolean {
  const upper = (method ?? 'GET').toUpperCase();
  return !NON_IDEMPOTENT_METHODS.has(upper);
}

/**
 * Sleep for a given number of milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// apiFetch
// ---------------------------------------------------------------------------

export interface ApiFetchOptions extends Omit<RequestInit, 'headers'> {
  /** Auth token. Falls back to globalTokenAccessor if not provided. */
  token?: string | null;
  /** Extra headers merged on top of defaults. */
  headers?: Record<string, string>;
  /**
   * If true, do NOT set the default Content-Type header. Useful for
   * multipart/form-data where the browser must set the boundary.
   */
  skipContentType?: boolean;
  /**
   * Request timeout in milliseconds. Defaults to DEFAULT_TIMEOUT_MS (30s).
   * For streaming requests, use STREAMING_TIMEOUT_MS (120s).
   */
  timeoutMs?: number;
  /**
   * If true, this is a streaming request and will use the longer timeout.
   */
  streaming?: boolean;
  /**
   * Override the default API_BASE for this request. Use getFileApiBase() for
   * file upload endpoints that live under /v1/ instead of /api/v1/.
   */
  baseUrl?: string;
}

/**
 * Build common headers and resolve the token for a request.
 */
function buildRequestHeaders(
  token: string | null | undefined,
  extraHeaders: Record<string, string> | undefined,
  skipContentType: boolean | undefined,
): Record<string, string> {
  const resolvedToken = token ?? globalTokenAccessor?.() ?? null;
  const finalHeaders: Record<string, string> = {};

  if (!skipContentType) {
    finalHeaders['Content-Type'] = 'application/json';
  }

  if (resolvedToken) {
    finalHeaders['Authorization'] = `Bearer ${resolvedToken}`;
  }

  // Merge caller-supplied headers last so they can override defaults
  if (extraHeaders) {
    Object.assign(finalHeaders, extraHeaders);
  }

  return finalHeaders;
}

/**
 * Authenticated fetch wrapper. Adds Authorization and Content-Type headers
 * to every request, handles 401 responses with automatic token refresh,
 * adds request timeouts (NET-F03), retry with backoff (NET-F04),
 * and sanitized error responses (NET-F01).
 *
 * @param path  - API path (relative to API_BASE, e.g., '/conversations')
 * @param opts  - Fetch options plus optional `token` and `skipContentType`
 * @returns       Parsed JSON response typed as `T`
 */
export async function apiFetch<T = unknown>(
  path: string,
  opts: ApiFetchOptions = {},
): Promise<T> {
  const {
    token: explicitToken,
    headers: extraHeaders,
    skipContentType,
    timeoutMs,
    streaming,
    baseUrl,
    ...fetchInit
  } = opts;

  const effectiveBase = baseUrl ?? getApiBaseLive();
  const effectiveTimeout = timeoutMs ?? (streaming ? STREAMING_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const canRetry = isRetryableMethod(fetchInit.method);

  let lastError: Error | null = null;
  const maxAttempts = canRetry ? MAX_RETRIES : 0;

  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    // NET-F03: Create a fresh AbortSignal.timeout for each attempt.
    // BUG FIX: When the caller provides their own signal, combine it with a
    // fresh per-attempt timeout using AbortSignal.any(). Previously the caller's
    // signal was reused across all retry attempts — if it was an
    // AbortSignal.timeout(), the clock kept ticking across retries, giving later
    // attempts progressively less time (or zero if already aborted).
    const timeoutSignal = AbortSignal.timeout(effectiveTimeout);
    const signal = fetchInit.signal
      ? AbortSignal.any([fetchInit.signal, timeoutSignal])
      : timeoutSignal;

    // Resolve effective token: caller-provided > pre-shared remote bearer > JWT
    const effectiveToken = explicitToken ?? (await getBearerToken());
    const finalHeaders = buildRequestHeaders(effectiveToken, extraHeaders, skipContentType);

    let res: Response;
    try {
      res = await fetch(`${effectiveBase}${path}`, {
        ...fetchInit,
        headers: finalHeaders,
        signal,
      });
    } catch (err) {
      // Network error or timeout — retryable
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxAttempts) {
        await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
        continue;
      }
      // Sanitize the error message for the caller
      if (lastError.name === 'TimeoutError' || lastError.name === 'AbortError') {
        throw abortShapedError(lastError.name);
      }
      throw new Error('Network error. Please check your connection and try again.');
    }

    // NET-F05: Handle 401 Unauthorized with token refresh
    if (res.status === 401) {
      const newToken = await attemptTokenRefresh();
      if (newToken) {
        // Retry the original request with the refreshed token
        const refreshedHeaders = buildRequestHeaders(newToken, extraHeaders, skipContentType);
        // BUG FIX: Create a fresh timeout signal for the retry (same fix as above).
        const retryTimeoutSignal = AbortSignal.timeout(effectiveTimeout);
        const retrySignal = fetchInit.signal
          ? AbortSignal.any([fetchInit.signal, retryTimeoutSignal])
          : retryTimeoutSignal;
        try {
          const retryRes = await fetch(`${effectiveBase}${path}`, {
            ...fetchInit,
            headers: refreshedHeaders,
            signal: retrySignal,
          });
          if (retryRes.ok) {
            if (retryRes.status === 204) return undefined as T;
            return retryRes.json() as Promise<T>;
          }
          // If retry also fails with 401, fall through to unauthorized handler
          if (retryRes.status === 401) {
            globalOnUnauthorized?.();
            throw apiErrorFrom(401, clientFailure('Token refresh succeeded but request still unauthorized'));
          }
          // Other error on retry — carry the server's own words if it sent any.
          throw apiErrorFrom(retryRes.status, await readServerFailure(retryRes));
        } catch (retryErr) {
          // FINISH.md P0-462. This was `retryErr.message.startsWith('Authentication')`
          // — a control-flow decision made by string-matching one of the eleven
          // canned sentences. It is a call site written AROUND the shredder, and
          // it had two faults even before the shredder stopped: a genuine 403 or
          // 500 from the retry was swallowed and re-reported as a 401 refresh
          // failure (its message does not begin with "Authentication"), and the
          // moment a real server message reaches this Error the match stops
          // firing for 401 too. `status` is the fact; the sentence is prose.
          if (apiErrorStatus(retryErr) !== undefined) {
            throw retryErr;
          }
          // A genuine network error during the retry — nothing HTTP happened.
          globalOnUnauthorized?.();
          throw apiErrorFrom(401, clientFailure('Failed to retry after token refresh'));
        }
      }
      // No refresh function or refresh failed — invoke unauthorized handler
      globalOnUnauthorized?.();
      throw apiErrorFrom(401, clientFailure('Token refresh unavailable or failed'));
    }

    // NET-F04: Retry on 5xx server errors (only for safe methods)
    if (!res.ok && isRetryableStatus(res.status) && canRetry && attempt < maxAttempts) {
      await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
      continue;
    }

    if (!res.ok) {
      const failure = await readServerFailure(res);
      const err = apiErrorFrom(res.status, failure);
      // Show toast notification for non-auth server errors.
      //
      // FINISH.md P0-462: this used to pass the RAW body — `detail` straight
      // off the wire, unparsed and unredacted — to the toast, for exactly the
      // >= 500 class most likely to carry a stack trace, six lines above the
      // call that "sanitized" the same body out of the thrown error. The two
      // surfaces disagreed about the same response. They now show the same
      // text, and it is the vetted first-party text or the canned sentence.
      //
      // FINISH.md P3-1281 — `suppressErrorToast` REMOVED, not documented.
      //
      // Wave 56 added it as a per-caller opt-out and stated the risk in the
      // same breath: "options on primitives are how a second front door gets
      // built one caller at a time." It had one caller, and its own doc comment
      // contained the argument against it. The caller was image generation,
      // whose refusal the 2026-09-15 audit called the best sentence in the
      // product; the reason it needed an opt-out is that `apiFetch` was
      // toasting a status the SERVER designed as an answer.
      //
      // `urn:rigrun:error:capability:not_configured` is 501 on purpose, and
      // `problems_capability.go` argues the choice: "503 says try again
      // shortly. Nothing about waiting will make an unconfigured backend
      // appear." A designed refusal that names its own remedy is not a server
      // error, and a red toast is the wrong surface for it no matter which
      // caller asked. So the rule is keyed on what the SERVER said rather than
      // on what the caller remembered to pass, which is the only version of it
      // that is also true for callers not yet written.
      //
      // Narrow deliberately: this is the typed problem, not the bare status.
      // `server.go:8601`'s untyped 501 "Backend does not support model pulling"
      // has nowhere else to appear and still toasts.
      if (res.status >= 500 && failure.problemType !== CAPABILITY_NOT_CONFIGURED) {
        try {
          const { useToastStore } = await import('@/stores/toastStore');
          useToastStore.getState().addToast('error', err.message);
        } catch { /* toast store may not be available during SSR */ }
      }
      throw err;
    }

    // 204 No Content
    if (res.status === 204) return undefined as T;

    return res.json() as Promise<T>;
  }

  // Exhausted all retries
  throw lastError ?? new Error('Request failed after all retries. Please try again.');
}

// ---------------------------------------------------------------------------
// apiFetchRaw — for non-JSON responses (e.g., blob downloads)
// ---------------------------------------------------------------------------

/**
 * Authenticated fetch that returns the raw Response object instead of
 * parsing JSON. Use this for endpoints that return binary data (file
 * downloads, exports, etc.).
 *
 * NET-F01: Error responses are sanitized (no server details leaked).
 * NET-F03: Request timeout enforced via AbortSignal.timeout.
 * NET-F04: Retry with backoff for 5xx errors (safe methods only).
 * NET-F05: Automatic 401 token refresh.
 */
export async function apiFetchRaw(
  path: string,
  opts: ApiFetchOptions = {},
): Promise<Response> {
  const {
    token: explicitToken,
    headers: extraHeaders,
    skipContentType,
    timeoutMs,
    streaming,
    baseUrl,
    ...fetchInit
  } = opts;

  const effectiveBase = baseUrl ?? getApiBaseLive();
  const effectiveTimeout = timeoutMs ?? (streaming ? STREAMING_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const canRetry = isRetryableMethod(fetchInit.method);

  let lastError: Error | null = null;
  const maxAttempts = canRetry ? MAX_RETRIES : 0;

  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    // BUG FIX: Same as apiFetch — create a fresh timeout per attempt and
    // combine with the caller's signal to prevent stale timeouts across retries.
    const rawTimeoutSignal = AbortSignal.timeout(effectiveTimeout);
    const signal = fetchInit.signal
      ? AbortSignal.any([fetchInit.signal, rawTimeoutSignal])
      : rawTimeoutSignal;
    // Resolve effective token: caller-provided > pre-shared remote bearer > JWT
    const effectiveToken = explicitToken ?? (await getBearerToken());
    const finalHeaders = buildRequestHeaders(effectiveToken, extraHeaders, skipContentType);

    let res: Response;
    try {
      res = await fetch(`${effectiveBase}${path}`, {
        ...fetchInit,
        headers: finalHeaders,
        signal,
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxAttempts) {
        await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
        continue;
      }
      if (lastError.name === 'TimeoutError' || lastError.name === 'AbortError') {
        throw abortShapedError(lastError.name);
      }
      throw new Error('Network error. Please check your connection and try again.');
    }

    // NET-F05: Handle 401 with token refresh
    if (res.status === 401) {
      const newToken = await attemptTokenRefresh();
      if (newToken) {
        const refreshedHeaders = buildRequestHeaders(newToken, extraHeaders, skipContentType);
        const rawRetryTimeoutSignal = AbortSignal.timeout(effectiveTimeout);
        const retrySignal = fetchInit.signal
          ? AbortSignal.any([fetchInit.signal, rawRetryTimeoutSignal])
          : rawRetryTimeoutSignal;
        try {
          const retryRes = await fetch(`${effectiveBase}${path}`, {
            ...fetchInit,
            headers: refreshedHeaders,
            signal: retrySignal,
          });
          if (retryRes.ok) return retryRes;
          if (retryRes.status === 401) {
            globalOnUnauthorized?.();
            throw apiErrorFrom(401, clientFailure('Token refresh succeeded but request still unauthorized'));
          }
          throw apiErrorFrom(retryRes.status, await readServerFailure(retryRes));
        } catch (retryErr) {
          // See the identical block in apiFetch: P0-462 replaced a
          // message-prefix match with the status, which is the fact.
          if (apiErrorStatus(retryErr) !== undefined) {
            throw retryErr;
          }
          globalOnUnauthorized?.();
          throw apiErrorFrom(401, clientFailure('Failed to retry after token refresh'));
        }
      }
      globalOnUnauthorized?.();
      // This 401 is this client's own conclusion (no refresh was possible), not
      // something the server explained, so it keeps the canned sentence.
      throw apiErrorFrom(401, clientFailure('Unauthorized'));
    }

    // NET-F04: Retry on 5xx (safe methods only)
    if (!res.ok && isRetryableStatus(res.status) && canRetry && attempt < maxAttempts) {
      await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
      continue;
    }

    if (!res.ok) {
      // P0-462: the body is read once and classified by envelope. A body that
      // is not one of this product's two error envelopes still gets the canned
      // sentence — that is the NET-F01 case, and it is preserved.
      throw apiErrorFrom(res.status, await readServerFailure(res));
    }

    return res;
  }

  throw lastError ?? new Error('Request failed after all retries. Please try again.');
}

// ---------------------------------------------------------------------------
// Authenticated XHR helper (for upload progress tracking)
// ---------------------------------------------------------------------------

/**
 * Set auth headers on an XMLHttpRequest. Use this for XHR-based uploads
 * where fetch() does not support upload progress events.
 */
export function setXHRAuthHeaders(
  xhr: XMLHttpRequest,
  token?: string | null,
): void {
  const resolvedToken = token ?? globalTokenAccessor?.() ?? null;
  if (resolvedToken) {
    xhr.setRequestHeader('Authorization', `Bearer ${resolvedToken}`);
  }
}
