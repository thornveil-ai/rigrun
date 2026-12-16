// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useEffect } from 'react';
import {
  initAnalytics,
  trackSessionStart,
  trackSessionEnd,
} from '@/lib/analytics';

/**
 * Invisible component that initializes local analytics on app start.
 *
 * - Calls `initAnalytics()` to read the opt-in flag and bump the app open counter.
 * - Starts session tracking (tracks focus/blur for session duration).
 * - Cleans up on unmount / page unload.
 *
 * Render this once inside the root layout.
 */
export function AnalyticsInit() {
  useEffect(() => {
    initAnalytics();
    trackSessionStart();

    const handleBeforeUnload = () => {
      trackSessionEnd();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        trackSessionEnd();
      } else if (document.visibilityState === 'visible') {
        trackSessionStart();
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      trackSessionEnd();
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  return null;
}
