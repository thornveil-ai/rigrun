// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Lighthouse CI configuration for RigRun Desktop (Next.js static export).
 *
 * The Next.js app is built as a static export (output: 'export') into the
 * out/ directory. Lighthouse CI serves it via its own static server and
 * audits the entry page for performance and accessibility regressions.
 *
 * Thresholds:
 *   - Performance  > 0.80  (80%)
 *   - Accessibility > 0.90  (90%)
 *
 * @see https://github.com/GoogleChrome/lighthouse-ci/blob/main/docs/configuration.md
 */
module.exports = {
  ci: {
    collect: {
      // Serve the static export directory
      staticDistDir: './out',
      // Number of Lighthouse runs per URL (median is used for assertions)
      numberOfRuns: 3,
      settings: {
        // Desktop preset — this is an Electron app, not a mobile web page
        preset: 'desktop',
        // Skip checks that don't apply to a locally-served Electron shell
        skipAudits: [
          'is-on-https',           // Electron loads via file:// or localhost
          'redirects-http',        // No HTTPS redirect needed locally
          'service-worker',        // Not applicable for Electron
          'installable-manifest',  // Not a PWA
          'maskable-icon',         // Not a PWA
          'splash-screen',         // Not a PWA
        ],
      },
    },
    assert: {
      assertions: {
        // --- Core score gates ---
        'categories:performance': ['error', { minScore: 0.80 }],
        'categories:accessibility': ['error', { minScore: 0.90 }],
        // Advisory — track but don't block CI
        'categories:best-practices': ['warn', { minScore: 0.80 }],
        'categories:seo': 'off', // Not relevant for a desktop app
      },
    },
    upload: {
      // Use temporary public storage for PR reports; swap to LHCI server
      // when self-hosted infrastructure is available.
      target: 'temporary-public-storage',
    },
  },
};
