// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-141 — which test files may NOT run in the parallel lane.
 *
 * The suite was nondeterministic under its own parallelism. 36A's first full
 * run reported 12 failures across 4 files and its second reported 1378/1378
 * green; 36E, in a different tree, got a *different* failing subset. Every
 * named file passed in isolation. 37D reproduced it a third time under
 * synthetic CPU load and got a third subset again — `installer-signature` and
 * `onboarding-crash-skip`, neither of which either earlier agent had named.
 * The nondeterminism is the finding; the particular files never repeat.
 *
 * The cause is that a handful of files spawn REAL processes (`npx tsc`, a real
 * `electron`, a real `powershell.exe`) or bind REAL sockets, while ~31 forks
 * of jsdom run beside them. Under contention they cross a wall-clock budget
 * and report as assertion failures, which is indistinguishable from a genuine
 * regression. A green run was therefore not evidence and a red one was not
 * either — and the trained response to a red suite becomes "run it again",
 * which is how a real break gets absorbed.
 *
 * These files run in the `system` project instead: one at a time, in their own
 * scheduling group (`sequence.groupOrder: 1`), which vitest runs only after
 * every parallel file has finished. Nothing else is running when they are.
 *
 * This list is enforced, not documentation:
 * `apps/desktop/src/lib/__tests__/vitest-lanes.test.ts` fails when a test file
 * imports a process/socket module and is not listed here, when a listed path
 * names a file that no longer exists, and when vitest.config.ts stops wiring
 * the split — so neither the list nor the config can be quietly undone. (That
 * gate did not exist when this paragraph first claimed it did; 37D wrote it.)
 *
 * WHAT THE LANES DO NOT FIX — measured, 2026-09-10
 * ------------------------------------------------
 * 37D ran the full suite six times against one tree. Twice quiet and twice at
 * 1x CPU oversubscription: identical, 142 files / 1369 tests, all green. Three
 * times at 2x oversubscription (32 spinners beside vitest's 32 forks): red
 * every time, and a DIFFERENT file every time —
 * `p3-58-edit-creates-a-sibling`, then `codeModeStore`, then
 * `export-all-and-secure-storage`. ZERO of those were system-lane files, and
 * zero system-lane failures occurred in any of the six runs, so the class this
 * list targets is fixed.
 *
 * The residual class is a different one and the lanes cannot reach it: all
 * three failures are an assertion reading state BEFORE an unawaited async
 * write lands (`expected 'Off' to be 'Idle'`; a persisted searchHistory one
 * entry short; a store holding only its root message). Starving the CPU widens
 * the window between a fire-and-forget write and the next assertion. Running
 * `p3-58-edit-creates-a-sibling` alone under the same load passed 12 of 12, so
 * these are not file-local defects — they need the rest of the suite competing
 * with them. P0-141 is therefore NOT closed by this file alone.
 *
 * SECOND MEASUREMENT, same day, after the wave's other fixes landed: six more
 * full runs -- three quiet and three at the same 2x oversubscription -- all
 * green and all identical, 154 files / 1475 tests every time. So the suite DOES
 * give the same answer repeatedly on the tree as it stands. What that does not
 * establish is that the residual class is fixed: two of the three files that
 * failed earlier were never edited (`p3-58-edit-creates-a-sibling` last touched
 * 2026-09-08, `export-all-and-secure-storage` 2026-08-27), so their flake is
 * either low-rate or sensitive to a scheduling order that twelve new test files
 * happened to change. The third, `codeModeStore.test.ts`, was written to disk
 * at 15:38 by a peer -- during the run that failed on it -- which is its own
 * lesson: a full-suite result taken while somebody is editing the tree is not a
 * measurement of anything.
 *
 * The practical rule that follows: a red full-suite run is still not
 * self-evidently a regression, and the first question is what the failing
 * assertion read, not whether re-running turns it green. If the failure is an
 * assertion reading state before an unawaited write lands, it belongs to this
 * class; if it is in the `system` lane, this list is what failed.
 *
 * Paths are POSIX-relative to rigrun-desktop/ so they can be used directly as
 * vitest `include`/`exclude` globs on every platform.
 */
export const SYSTEM_LANE_FILES = [
  // Spawns `node scripts/check-backend.mjs` five times against temp fixtures.
  // 36A saw three of its five cases time out in a full run and all five pass
  // standalone in 1.1s.
  'electron/main/__tests__/backend-binary-freshness.test.ts',

  // Binds a real TCP socket on 127.0.0.1 to occupy a port. Two of these racing
  // is a port collision, not a code defect.
  'electron/main/__tests__/backend-port.test.ts',

  // Same class as backend-port above: binds a real TCP socket on 127.0.0.1 to
  // occupy the rolling-memory alias port (8096). Added at Wave 38 close by the
  // integrator -- three separate agents reported this file as red and correctly
  // declined to touch a peer's shared manifest, so it sat unlisted for a whole
  // wave. That is the cost of the ownership rule and it is the right cost; the
  // wave-end sweep is where it gets paid.
  'electron/main/__tests__/rolling-alias-port.test.ts',

  // Runs the real `Get-AuthenticodeSignature` through a spawned powershell.exe.
  // NOTE: this file does not import child_process itself — the spawn is inside
  // `verifyWindowsInstaller`, which carries its own 20s budget. Under load 37D
  // watched that budget expire and the OS probe return `CheckFailed`, so the
  // test read as "notepad.exe is not Microsoft-signed". Indirect spawners like
  // this are why the list is hand-maintained as well as gate-enforced.
  'electron/main/__tests__/installer-signature.test.ts',

  // Compiles a harness with `npx tsc` and then launches the real electron
  // binary. 65.6s in a quiet full run — the slowest file in the suite.
  'electron/main/__tests__/local-credential-startup.test.ts',

  // FINISH.md P0-2005. Compiles the main process with `npx tsc` and drives the
  // credential IPC in a REAL Electron main process -- execFileSync on the
  // electron binary, and a real file renamed on disk. It was written in wave 64
  // and landed OUTSIDE this list, which is exactly what P0-141's gate is for:
  // an unlisted spawner runs concurrently with 344 other files and takes its
  // flakiness out on whichever of them was unlucky.
  'electron/main/__tests__/p0-2005-credential-ipc-in-real-electron.test.ts',

  // FINISH.md P0-2520. The first drives a REAL rigrun-server on an
  // OS-assigned ephemeral port through a real kill-by-PID and restart, to
  // prove the token the window holds still authorises a request afterwards.
  // The second compiles and runs the readiness gate the restart notice has
  // to pass. Both bind sockets and spawn processes; unlisted they would run
  // beside 346 other files and spend their flakiness on whichever was
  // unlucky, which is the whole of P0-141.
  'src/app/__tests__/p0-2520-a-restart-does-not-cost-a-message-against-a-real-server.test.tsx',
  'electron/main/__tests__/p0-2520-the-gate-the-restart-notice-has-to-pass.test.ts',

  // Same shape: `npx tsc`, then a real electron launch. 53.2s.
  'electron/main/__tests__/startup-order.test.ts',

  // P0-175, and heavier than either of the two above: it compiles the whole
  // main process and then runs the REAL bootstrap in a real Electron process,
  // with RIGRUN_BACKEND_PORT poisoned so startBackend() takes its
  // 'port-unavailable' branch. 85.5s standalone. It creates a real
  // BrowserWindow and asserts that the number of outbound requests the app made
  // is ZERO — a safety property, because the address that branch names is the
  // default port and on a developer's machine that may be a live backend. CPU
  // contention cannot corrupt that count, but it can push the 30-second poll
  // inside the harness past a startup it would otherwise have observed.
  'electron/main/__tests__/backend-not-started-startup.test.ts',

  // Runs the real `tsc --listFilesOnly` over the ship build. 39.7s.
  'electron/main/__tests__/ship-build-excludes-tests.test.ts',

  // Regenerates the API types with the real openapi-typescript CLI. 24.0s.
  'packages/shared/src/__tests__/api-types-generated.test.ts',

  // P0-218. Spawns two nested `vitest run` processes over fixtures to prove
  // that an unhandled rejection actually fails a run rather than only being
  // printed. It is fast (~2s), but a positive control that can be starved into
  // a false red is worth less than no control at all, so it runs alone like
  // every other spawner here.
  // Runs `git ls-files` once. FINISH.md P3-1972 used to ENUMERATE three
  // evidence artefacts, and none of the three is tracked -- so the file was
  // green on the maintainer disk and would have failed in every clone, which
  // is [[P0-2763]] wearing a test instead of a profile. Deriving the subject
  // from git makes local and CI agree by construction; the cost is one real
  // process, which is exactly what this lane exists to hold.
  'apps/desktop/src/lib/__tests__/p3-1972-frozen-evidence-of-a-removed-claim-is-dated.test.ts',

  // P3-3122 and P3-3141, wave 71E. Both drive i18n-gate as a real process to
  // prove their own rules fire -- a plural form deleted, a t(ternary) planted --
  // which is the only way to show a detector is not silent.
  'scripts/__tests__/p3-3122-a-missing-plural-form-is-measured.test.ts',
  'scripts/__tests__/p3-3141-an-unreadable-key-is-not-an-unused-key.test.ts',
  'apps/desktop/src/lib/__tests__/p0-218-unhandled-rejections-fail-the-run.test.ts',
  // Wave 47. P0-253's chain gate spawns PowerShell and signtool per artefact,
  // so it binds no socket but does spawn processes -- the other half of this
  // manifest's rule. It landed in 47H's lane and the manifest is shared, which
  // is why it arrives here at wave close rather than with the test.
  'apps/desktop/src/lib/__tests__/p0-253-signature-chain.test.ts',

  // P0-243. Spawns `.github/scripts/check-signing.mjs` seven times over fixture
  // release directories to read its REAL exit status. A signing gate whose three
  // exit codes are only ever asserted from its own source is the thing that row
  // is about — `Get-AuthenticodeSignature` said NotSigned while the build log
  // said it signed — so the spawn is the point and cannot be replaced by an
  // in-process call. Fast (~1s total); it runs alone like every other spawner.
  'apps/desktop/src/lib/__tests__/signing-state-gate.test.ts',
  // P0-1644: runs homework-gate in a CHILD PROCESS. The gate ends in
  // `process.exit` at module scope, so importing it kills the caller
  // (P3-1852); a child is the only way to read its real exit code.
  'scripts/__tests__/p0-1644-the-reader-is-not-the-one-who-operates-ollama.test.ts',
  // P0-1653: --selftest spawns the gate, plants a mutation on disk to prove
  // it fails, and restores by digest. Process spawn plus a real write.
  'tools/qa/__tests__/harness-config-gate.test.ts',

  // S5, S6, S7, S8: spawn git or .github/scripts/*.mjs via execFileSync.
  'apps/desktop/src/lib/__tests__/s5-no-tracked-node-modules.test.ts',
  'apps/desktop/src/lib/__tests__/s6-private-hosts-g15.test.ts',
  'apps/desktop/src/lib/__tests__/s7-windows-only-unsigned-release.test.ts',
  'apps/desktop/src/lib/__tests__/s8-version-030.test.ts',
] as const;
