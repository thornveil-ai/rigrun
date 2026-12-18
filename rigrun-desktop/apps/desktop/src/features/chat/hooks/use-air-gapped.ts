// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';

// ---------------------------------------------------------------------------
// useAirGapped (FINISH.md P3-134)
//
// Air-gapped / paranoid mode as the COMPOSER needs to see it.
//
// There is no store for this. The sidebar shield and Settings -> Routing each
// keep their own useState and stay in step by dispatching a
// `paranoid-mode-changed` CustomEvent on window; whoever needs the value reads
// /routing/config once and then listens. This hook is the third participant in
// that convention rather than a fourth mechanism, because the composer must
// react the instant the shield is clicked -- a badge that says "will reach the
// internet" one click after the user turned the internet off is worse than no
// badge at all.
//
// The initial read fails soft to `false`. That direction is deliberate: an
// unreachable backend must not make the composer claim egress is BLOCKED when
// nothing has said so. Not knowing shows the egress warning, which is the
// answer that makes the user look rather than relax. The server gate is what
// actually refuses the search either way.
// ---------------------------------------------------------------------------

/** The event both the sidebar shield and Settings -> Routing broadcast on. */
export const PARANOID_MODE_EVENT = 'paranoid-mode-changed';

export function useAirGapped(): boolean {
  const [airGapped, setAirGapped] = useState(false);
  /**
   * An event has arrived, so the in-flight config read is stale.
   *
   * Without this the two sources race and the OLDER one wins: the shield's
   * toggle is synchronous, the initial GET /routing/config is not, and a
   * request issued before the click resolves after it — putting the egress
   * warning back on a machine the user has just taken offline. Same shape as
   * the defect this hook exists to surface, one layer down.
   */
  const supersededRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    apiFetch<{ paranoid_mode?: boolean }>('/routing/config')
      .then((cfg) => {
        if (cancelled || supersededRef.current) return;
        setAirGapped(cfg?.paranoid_mode === true);
      })
      .catch(() => {
        /* see header: not knowing is not the same as knowing it is off */
      });

    const handler = (e: Event) => {
      supersededRef.current = true;
      setAirGapped((e as CustomEvent<boolean>).detail === true);
    };
    window.addEventListener(PARANOID_MODE_EVENT, handler);
    return () => {
      cancelled = true;
      window.removeEventListener(PARANOID_MODE_EVENT, handler);
    };
  }, []);

  return airGapped;
}
