// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"testing"
	"time"
)

// FINISH.md P0-68(2) — "the orchestrator suite times out from a clone".
//
// THE DEFECT
// ----------
// runCommand built its child with exec.CommandContext and read it with
// CombinedOutput, and set no WaitDelay. exec.CommandContext kills only the
// process it started. Every toolchain this package runs is a launcher rather
// than the tool — on Windows `npx` is a .cmd shim that starts node, `py` starts
// python — and the grandchild inherits the pipe CombinedOutput reads from.
// Killing the launcher therefore closes nothing, and cmd.Wait() blocks until
// every writer releases that pipe.
//
// So the `timeout` argument was unenforceable. A wedged toolchain child
// outlived its 180s budget, CombinedOutput never returned, and the package ran
// on to Go's own package-level wall:
//
//	panic: test timed out after 10m0s
//
// The test named in that panic was whichever one happened to be holding the
// wedge at the ten-minute mark. It was NOT a slow test: measured on an idle
// box, TestEval68TypeScriptRepoIsChecked takes 1.27s, and the whole package
// takes 7m12s of a 10m default. The package was never "near its budget because
// tsc is slow" — it was occasionally UNBOUNDED, which no timeout value fixes.
// That is why raising the timeout would have been the wrong repair: it moves
// the wall without making the deadline reachable.
//
// WHAT THIS TEST DOES
// -------------------
// It builds exactly the shape that hangs: a direct child that immediately
// starts a LONGER-LIVED grandchild holding the output pipe, then asks
// runCommand for a one-second budget. With WaitDelay set, runCommand abandons
// the pipe shortly after the deadline. Without it, runCommand blocks until the
// grandchild exits on its own, ~60 seconds later.
//
// The call is made on a goroutine deliberately: a regression must FAIL this
// test in about twenty seconds, not hang it for ten minutes and take the rest
// of the package down with it.
func TestRunCommandDeadlineIsEnforceableAgainstASurvivingGrandchild(t *testing.T) {
	// P4-31: measured at 6s. See slowtest_test.go.
	realToolchainTest(t, 6*time.Second)
	// A direct child that outlives its own death through a grandchild. `sleep`
	// and `ping` are chosen only because they are always present and hold
	// stdout for a long, predictable time.
	var argv []string
	switch runtime.GOOS {
	case "windows":
		// cmd.exe is the child; ping is the grandchild that keeps the pipe.
		argv = []string{"cmd", "/c", "ping -n 60 127.0.0.1"}
	default:
		// `& wait` forces sh to fork rather than exec sleep in place, so there
		// is a real grandchild to survive the kill.
		argv = []string{"sh", "-c", "sleep 60 & wait"}
	}
	if _, err := exec.LookPath(argv[0]); err != nil {
		t.Skipf("%s not available to build a surviving-grandchild case", argv[0])
	}

	const budget = 1 * time.Second
	// Comfortably above budget+toolchainWaitDelay (~6s) and comfortably below
	// the ~60s the grandchild lives, so neither outcome is ambiguous.
	const patience = 25 * time.Second

	type result struct {
		run     ToolchainRun
		elapsed time.Duration
	}
	done := make(chan result, 1)
	go func() {
		start := time.Now()
		// NOT t.TempDir(): the grandchild outlives this call with its cwd here,
		// and on Windows that makes the automatic RemoveAll fail and the test
		// report a failure that has nothing to do with what it measures.
		run := runCommand(context.Background(), os.TempDir(), argv, budget)
		done <- result{run: run, elapsed: time.Since(start)}
	}()

	select {
	case got := <-done:
		if got.elapsed >= patience {
			t.Fatalf("runCommand honoured its %s budget only after %s", budget, got.elapsed)
		}
		if !got.run.TimedOut {
			t.Errorf("the run was not reported as timed out; got exit %d, output %q",
				got.run.ExitCode, got.run.Output)
		}
		t.Logf("deadline enforced in %s (budget %s, WaitDelay %s)",
			got.elapsed.Round(100*time.Millisecond), budget, toolchainWaitDelay)

	case <-time.After(patience):
		// This is the defect. runCommand is still blocked in cmd.Wait() with the
		// deadline long past, waiting on a pipe held by a process it never
		// killed. Left alone it would block for the grandchild's full lifetime,
		// and in the real gate for as long as a wedged toolchain lives.
		t.Fatalf("runCommand did not return within %s despite a %s budget: "+
			"the deadline is unenforceable, which is what produces "+
			"`panic: test timed out after 10m0s` for this package. "+
			"Check that cmd.WaitDelay is still set in runCommand.", patience, budget)
	}
}

// The deadline has to be enforceable for the readiness probe too. commandVersion
// had no deadline of ANY kind — a bare exec.Command — so a wedged launcher hung
// capability detection before a single gate ran. This asserts the cheap half of
// the repair: the probe returns promptly for a real toolchain and does not hang.
func TestCommandVersionIsBounded(t *testing.T) {
	// P4-31: measured at 5s. See slowtest_test.go.
	realToolchainTest(t, 5*time.Second)
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("no go toolchain to probe")
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		if _, ok := commandVersion("go", "version"); !ok {
			t.Error("go is on PATH but commandVersion reported it absent")
		}
	}()

	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("commandVersion did not return within 30s for `go version`; " +
			"its 10s context or WaitDelay is missing")
	}
}
