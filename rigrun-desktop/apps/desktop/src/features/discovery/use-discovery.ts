// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  getDiscoveryTransport,
  readTailscaleConsent,
  serverTailscaleConsent,
  subscribeTailscaleConsent,
  writeTailscaleConsent,
  type DiscoveryFailure,
  type TailscaleConsent,
} from './discovery-client';
import type { DiscoveryReport, DiscoverySource } from './probe-contract';

// ---------------------------------------------------------------------------
// State for the discovery ledger.
//
// ref-absent: _private_docs/INFERENCE-DISCOVERY-DESIGN.md — internal design note,
//   gitignored; cited for provenance. All four rules are stated in full below.
// Four things this hook is careful about, each of them a rule from
// _private_docs/INFERENCE-DISCOVERY-DESIGN.md rather than a preference:
//
//   1. The last report stays on screen during a re-probe. Blanking the ledger
//      while it refreshes turns "here is what we know, being refreshed" into
//      "nothing is here", which is a worse claim than a stale one.
//   2. `sweeping` carries WHICH sources are being swept and WHEN it started, so
//      the UI can say what is happening instead of showing a disabled
//      "Checking...". P3-200 measured that exact control parked for ~25
//      seconds with no explanation on the Ready screen.
//   3. Tailscale is never in the default sweep set. It is added only when
//      consent is granted, and the grant is a separate call.
//   4. A failed sweep does not discard the previous report. The failure is
//      shown alongside it, because "the last sweep failed" and "there is
//      nothing here" are different facts.
// ---------------------------------------------------------------------------

export type DiscoveryPhase =
  /** Reading whatever report the backend already holds. */
  | 'loading'
  /** A sweep is in flight. */
  | 'sweeping'
  /** Not sweeping; `report` and/or `failure` describe what is known. */
  | 'settled';

export interface DiscoveryState {
  phase: DiscoveryPhase;
  /** The most recent report received, or null if none ever arrived. */
  report: DiscoveryReport | null;
  /** The most recent failure, or null. Coexists with `report` on purpose. */
  failure: DiscoveryFailure | null;
  /** Sources of the sweep in flight. Empty when not sweeping. */
  sweeping: DiscoverySource[];
  /** `Date.now()` when the sweep in flight started. */
  sweepStartedAt: number | null;
}

export interface DiscoveryControls extends DiscoveryState {
  /**
   * Whether the tailnet sweep is on. Read from localStorage through
   * `useSyncExternalStore`, NOT held in `DiscoveryState` -- it is a persisted
   * preference that outlives any one mount, and copying it into component
   * state is how two ledgers come to disagree about what the user consented to.
   */
  tailscaleConsent: TailscaleConsent;
  /** Sweep the sources the user has consented to. */
  sweep: () => void;
  /** Grant or revoke the tailnet sweep. Granting immediately sweeps. */
  setTailscaleConsent: (value: boolean) => void;
}

/**
 * Sources swept without asking.
 *
 * Local only. `cloud` is included because probing a provider the user has
 * already given a key to is not a new disclosure -- and when there is no key
 * the backend reports "no key configured", which is the line section 3.3
 * prints. `lan` is absent: it is a subnet scan, off by default, and nothing in
 * this wave turns it on.
 */
export const DEFAULT_SOURCES: DiscoverySource[] = ['local', 'configured', 'cloud'];

export function sourcesFor(consent: TailscaleConsent): DiscoverySource[] {
  return consent === true ? [...DEFAULT_SOURCES, 'tailscale'] : [...DEFAULT_SOURCES];
}

export function useDiscovery(): DiscoveryControls {
  const [state, setState] = useState<DiscoveryState>({
    phase: 'loading',
    report: null,
    failure: null,
    sweeping: [],
    sweepStartedAt: null,
  });

  const alive = useRef(true);
  const inFlight = useRef<AbortController | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      inFlight.current?.abort();
    };
  }, []);

  // Consent is READ FROM localStorage, not copied into state.
  //
  // It lives outside React, so `useSyncExternalStore` is the mechanism for it.
  // The two alternatives are both wrong here and both were tried: a lazy
  // `useState` initialiser cannot run during the Next prerender and hydrates to
  // a different answer than the client's first render, and a setState inside a
  // mount effect is the cascading render `react-hooks/set-state-in-effect`
  // rejects. This also means a second ledger mounted elsewhere sees a consent
  // change immediately, rather than holding its own stale copy.
  const tailscaleConsent = useSyncExternalStore(
    subscribeTailscaleConsent,
    readTailscaleConsent,
    serverTailscaleConsent,
  );

  // The stored report, on mount. This is the one that is allowed to be stale --
  // and the UI says so, per section 2 rule 4.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const result = await getDiscoveryTransport().latest();
      if (cancelled || !alive.current) return;
      setState((s) =>
        result.ok
          ? { ...s, phase: 'settled', report: result.report, failure: null }
          : { ...s, phase: 'settled', failure: result.failure },
      );
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const runSweep = useCallback((sources: DiscoverySource[]) => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;

    setState((s) => ({
      ...s,
      phase: 'sweeping',
      sweeping: sources,
      sweepStartedAt: Date.now(),
    }));

    void (async () => {
      const result = await getDiscoveryTransport().sweep(sources, controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      setState((s) => ({
        ...s,
        phase: 'settled',
        sweeping: [],
        sweepStartedAt: null,
        // A failed sweep keeps the previous report on screen. It is older than
        // it was a moment ago and the ledger labels it accordingly; it is not
        // less true.
        report: result.ok ? result.report : s.report,
        failure: result.ok ? null : result.failure,
      }));
    })();
  }, []);

  const sweep = useCallback(() => {
    runSweep(sourcesFor(tailscaleConsent));
  }, [runSweep, tailscaleConsent]);

  const setTailscaleConsent = useCallback(
    (value: boolean) => {
      // The write notifies the store, which re-renders this hook with the new
      // value. `runSweep` below is passed the value directly rather than
      // waiting for that round trip: granting sweeps immediately, because the
      // user pressed a button that says "probe my tailnet", and making them
      // press a second one to make it happen is how a consent panel becomes a
      // dead control.
      writeTailscaleConsent(value);
      if (value) runSweep(sourcesFor(true));
    },
    [runSweep],
  );

  return { ...state, tailscaleConsent, sweep, setTailscaleConsent };
}
