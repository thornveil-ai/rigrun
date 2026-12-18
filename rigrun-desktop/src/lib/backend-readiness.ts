// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

// ---------------------------------------------------------------------------
// The renderer's view of what the backend is doing.
//
// FINISH.md P0-161. This is a SUBSCRIPTION, not a poll, and the difference is
// the bug it removes. page.tsx's auth probe polls `/v1/desktop/config` five
// times a second apart and then twenty-four times five seconds apart — a budget
// of about 125 seconds — and when that budget runs out it STOPS ASKING, for the
// life of the window. A server measured at 175 seconds of cold startup outlives
// it, and the user is left on a sign-in form with no recovery short of reloading
// the window.
//
// A subscription has no budget to run out of. The main process watches for as
// long as the app runs and pushes every change; this file is a thin
// useSyncExternalStore over that push.
//
// NO POLLING FALLBACK for the browser. Outside Electron there is no
// window.rigrun, so there is no local server this app started, and inventing a
// readiness state for one would be asserting something nobody measured. The
// state stays null, which callers read as "not applicable" — the same shape
// `getBackendReadiness()` uses in the main process for "nobody has looked yet".
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from 'react';

// THE SHAPE HAS ONE DECLARATION, AND IT IS NOT HERE -- FINISH.md P0-2007.
// See electron/preload/api.ts. This file used to carry a third copy of
// BackendReadiness; re-exported rather than merely imported so that callers
// importing the type from '@/lib/backend-readiness' keep working. The import is
// type-only and preload/api.ts has no runtime exports at all, so nothing from
// the preload bundle reaches the renderer.
export type { BackendReadiness, BackendReadinessState } from '../../electron/preload/api';
import type { BackendReadiness } from '../../electron/preload/api';

interface ReadinessIPC {
  getReadiness: () => Promise<BackendReadiness | null>;
  onReadinessChange: (cb: (r: BackendReadiness) => void) => () => void;
}

function ipc(): ReadinessIPC | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { rigrun?: { backend?: Partial<ReadinessIPC> } };
  const b = win.rigrun?.backend;
  if (!b || typeof b.getReadiness !== 'function' || typeof b.onReadinessChange !== 'function') {
    return null;
  }
  return b as ReadinessIPC;
}

// Module-level, for the same reason the auth machine is (P3-37): every consumer
// of this hook must observe the SAME state. A per-component store would give
// each caller its own subscription and its own idea of whether the backend is
// up, and only one of them would be right by accident of mount order.
let snapshot: BackendReadiness | null = null;
let subscribers: Array<() => void> = [];
let bridgeStop: (() => void) | null = null;

function set(next: BackendReadiness | null): void {
  // Identity must be stable between equal states or useSyncExternalStore
  // re-renders forever.
  if (
    snapshot &&
    next &&
    snapshot.state === next.state &&
    snapshot.stale === next.stale &&
    snapshot.phase === next.phase &&
    snapshot.detail === next.detail &&
    snapshot.url === next.url &&
    snapshot.offendingPort === next.offendingPort &&
    // The elapsed counters tick constantly; a re-render per tick is the point
    // when the screen shows a timer, so they ARE part of the identity.
    snapshot.serverElapsedMs === next.serverElapsedMs &&
    snapshot.watchedMs === next.watchedMs
  ) {
    return;
  }
  snapshot = next;
  for (const s of subscribers) s();
}

function subscribe(onChange: () => void): () => void {
  subscribers.push(onChange);

  if (bridgeStop === null) {
    const bridge = ipc();
    if (bridge) {
      const stop = bridge.onReadinessChange(set);
      bridgeStop = stop;
      // Ask once as well as subscribing. The main process delivers the current
      // state on did-finish-load, but a component mounting after that event has
      // already fired would otherwise wait for a transition that may never come
      // — at 'ready', there is no next one.
      void bridge
        .getReadiness()
        .then((r) => {
          if (r && snapshot === null) set(r);
        })
        .catch(() => {
          /* the subscription is the primary path; a failed first read is not fatal */
        });
    }
  }

  return () => {
    subscribers = subscribers.filter((s) => s !== onChange);
    if (subscribers.length === 0 && bridgeStop) {
      bridgeStop();
      bridgeStop = null;
    }
  };
}

function getSnapshot(): BackendReadiness | null {
  return snapshot;
}

/** Server-side render: nothing has been observed, and saying otherwise would lie. */
function getServerSnapshot(): BackendReadiness | null {
  return null;
}

/**
 * What the backend is doing, or null when nothing has been observed yet.
 *
 * NULL IS AMBIGUOUS ON PURPOSE and callers must not resolve it themselves: it
 * means either "there is no bridge" (a browser) or "the bridge exists and has
 * not reported yet" (the first few hundred milliseconds of every launch). Those
 * need opposite treatment, so ask hasBackendReadinessBridge() which one it is.
 */
export function useBackendReadiness(): BackendReadiness | null {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * Whether this app is the one watching a backend it started.
 *
 * Synchronous and stable for the life of the window — it is the presence of a
 * preload API, not a network fact — which is what makes it usable at mount,
 * before any state has arrived. THAT IS THE POINT: without it, the first render
 * of every launch cannot tell "no server is being watched" from "the watcher
 * has not spoken yet", and the app fires its automatic sign-in into that gap
 * against a server that may not be listening. Which is P0-161.
 */
export function hasBackendReadinessBridge(): boolean {
  return ipc() !== null;
}

/** Test-only: module state outlives a testing-library `cleanup()`. */
export function __resetBackendReadinessStoreForTests(): void {
  if (bridgeStop) bridgeStop();
  bridgeStop = null;
  subscribers = [];
  snapshot = null;
}
