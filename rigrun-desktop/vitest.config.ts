// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { defineConfig, defaultExclude } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';
import { availableParallelism } from 'node:os';
import { SYSTEM_LANE_FILES } from './vitest.lanes';

// Custom Vite plugin to resolve @/ to both src/ and apps/desktop/src/ (mirrors tsconfig paths)
function resolveAtAlias(): import('vite').Plugin {
  const srcDir = path.resolve(__dirname, 'src');
  const appsDir = path.resolve(__dirname, 'apps/desktop/src');
  return {
    name: 'resolve-at-alias',
    resolveId(source) {
      if (!source.startsWith('@/')) return null;
      const relative = source.slice(2); // strip '@/'
      // Try src/ first, then apps/desktop/src/
      for (const base of [srcDir, appsDir]) {
        const candidates = [
          path.join(base, relative),
          path.join(base, relative + '.ts'),
          path.join(base, relative + '.tsx'),
          path.join(base, relative, 'index.ts'),
          path.join(base, relative, 'index.tsx'),
        ];
        for (const candidate of candidates) {
          // isFile(), not existsSync(). `@/stores` resolves to a DIRECTORY at
          // apps/desktop/src/stores, and existsSync() says yes to a directory --
          // so this returned the folder itself and shadowed the `index.ts`
          // candidate listed two lines above it, making `@/stores` unresolvable
          // under vitest while tsc and webpack resolved it fine. That is why no
          // test could render src/app/page.tsx.
          // apps/desktop/src/lib/__tests__/source-roots.test.ts already spells
          // this rule out (`existsSync(c) && statSync(c).isFile()`), and its own
          // header warns that these three resolvers are "only consistent by
          // hand". This is where they were not.
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        }
      }
      return null;
    },
  };
}

// A project does not inherit the root Vite config, so the alias resolution has
// to be handed to each one explicitly. Built fresh per call because a Vite
// plugin instance is not safe to share between two configs.
const shared = () => ({
  plugins: [react(), resolveAtAlias()],
  resolve: {
    alias: {
      // The subpath entries MUST precede the bare '@rigrun/shared' entry: Vite
      // matches a string alias by prefix, so a bare entry listed first would
      // rewrite '@rigrun/shared/save-blob' to '…/src/index.ts/save-blob'.
      // Mirrors packages/shared/package.json "exports".
      '@rigrun/shared/sanitize': path.resolve(__dirname, 'packages/shared/src/sanitize.ts'),
      '@rigrun/shared/save-blob': path.resolve(__dirname, 'packages/shared/src/save-blob.ts'),
      '@rigrun/shared/save-outcome': path.resolve(__dirname, 'packages/shared/src/save-outcome.ts'),
      '@rigrun/shared/lang-extensions': path.resolve(__dirname, 'packages/shared/src/lang-extensions.ts'),
      '@rigrun/shared': path.resolve(__dirname, 'packages/shared/src/index.ts'),
      '@rigrun/auth': path.resolve(__dirname, 'packages/auth/src/index.ts'),
      '@rigrun/chat-engine': path.resolve(__dirname, 'packages/chat-engine/src/index.ts'),
      '@rigrun/network': path.resolve(__dirname, 'packages/network/src/index.ts'),
      '@rigrun/syntax-highlighter': path.resolve(__dirname, 'packages/syntax-highlighter/src/index.ts'),
      '@rigrun/markdown-renderer': path.resolve(__dirname, 'packages/markdown-renderer/src/index.ts'),
    },
  },
});

const INCLUDE = [
  'apps/**/__tests__/**/*.test.{ts,tsx}',
  'packages/**/__tests__/**/*.test.{ts,tsx}',
  'packages/**/src/**/*.test.{ts,tsx}',
  'src/**/__tests__/**/*.test.{ts,tsx}',
  'electron/main/__tests__/**/*.test.{ts,tsx}',
  // The QA pipeline's own tests (FINISH.md P4-2). The evidence contract
  // decides whether a QA finding is real, so it is not a script living
  // outside the suite — it is what every QA report rests on.
  'tools/**/__tests__/**/*.test.{ts,tsx}',
  // FINISH.md P0-951. The gates' OWN logic. `scripts/` was outside the suite,
  // so wiring-gate's rules were exercised only by running the gate against the
  // tree that happens to exist — which can prove a rule fires today and can
  // never prove WHY, nor pin the shapes it must not fabricate a finding on.
  'scripts/**/__tests__/**/*.test.{ts,tsx}',
];

