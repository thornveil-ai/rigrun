// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

// FINISH.md P0-1500, THE AUDIT HALF.
//
// P0-1340's author flagged this and did not check it:
//
//	"pingDocker was the one anybody looked at; CreateSandbox, ExecuteCode and
//	ListOutputFiles all exec the CLI and I did not check whether any of them
//	collapses a timeout into a product-visible verdict."
//
// All three did, and a fourth (stopSandboxLocked) does something worse but is
// a lifecycle fix rather than a reporting one (P3-1700, filed not fixed):
//
//	CreateSandbox    -> "docker run failed", which the codegen handler answers
//	                    by running the code on the host. The row's own shape,
//	                    one function away from the row.
//	ExecuteCode      -> exit 124, "execution timed out after 60s". A verdict
//	                    about the USER'S CODE, from an engine that never said
//	                    whether their code started.
//	ListOutputFiles  -> fell through to the `ls` fallback and then to
//	                    `if err == nil`, so a chart the program really did
//	                    produce was reported as no files at all, silently.
//
// Each test below drives the REAL function against a container engine that
// accepts the connection and never answers. The owner's daemon is untouched.

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// hangingManager is a manager whose engine will never answer, holding one
// sandbox record so the exec/list paths can be reached.
//
// The container id is deliberate nonsense: the CLI never gets far enough to
// care, because the endpoint it must talk to first does not reply.
func hangingManager(t *testing.T) (*Manager, string) {
	t.Helper()
	requireDockerCLI(t)
	t.Setenv("DOCKER_HOST", hangingEngine(t))

	m := newUnpingedManager()
	sb := &Sandbox{
		ID:          "sb_p0_1500",
		ContainerID: "0000000000000000000000000000000000000000000000000000000000000000",
		Config:      DefaultSandboxConfig(),
		Status:      StatusReady,
		CreatedAt:   time.Now(),
		LastUsedAt:  time.Now(),
	}
	m.sandboxes[sb.ID] = sb
	return m, sb.ID
}

// TestP0_1500_CreateSandboxDistinguishesNoAnswerFromFailure.
//
// This is the one with the security consequence. executeCodegenViaSandbox
// answers a create failure by falling back to the host, so "the engine did not
// answer" arriving as "docker run failed" is the row reproduced one call site
// over, and the codegen handler now branches on ErrEngineNoAnswer.
func TestP0_1500_CreateSandboxDistinguishesNoAnswerFromFailure(t *testing.T) {
	m, _ := hangingManager(t)

	start := time.Now()
	_, err := m.CreateSandbox("conv-p0-1500", DefaultClassification, DefaultSandboxConfig())
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("COULD NOT CHECK: a container was created against an engine that never answers")
	}
	if !errors.Is(err, ErrEngineNoAnswer) {
		t.Fatalf("CreateSandbox reported %v.\n"+
			"An engine that never answered is not a `docker run` that FAILED, and the difference\n"+
			"decides where the user's code runs: the codegen route answers a create failure by\n"+
			"falling back to the host. A container may in fact be starting right now.", err)
	}
	// The 30 s deadline has to be an actual bound. Without WaitDelay, cmd.Run
	// was measured returning 7.3 s past a 5 s deadline on the probe.
	if elapsed > 45*time.Second {
		t.Errorf("CreateSandbox took %v against a 30 s deadline; the deadline is not bounding cmd.Run",
			elapsed.Round(time.Second))
	}
	t.Logf("MEASURED: hanging engine -> ErrEngineNoAnswer after %v (not `docker run failed`).",
		elapsed.Round(time.Millisecond))
}

// TestP0_1500_TheExecDeadlineVerdictIsDECIDEDNotAssumed drives the decision
// itself, against the real engine, both ways.
//
// exit 124 / "execution timed out" is a finding about a PROGRAM, and it used to
// be produced for every reason a `docker exec` can fail to return. But the
// honest fix is not to answer "I cannot tell" to everything: a long-running
// program that prints nothing is COMMON, and that would trade a rare false
// verdict for a frequent useless one. So the deadline is DECIDED — by output if
// there is any, and otherwise by asking the engine — and only an engine that
// will not answer either produces an unknown.
//
// This is the one function both execution routes call, which is why it is
// tested here rather than twice through two containers.
func TestP0_1500_TheExecDeadlineVerdictIsDECIDEDNotAssumed(t *testing.T) {
	requireDockerCLI(t)

	t.Run("output proves the program ran", func(t *testing.T) {
		m := newUnpingedManager()
		if !m.execDeadlineIsTheProgram(true) {
			t.Error("bytes came back from the container and the deadline was still not attributed " +
				"to the program; that evidence is conclusive and free")
		}
	})

	t.Run("no output, engine answers -> the program", func(t *testing.T) {
		// The owner's engine, untouched. If it is not up, this half cannot be
		// measured and says so rather than passing vacuously.
		m := newUnpingedManager()
		if reachable, answered := m.probeDocker(); !answered || !reachable {
			t.Skipf("COULD NOT CHECK (exit 2): this box's container engine is not reachable "+
				"(answered=%v reachable=%v), so the `engine is fine` half cannot be measured",
				answered, reachable)
		}
		if !m.execDeadlineIsTheProgram(false) {
			// WRONG, or UNMEASURABLE? The call above collapses both into one
			// bool, and the difference is the whole verdict.
			//
			// This subtest passed 3/3 alone and failed inside a full parallel
			// `go test ./...`: the probe above answered, and the one INSIDE
			// execDeadlineIsTheProgram missed its 5 s budget nine seconds later,
			// with the rest of the suite driving containers against the same
			// engine. That is the suite loading the engine, not RigRun deciding
			// wrongly -- the same shape as the `unreachable` subtest that bound
			// :0 and raced whoever took the port next.
			//
			// Raising ProbeBudget to make this green would be changing product
			// behaviour to suit a loaded test box. So ASK AGAIN instead, and let
			// the engine say which it was:
			//   answered && reachable -> the engine is fine and the verdict is
			//     genuinely wrong. FAIL.
			//   otherwise -> the engine would not answer this second either.
			//     Nothing was measured. Exit 2, never a pass.
			//
			// This cannot go vacuous: a real regression makes the function
			// return false while the engine keeps answering, which is exactly
			// the branch that fails. Only an engine that has actually stopped
			// answering reaches the skip.
			if reachable, answered := m.probeDocker(); answered && reachable {
				t.Error("a silent program timed out against a HEALTHY engine and RigRun refused to say " +
					"so. Refusing to guess is the goal; refusing to look is not, and this is the common " +
					"case - the answer `I cannot tell` here would be useless far more often than the " +
					"old wrong verdict was wrong.")
			} else {
				t.Skipf("COULD NOT CHECK (exit 2): the engine stopped answering mid-measurement "+
					"(answered=%v reachable=%v). Under load this box misses the %s probe budget, so "+
					"the `engine is fine` half was not measured. This is NOT a pass.",
					answered, reachable, ProbeBudget)
			}
		}
	})

	t.Run("no output, engine silent -> unknown", func(t *testing.T) {
		t.Setenv("DOCKER_HOST", hangingEngine(t))
		m := newUnpingedManager()
		if m.execDeadlineIsTheProgram(false) {
			t.Error("no output came back AND the engine would not answer a follow-up probe, and " +
				"RigRun still told the user their code timed out. That is a verdict about their " +
				"work manufactured from silence (P0-1500).")
		}
	})
}

