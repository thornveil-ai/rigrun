// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// P0-78(2). THE ENTIRE ORCHESTRATOR NEVER ASKED THE GATE.
//
//	grep -rn AuthorizeHostExecution internal/orchestrator/*.go
//
// returned nothing, while this package reached exec.CommandContext at six sites
// and RunTestsIn spawned `go vet`, `go test`, `npx vitest` and `python -m
// pytest` over a directory of model-generated files. Running the generated
// tests runs the generated code — that is the entire point of the workbench —
// so every agentic build executed caller-influenced code on the host with no
// classification check anywhere in the path.
//
// The gate now lives at the two choke points, RunTestsIn and runCommand, rather
// than in the four handlers that reach them, because internal/sandbox's own
// header says a control every caller must remember to invoke is not a control.
//
// These tests set the real policy env var and the real context marking, and
// call the real exported entry point.

// aGoProjectIn writes a tiny compilable Go project, so that "nothing ran" can
// only mean the gate refused and never "there was no toolchain here".
func aGoProjectIn(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	write := func(name, content string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	write("go.mod", "module gate.test\n\ngo 1.24\n")
	write("x.go", "package gate\n\nfunc F() int { return 1 }\n")
	return dir
}

// TestRunTestsRefusesCUIOnTheHost is the differential.
//
// Under the default policy the host may run UNCLASSIFIED and nothing more, and
// CUI is the marking the whole gate exists for: the host has a network stack
// and cannot reproduce the container's --network none.
func TestRunTestsRefusesCUIOnTheHost(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "unclassified")

	ctx := sandbox.WithClassification(context.Background(), "CUI")
	report := RunTestsIn(ctx, aGoProjectIn(t), 30*time.Second, "gate.test")

	if len(report.Runs) != 0 {
		t.Fatalf("a CUI build ran %d command(s) on this host: %+v", len(report.Runs), report.Runs)
	}
	if report.Skipped == "" {
		t.Fatal("nothing ran and nothing said why; a silent skip is indistinguishable from a bug")
	}
	if !strings.Contains(report.Skipped, "refused") {
		t.Fatalf("the report does not say the run was REFUSED, so a reader would take it for a "+
			"missing toolchain: %q", report.Skipped)
	}
	if !strings.Contains(report.Skipped, "CUI") {
		t.Errorf("the refusal does not name the marking it refused: %q", report.Skipped)
	}
}

// TestRunTestsRefusesEverythingWhenTheOperatorSaidNever.
//
// The classification half of the gate is about the payload. The policy half is
// about the operator's posture, and it applies to UNCLASSIFIED too — an
// operator who set sandbox.host_execution = never asked for no host execution,
// not for less of it.
func TestRunTestsRefusesEverythingWhenTheOperatorSaidNever(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "never")

	report := RunTestsIn(context.Background(), aGoProjectIn(t), 30*time.Second, "gate.test")

	if len(report.Runs) != 0 {
		t.Fatalf("host_execution=never still ran %d command(s): %+v", len(report.Runs), report.Runs)
	}
	if !strings.Contains(report.Skipped, "refused") {
		t.Fatalf("expected a refusal under host_execution=never, got %q", report.Skipped)
	}
}

// TestRunCommandRefusesWithoutGoingThroughRunTests is the backstop.
//
// RunTestsIn asks first and gives the better message. runCommand asks again at
// the line that actually spawns the process, so that the next caller to reach
// it directly is gated without having to know the rule exists. That is the
// difference between a gate and a convention, and this package's whole finding
// was that it had a convention.
func TestRunCommandRefusesWithoutGoingThroughRunTests(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "never")

	// A command that unmistakably succeeds when it runs at all.
	run := runCommand(context.Background(), t.TempDir(),
		[]string{"go", "env", "GOVERSION"}, 30*time.Second)

	if run.Passed() {
		t.Fatalf("runCommand executed under host_execution=never: %+v", run)
	}
	if !strings.Contains(run.Output, "refused") {
		t.Fatalf("runCommand failed for some reason other than the gate: %+v", run)
	}
}

// TestRunTestsProceedsForUnclassified proves the three tests above are
// measuring a gate rather than an outage.
//
// Without it, breaking RunTestsIn outright — returning early on every call —
// would make every assertion above pass while the workbench stopped working.
func TestRunTestsProceedsForUnclassified(t *testing.T) {
	// P4-31: measured at 96s. See slowtest_test.go.
	realToolchainTest(t, 96*time.Second)
	t.Setenv(sandbox.HostExecutionEnv, "unclassified")

	ctx := sandbox.WithClassification(context.Background(), "UNCLASSIFIED")
	report := RunTestsIn(ctx, aGoProjectIn(t), 2*time.Minute, "gate.test")

	if strings.Contains(report.Skipped, "refused") {
		t.Fatalf("an UNCLASSIFIED build under the default policy was refused: %q", report.Skipped)
	}
	if len(report.Runs) == 0 && report.Skipped == "" {
		t.Fatal("nothing ran and nothing explained why")
	}
}

// TestGateFallsThroughToConfigurationRatherThanRefusing guards the risk this
// gate introduces.
//
// ResolveHostExecutionPolicy fails CLOSED: a configuration it cannot read is an
// error, and AuthorizeHostExecutionForClassification turns that error into a
// refusal. That is the right posture — running code on the host under a policy
// nobody chose is worse than not running it — but it means a mistake here has a
// very loud failure mode: every agentic build on a fresh install refuses, and
// the message blames a config file the user has never seen.
//
// The three tests above all set the env override, which short-circuits the
// configuration read entirely, so none of them exercises that path. This one
// clears the override (an empty value reads as "not set") and asserts that the
// documented default is what comes back.
func TestGateFallsThroughToConfigurationRatherThanRefusing(t *testing.T) {
	// P4-31: measured at 81s. See slowtest_test.go.
	realToolchainTest(t, 81*time.Second)
	// Empty rather than unset: t.Setenv restores the previous value on exit,
	// and ResolveHostExecutionPolicy trims to empty and falls through to
	// configuration exactly as it does when the variable is absent.
	t.Setenv(sandbox.HostExecutionEnv, "")

	report := RunTestsIn(context.Background(), aGoProjectIn(t), 2*time.Minute, "gate.test")

	if strings.Contains(report.Skipped, "refused") {
		t.Fatalf("with no environment override, an UNCLASSIFIED build was refused: %q\n"+
			"The default policy permits UNCLASSIFIED on the host. A refusal here means the "+
			"configuration read failed and the gate failed closed, which on a fresh install "+
			"would disable the workbench for everyone.", report.Skipped)
	}
	if len(report.Runs) == 0 && report.Skipped == "" {
		t.Fatal("nothing ran and nothing explained why")
	}
}
