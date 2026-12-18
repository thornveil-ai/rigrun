// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useEffect } from 'react';
import { initSentry } from '@/lib/sentry';

/**
 * Invisible client component that initializes Sentry on mount.
 *
 * Placed in the root layout so crash reporting is active before any
 * user-facing components render. Gracefully no-ops when the
 * NEXT_PUBLIC_SENTRY_DSN environment variable is not set.
 */
export function SentryInit() {
  useEffect(() => {
    initSentry();
  }, []);

  return null;
}