// FINISH.md P0-141 — two lanes, and the slow one runs alone.
//
// `sequence.groupOrder` is what makes this a fix rather than a rename: vitest
// runs every project in group 0 to completion before it starts group 1, so by
// the time the files that spawn real processes and bind real sockets run,
// nothing else in this repo is competing with them. Inside group 1,
// `fileParallelism: false` runs those files one at a time as well. The list
// itself lives in vitest.lanes.ts and is gate-enforced by vitest-lanes.test.ts.
//
// The timeouts are deliberately far above what either lane needs. A wall-clock
// budget a busy machine can cross is a load sensor wired to the pass/fail line,
// and that is the whole defect. The parallel lane's slowest honest file is 15s,
// so 45s is three times the worst case; the system lane's slowest is 66s, so
// 300s is four and a half times it. Nothing here is made to pass by raising a
// number: a timeout is not an assertion, and no assertion was changed.
// FINISH.md P3-239 -- THE SUITE STATES ITS OWN CONCURRENCY.
//
// The row said nothing in this repository chooses a fork count, so the timing
// behaviour is "whatever the machine happens to be doing". Half of that is
// right and half is not, and the half that is wrong changes what the fix is:
// vitest is not unbounded. vitest 4.0.18's getDefaultThreadsCount is
// `max(availableParallelism() - 1, 1)` in run mode and `floor(n / 2)` in watch
// mode, so the count was already deterministic -- 31 here -- and the two modes
// already disagreed by a factor of two without anyone choosing either.
// vitest-lanes.test.ts's own header has said "31 forks of jsdom" the whole
// time; nothing in the repo said WHERE 31 came from.
//
// So the defect is the unstated DERIVATION, not an unbounded pool, and the
// value below is deliberately the same number vitest already computed:
//
//   - it cannot regress any lane's wall clock, which matters because five
//     peers share this box and a timing measurement taken beside them is not
//     a measurement (WAVES.md: bracket every mutation with a clean baseline);
//   - it removes the run/watch split, so a file that passes in watch mode and
//     fails in a run is no longer explained by a concurrency nobody declared;
//   - it pins the policy against a vitest upgrade quietly changing the default.
//
// WHAT IS STILL OPEN, and it is a number rather than a mechanism: whether the
// right value is cores-1 or something lower when several suites share a
// machine. Lowering it costs every run and every lane, so it needs a quiet box
// to measure on, not a guess taken beside five peers.
const MAX_FORKS = Math.max(availableParallelism() - 1, 1);

export default defineConfig({
  ...shared(),
  test: {
    // Stated, not inherited. See MAX_FORKS above.
    //
    // THE SPELLING IS `maxWorkers`, NOT `poolOptions.forks.maxForks`. Both of
    // those were tried first and BOTH TYPE-CHECKED AS ERRORS, which is the
    // only reason the right one was found: vitest 4 removed per-pool worker
    // counts, and a config key that no longer exists does not warn at run
    // time -- it is simply ignored, and the suite goes on inheriting the
    // default while the file claims otherwise. That is this row's own defect,
    // re-created by the fix for it, and `npx tsc --noEmit` is what caught it
    // (WAVES.md: a suite that runs is not a gate that passes).
    //
    // Root rather than per-project: ProjectConfig carries neither key. The
    // `system` project is unaffected regardless -- vitest's own type says
    // fileParallelism: false overrides maxWorkers to 1.
    maxWorkers: MAX_FORKS,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      thresholds: {
        statements: 50,
        branches: 50,
        functions: 50,
        lines: 50,
      },
    },
    projects: [
      {
        ...shared(),
        test: {
          name: 'unit',
          globals: true,
          environment: 'jsdom',
          setupFiles: ['./vitest.setup.ts'],
          include: INCLUDE,
          // defaultExclude has to be spread back in: setting `exclude` replaces
          // it, and without it vitest walks node_modules.
          exclude: [...defaultExclude, ...SYSTEM_LANE_FILES],
          testTimeout: 45_000,
          hookTimeout: 45_000,
          sequence: { groupOrder: 0 },
        },
      },
      {
        ...shared(),
        test: {
          name: 'system',
          globals: true,
          // jsdom, not node: these files were written against the default
          // environment. The one that wants node says so with its own
          // `@vitest-environment` pragma, which still wins.
          environment: 'jsdom',
          setupFiles: ['./vitest.setup.ts'],
          include: [...SYSTEM_LANE_FILES],
          fileParallelism: false,
          testTimeout: 300_000,
          hookTimeout: 300_000,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