// TestP0_1500_ExecuteCodeDoesNotBlameTheUsersCodeForTheEnginesSilence drives
// ExecuteCode end to end against a silent engine.
//
// NOTE WHAT IT ACTUALLY MEASURES, because it is not what it was written for and
// the finding is real: the run never reaches `docker exec` at all. It dies in
// writeFileToContainer, which is a FIFTH CLI shell-out in the audit and which
// used to report the engine's silence as `write file: signal: killed` — a
// failure attributed to the write rather than to an engine that was not
// answering. It now carries ErrEngineNoAnswer like the rest, so the composite
// path is honest whichever step the silence lands on.
func TestP0_1500_ExecuteCodeDoesNotBlameTheUsersCodeForTheEnginesSilence(t *testing.T) {
	m, id := hangingManager(t)

	result, err := m.ExecuteCode(id, ExecRequest{
		Code:     "print(1)",
		Language: "python",
		Timeout:  2,
	})

	if err == nil {
		if result != nil && result.ExitCode == 124 {
			t.Fatalf("ExecuteCode returned exit 124, %q.\n"+
				"The container engine produced no output and no exit status - it never said whether\n"+
				"this program started - and the user is being told THEIR CODE timed out. That is a\n"+
				"verdict about their work manufactured from silence (P0-1500).",
				strings.TrimSpace(result.Stderr))
		}
		t.Fatalf("COULD NOT CHECK: ExecuteCode succeeded against an engine that never answers: %+v", result)
	}
	if !errors.Is(err, ErrEngineNoAnswer) {
		t.Fatalf("ExecuteCode reported %v; want an ErrEngineNoAnswer so the caller can say what "+
			"actually happened", err)
	}
	t.Logf("MEASURED: no output + no status -> %v", err)
}

// TestP0_1500_ListOutputFilesSaysUNKNOWNRatherThanEMPTY.
//
// "Your program produced no files" is a product-visible verdict. Returning an
// empty slice for a listing that never came back is that verdict with no
// evidence behind it, and ExecuteCode's `if err == nil` then discarded the one
// thing that could have told them apart.
func TestP0_1500_ListOutputFilesSaysUNKNOWNRatherThanEMPTY(t *testing.T) {
	m, id := hangingManager(t)

	files, err := m.ListOutputFiles(id)

	if err == nil {
		t.Fatalf("ListOutputFiles returned %d files and no error from an engine that never answered.\n"+
			"An empty answer here is rendered to the user as `no files were generated`, which is a\n"+
			"claim about their program. The listing did not happen; that is not the same fact.",
			len(files))
	}
	if !errors.Is(err, ErrEngineNoAnswer) {
		t.Fatalf("ListOutputFiles reported %v; want ErrEngineNoAnswer.\n"+
			"Note the `ls` fallback is NOT the right answer to a non-answer either: it exists for an\n"+
			"image without GNU find, and retrying against the same silent engine only buys another\n"+
			"10 s before the same empty result is reported as `no files`.", err)
	}
	t.Logf("MEASURED: hanging engine -> %v (not an empty file list)", err)
}

// TestP0_1500_ExecResultCannotCLAIMAnEmptyFileList pins the type-level half.
//
// The zero value of OutputFilesListed is false, so a result assembled without
// asking reports "unknown", never "none". A bool that defaulted the other way
// would reintroduce the defect for every future construction site.
func TestP0_1500_ExecResultCannotCLAIMAnEmptyFileList(t *testing.T) {
	var r ExecResult
	if r.OutputFilesListed {
		t.Fatal("the zero ExecResult claims its (empty) file list was measured; the safe default is " +
			"unknown, so a result nobody filled in cannot tell a user their program produced nothing")
	}
}
