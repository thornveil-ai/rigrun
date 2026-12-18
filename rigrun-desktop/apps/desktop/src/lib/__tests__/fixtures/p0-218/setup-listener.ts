// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FIXTURE SETUP for p0-218-unhandled-rejections-fail-the-run.test.ts.
 *
 * One no-op listener. That is the entire hazard: vitest's worker bails out of
 * reporting an unhandled rejection or an uncaught exception when ANY other
 * listener for that event exists —
 *
 *   // if there is another listener, assume that it's handled by user code
 *   // one is Vitest's own listener
 *   if (processListeners(event).length > 1) return;
 *   -- vitest 4.0.18, dist/chunks/startModuleRunner.DEj0jb3e.js
 *
 * so a single `process.on('unhandledRejection', …)` anywhere in the suite —
 * a setup file, a dependency, a product module imported by a test — turns the
 * whole worker's enforcement off silently. `vitest.setup.ts` guards against it;
 * this file is what proves the guard is guarding something.
 */
process.on('unhandledRejection', () => {});
