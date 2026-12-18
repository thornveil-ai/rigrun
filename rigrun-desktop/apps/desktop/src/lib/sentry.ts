// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as Sentry from '@sentry/react';

/**
 * Initialize Sentry for the renderer (Next.js) process.
 *
 * Gracefully no-ops when NEXT_PUBLIC_SENTRY_DSN is not set so the app
 * never crashes or logs console errors due to missing configuration.
 */
export function initSentry(): void {
  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return;

  Sentry.init({
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    environment: process.env.NODE_ENV,
    tracesSampleRate: 0.1,
    beforeSend(event) {
      // PII filter — strip email and IP from user context
      if (event.user) {
        delete event.user.ip_address;
        delete event.user.email;
      }
      // Strip full file paths to just filename in stack traces
      if (event.exception?.values) {
        for (const ex of event.exception.values) {
          if (ex.stacktrace?.frames) {
            for (const frame of ex.stacktrace.frames) {
              if (frame.filename) {
                frame.filename = frame.filename.split(/[/\\]/).pop() || frame.filename;
              }
            }
          }
        }
      }
      return event;
    },
  });
}

/**
 * Report an error to Sentry (no-op if Sentry is not initialized).
 */
export function captureException(error: unknown): void {
  Sentry.captureException(error);
}
