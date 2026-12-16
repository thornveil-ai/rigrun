// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Identical to vitest.fixture.config.ts in every respect EXCEPT the setup file,
 * so the difference in the run's exit code is attributable to the listener and
 * to nothing else.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: __dirname,
    include: ['*.fixture.ts'],
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./setup-listener.ts'],
  },
});
