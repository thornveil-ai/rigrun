// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Config for the P0-218 fixtures. Deliberately NOT the repo config: the point
 * of the positive control is what vitest does with an unhandled rejection, and
 * borrowing the repo's projects/lanes/setup would make the answer depend on all
 * of that as well.
 *
 * jsdom rather than node because that is the environment the real suite runs
 * the affected files in, and the handler that decides this is installed per
 * environment.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: __dirname,
    include: ['*.fixture.ts'],
    environment: 'jsdom',
    globals: true,
  },
});
