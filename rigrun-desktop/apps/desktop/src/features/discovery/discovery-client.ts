// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { apiErrorStatus, apiFetch, getFileApiBase } from '@/lib/api';
import {
  parseDiscoveryReport,
  type DiscoveryReport,
  type DiscoverySource,
} from './probe-contract';

// ---------------------------------------------------------------------------
// Transport for the discovery ledger.
//
// WAITING ON AN HTTP ROUTE, AND SAYING SO.
//
// 35.5A's producer is real and landed: `go-server/internal/discovery` exports
// `Sweep`, `DefaultSweeper`, `ProbeResult.AnsweringModels`, `LocalPorts`,
// `RemotePorts`. 35.5B's consumer is real too: `internal/cli/doctor_inference.go`
// builds an `InferenceReport` and `rigrun doctor --json` prints it.
//
// What does NOT exist is an HTTP route. `internal/server/server.go` registers
// no `/v1/discovery`, and `openapi.yaml` declares no discovery operation, so
// there is currently nothing for a renderer to call. The shape below is
// therefore NOT invented: `parseDiscoveryReport` reads `cli.InferenceReport`
// field for field, which is what the endpoint should return when it lands.
// Wiring is then a one-line change of nothing at all -- `httpTransport` starts
// getting 200s instead of 404s and the ledger renders.
//
// It does NOT probe anything itself, and will not. A second probe
// implementation in the renderer is precisely the defect section 2 rule 5 is
// about: the backend detected the GPU correctly and the renderer, detecting for
// itself, produced a phantom.
//
// One behaviour is worth stating on its own. When the backend answers 404 or
// 501, that is reported as `unsupported` and rendered as "this backend cannot
// report discovery yet". It is NOT quietly turned into an empty ledger. An
// empty ledger means "swept and found nothing", which is a different and much
// more damaging claim -- it is the claim that sent a user with 96 GB of loaded
// models to a 3.3 GB local default.
// ---------------------------------------------------------------------------

/** The two paths this ledger consumes. Both live under the OpenAI-compatible /v1 prefix. */
export const DISCOVERY_PATH = '/discovery';
export const DISCOVERY_PROBE_PATH = '/discovery/probe';

export type DiscoveryFailureKind =
  /** The backend does not implement discovery yet (404/501). */
  | 'unsupported'
  /** The backend answered, but not with something `parseDiscoveryReport` could read. */
  | 'unreadable'
  /**
   * The backend REFUSED us: 401 or 403. FINISH.md P0-1657.
   *
   * Its own kind, because it used to be folded into `transport` — that arm's
   * comment read "Network, timeout, auth, 5xx" — and the two say opposite
   * things about the machine. A 401 is proof the host is UP and answering;
   * the transport arm renders "Could not reach the backend to run discovery"
   * and "{{url}} did not answer", which is false, and then staples on the
   * detail, which for a 401 is "Authentication required. Please sign in
   * again." The user reads one sentence claiming the backend is unreachable
   * and another telling them to sign in — and on the setup wizard there is
   * nothing to sign in to.
   *
   * This was the FOURTH cause filed against that one string (P0-242, P0-365
   * and P0-1648 are the others), and P0-1657 is right that four causes and
   * one string means the vocabulary needed an owner rather than a fourth
   * patch. So the distinction lives in the TYPE, where the renderer cannot
   * ignore it and a fifth cause cannot quietly rejoin it.
   */
  | 'unauthorized'
  /** Network, timeout, DNS, 5xx — the host genuinely did not answer. */
  | 'transport';

export interface DiscoveryFailure {
  kind: DiscoveryFailureKind;
  /** Where we asked. Printed, so a bug report names the machine that refused. */
  url: string;
  /** Verbatim message from the transport, when there is one. */
  detail: string | null;
}

export type DiscoveryFetchResult =
  | { ok: true; report: DiscoveryReport }
  | { ok: false; failure: DiscoveryFailure };

export interface DiscoveryTransport {
  /** The last report the backend holds, whatever its age. May be stale; the UI says so. */
  latest(signal?: AbortSignal): Promise<DiscoveryFetchResult>;
  /** Run a sweep over exactly these sources and return what it found. */
  sweep(sources: DiscoverySource[], signal?: AbortSignal): Promise<DiscoveryFetchResult>;
}

function urlFor(path: string): string {
  return `${getFileApiBase()}${path}`;
}

function classify(err: unknown, path: string): DiscoveryFailure {
  const status = apiErrorStatus(err);
  const detail = err instanceof Error ? err.message : null;
  if (status === 404 || status === 501) {
    return { kind: 'unsupported', url: urlFor(path), detail };
  }
  // P0-1657. A refusal is not a silence, and it is classified BEFORE the
  // transport fallback — which is exactly where it used to land.
  if (status === 401 || status === 403) {
    return { kind: 'unauthorized', url: urlFor(path), detail };
  }
  return { kind: 'transport', url: urlFor(path), detail };
}

function readReport(raw: unknown, path: string): DiscoveryFetchResult {
  const report = parseDiscoveryReport(raw);
  if (report === null) {
    return {
      ok: false,
      failure: { kind: 'unreadable', url: urlFor(path), detail: null },
    };
  }
  return { ok: true, report };
}

