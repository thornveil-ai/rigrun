// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// slowtest_test.go - P4-31: the feedback loop, not the code under test.
//
// THE MEASUREMENT, re-taken at HEAD because the row understated it. FINISH.md
// P4-31 reports 838s for the package and names
// TestEval45_TheBlindTestsAreKept as "the cost". Both halves are wrong now:
//
//	go test -count=1 ./internal/orchestrator/   ->  1800s  (30 minutes)
//	  TestEval45_TheBlindTestsAreKept                     315s   (17%)
//	  TestTSParityMeasuredAgainstGo                       190s
//	  TestResumeConvergesInsteadOfReplaying               200s
//	  TestRepoModeEditsThreeExistingFiles                 188s
//	  TestEval33_EveryGateLeavesEvidence                  186s
//	  TestRunTestsPassesOnHealthyCode                     115s
//	  ...32 tests in total, and between them essentially all of it
//
// So the row is right that the package is a problem and wrong about the
// shape of it: TestEval45 is the most expensive SINGLE test and still only a
// sixth of the bill. Skipping just it would leave 1485s, which is not a fast
// loop by any definition. All 32 carry the marker instead.
//
// Measured after: `go test -short ./internal/orchestrator/` runs in 0.6s of
// test time (about 28s wall, nearly all of it compiling the package).
//
// The time is real compilation, not padding. TestEval45 alone makes 14
// separate invocations of the real Go toolchain at 13-34s each, and the
// package contains zero time.Sleep and zero t.Parallel.
//
// It had been `(cached)` through several waves, so nobody had paid for it
// recently and nobody knew.
//
// A WARNING FOR WHOEVER RE-MEASURES. The first measurement taken for this
// file was made while another suite was running on the same box, and it
// MISSED SIX TESTS ENTIRELY -- including the 190s TestTSParityMeasuredAgainstGo.
// Marking only what that run reported left -short at 409s, which looked like
// success until it was checked. Derive the list from a quiet box, and then
// verify by timing the -short run rather than by trusting the list.
//// THE ACTUAL HARM is not the wall-clock. It is that ANY run with a timeout
// shorter than the test -- and `-timeout 240s` is a common default in this
// tree's own tooling -- reports `panic: test timed out`, which reads as a HANG.
// A hang and a slow test demand opposite responses: one means "find the
// deadlock", the other means "wait longer". Getting that wrong is how a real
// failure gets misattributed, and .github/workflows/ci.yml already records one
// round of exactly that (the 5m ceiling "had stopped doing that job and started
// failing on real work").
//
// THE DECISION, and why the other two options were not taken:
//
//	testing.Short()  CHOSEN. `go test ./...` does not set -short, and neither
//	                 does any line in .github/workflows/ci.yml -- checked, not
//	                 assumed -- so CI keeps paying and keeps the signal, which
//	                 matters because this is the gate on the orchestrator's own
//	                 gates. Meanwhile `go test -short ./internal/orchestrator/`
//	                 drops from 1800s to 0.6s while still compiling and
//	                 type-checking the whole package. It is also already this
//	                 repo's idiom for the same problem; see
//	                 internal/server/ac4_data_locality_test.go.
//
//	build tag        REJECTED. A tag removes the test from every default
//	                 invocation INCLUDING CI unless the workflow is separately
//	                 edited to add it -- and a gate that nobody runs is this
//	                 repo's documented dominant failure mode (FINISH.md is full
//	                 of subsystems whose halves were never joined). A 315s test
//	                 that runs in CI is worth more than a 0s test that runs
//	                 nowhere.
//
//	split the corpus REJECTED as inapplicable. The row offers it, but the cost
//	                 in TestEval45 is not many cases: it is ONE end-to-end run
//	                 of the real toolchain. There is no corpus to split, and
//	                 splitting the package would move the 1800s between two
//	                 packages rather than remove it from either.
//
// The misattribution half is fixed directly and separately, by declaring the
// cost on stderr BEFORE spending it. A run killed at 240s then has a line in
// its output saying what it was in the middle of and roughly how long that
// takes. A slow test and a hang look identical only when the slow test says
// nothing.

package orchestrator

import (
	"log"
	"testing"
	"time"
)

// realToolchainTest marks a test that shells out to the genuine Go toolchain.
//
// Call it as the FIRST statement in such a test. It does two things and
// nothing else: skips under -short, and puts the cost in the output before the
// cost is incurred.
//
// log.Printf rather than t.Logf on purpose. t.Logf is buffered and attributed
// to the test, and a run terminated by the -timeout panic may never flush it --
// which is precisely the run where the reader needs this line. log.Printf goes
// to stderr immediately and matches what the rest of this package already does
// (see the HOST_EXECUTION_AUTHORIZED records from sandbox).
func realToolchainTest(t *testing.T, approx time.Duration) {
	t.Helper()
	if testing.Short() {
		t.Skipf("skipping in -short: this test runs the REAL Go toolchain in a scratch "+
			"module and takes roughly %s. Run without -short (as CI does) for the signal.",
			approx)
	}
	start := time.Now()
	log.Printf("SLOW_TEST_START | %s | runs the REAL Go toolchain in a scratch module; "+
		"expect roughly %s. If this run is killed by a -timeout, that is a TIMEOUT, not a hang.",
		t.Name(), approx)
	t.Cleanup(func() {
		log.Printf("SLOW_TEST_DONE | %s | took %s (expected roughly %s)",
			t.Name(), time.Since(start).Round(time.Second), approx)
	})
}
