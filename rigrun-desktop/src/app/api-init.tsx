// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useEffect } from 'react';
import { useAuth, getSharedAuthSnapshot } from '@/hooks/useAuth';
import { setTokenAccessor, setOnUnauthorized, setTokenRefresh } from '@/lib/api';

/**
 * Invisible component that wires the shared API client (`@/lib/api`) to the
 * current auth session. Must be rendered inside ElectronProvider so the IPC
 * bridge is available.
 *
 * - Sets the global token accessor so every `apiFetch` call automatically
 *   carries the current access token.
 * - Sets the 401 handler to force-logout via the auth state machine.
 * - Sets the token refresh function to request a new token via IPC.
 *
 * FINISH.md P3-37. Two things were wrong and they compounded.
 *
 * (1) `useAuth` handed every caller a PRIVATE AuthStateMachine, so the session
 *     read here was one that never received LOGIN_SUCCESS and the accessor this
 *     component installed was `() => null`. `useAuth` now owns a single shared
 *     machine, so the session below is the same one `page.tsx` signs in.
 *
 * (2) `page.tsx` wrote the SAME three module-level globals with near-identical
 *     code. Two writers to one global resolved by effect ordering -- this
 *     component is a sibling of `{children}` in layout.tsx and therefore ran
 *     first, so page.tsx's copy happened to land last and happened to be the
 *     correct one. That duplicate is gone; this is the only writer. It has to
 *     live here rather than in page.tsx because layout.tsx renders it on EVERY
 *     route: `/artifacts` calls `apiFetch` and never mounts page.tsx at all,
 *     so with the wiring in page.tsx that route had no token accessor.
 *
 * The accessor asks the shared machine at call time rather than closing over a
 * `session` value, so it is installed exactly once and can never be stale. The
 * old `[session]` dependency is the shape that lets a stale closure survive:
 * with a machine that never logged in, `session` never changed, so the effect
 * never re-fired and `() => null` was the app's token accessor for good.
 */
export function ApiInit() {
  const { logout } = useAuth();

  // Set the token accessor, the 401 handler and the token refresh function once
  // on mount. `logout` is memoized against a module-constant machine, so this
  // effect runs exactly once.
  useEffect(() => {
    // Provide the current access token to every apiFetch / apiFetchRaw call.
    setTokenAccessor(() => getSharedAuthSnapshot().session?.accessToken ?? null);

    setOnUnauthorized(() => {
      logout();
    });

    setTokenRefresh(async () => {
      if (typeof window === 'undefined') return null;
      const win = window as unknown as {
        rigrun?: {
          auth?: {
            refreshToken: () => Promise<{
              success: boolean;
              accessToken?: string;
              refreshToken?: string;
              expiresAt?: number;
            }>;
          };
        };
      };
      const authIPC = win.rigrun?.auth;
      if (!authIPC) return null;

      try {
        const result = await authIPC.refreshToken();
        if (result?.success && result.accessToken) {
          return result.accessToken;
        }
        return null;
      } catch {
        return null;
      }
    });
  }, [logout]);

  return null;
}