/**
 * How long the renderer waits on a sweep.
 *
 * Section 9 fixes the probe timeout at 45s per model. Four endpoints with
 * three models each is nine minutes in the worst case, which no user will sit
 * through, so this caps the wait at three minutes and the UI reports a timeout
 * as a timeout rather than as "nothing found".
 */
export const SWEEP_TIMEOUT_MS = 180_000;

/**
 * Roughly how long a sweep takes, in seconds, for the "in progress is progress"
 * line. Deliberately a RANGE stated in the copy rather than a countdown: a
 * countdown that runs out while the thing is still working is a second lie.
 */
export const SWEEP_TYPICAL_SECONDS = 30;

/**
 * The real transport.
 *
 * `sweep` is a POST and therefore is NOT retried by apiFetch (POST is in
 * NON_IDEMPOTENT_METHODS). That is correct here: a sweep that timed out may
 * still be running on the backend, and firing three more is how a "discovery"
 * button turns into a port scan of the user's tailnet.
 */
const httpTransport: DiscoveryTransport = {
  async latest(signal) {
    try {
      const raw = await apiFetch<unknown>(DISCOVERY_PATH, {
        baseUrl: getFileApiBase(),
        signal,
      });
      return readReport(raw, DISCOVERY_PATH);
    } catch (err) {
      return { ok: false, failure: classify(err, DISCOVERY_PATH) };
    }
  },

  async sweep(sources, signal) {
    try {
      const raw = await apiFetch<unknown>(DISCOVERY_PROBE_PATH, {
        method: 'POST',
        baseUrl: getFileApiBase(),
        body: JSON.stringify({ sources }),
        // Section 9 fixes the per-model timeout at 45s and a sweep probes
        // several models across several endpoints, so the default 30s request
        // timeout would abort a sweep that is working.
        timeoutMs: SWEEP_TIMEOUT_MS,
        signal,
      });
      return readReport(raw, DISCOVERY_PROBE_PATH);
    } catch (err) {
      return { ok: false, failure: classify(err, DISCOVERY_PROBE_PATH) };
    }
  },
};

let transport: DiscoveryTransport = httpTransport;

export function getDiscoveryTransport(): DiscoveryTransport {
  return transport;
}

/**
 * Swap the transport. Tests use this to drive the REAL ledger component with a
 * fixture, and it is the seam 35.5A's endpoint lands behind: when the backend
 * ships `/v1/discovery`, `httpTransport` starts returning reports and nothing
 * in the UI changes.
 */
export function setDiscoveryTransport(next: DiscoveryTransport): void {
  transport = next;
}

export function resetDiscoveryTransport(): void {
  transport = httpTransport;
}

// ---------------------------------------------------------------------------
// Tailscale consent.
//
// Section 9 decision 1: the sweep is OPT-IN on first run, with one plain
// sentence naming what it does. It probes machines the user owns; that is a
// sentence, not an assumption.
//
// Stored in plain localStorage under the same `rigrun:` prefix as the other
// machine-local preferences (`rigrun:font`, `rigrun:chat-width`,
// `rigrun:i18n:language`). It is a consent flag, not a secret.
// ---------------------------------------------------------------------------

export const TAILSCALE_CONSENT_KEY = 'rigrun:discovery:tailscale';

/**
 * Three states, and the third one matters. `null` is "never asked", which
 * renders as a question. `false` is "asked and declined", which renders as a
 * declined sweep the user can turn on. Collapsing them would make a decline
 * look identical to a fresh profile and re-ask forever.
 */
export type TailscaleConsent = boolean | null;

/**
 * Set only when persisting FAILED. A consent the browser refused to store is
 * still honoured for this session, and reading it back from a store that never
 * accepted it would silently re-ask a user who already answered.
 */
let unpersistedConsent: TailscaleConsent | undefined;

export function readTailscaleConsent(): TailscaleConsent {
  if (unpersistedConsent !== undefined) return unpersistedConsent;
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(TAILSCALE_CONSENT_KEY);
    if (raw === 'granted') return true;
    if (raw === 'declined') return false;
    return null;
  } catch {
    return null;
  }
}

const consentListeners = new Set<() => void>();

/**
 * Subscribe to consent changes.
 *
 * Consent lives in localStorage, which makes it an EXTERNAL system as far as
 * React is concerned, so the hook reads it through `useSyncExternalStore`
 * rather than copying it into state inside an effect. That is not a style
 * preference: `readTailscaleConsent()` cannot run during a server render, so a
 * lazy `useState` initialiser would disagree with the client's first render and
 * hydrate wrong, and a setState-in-effect is a cascading render the linter
 * rejects. This is the third option and the correct one.
 */
export function subscribeTailscaleConsent(onChange: () => void): () => void {
  consentListeners.add(onChange);
  return () => {
    consentListeners.delete(onChange);
  };
}

/** The server snapshot. Nothing is known about consent during a prerender. */
export function serverTailscaleConsent(): TailscaleConsent {
  return null;
}

export function writeTailscaleConsent(value: boolean): void {
  let persisted = false;
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(TAILSCALE_CONSENT_KEY, value ? 'granted' : 'declined');
      persisted = true;
    } catch {
      persisted = false;
    }
  }
  unpersistedConsent = persisted ? undefined : value;
  for (const listener of consentListeners) listener();
}
