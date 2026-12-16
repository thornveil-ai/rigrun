// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// P0-37. RunsCodeOnHost was a flag enforced by callers.
//
// Three enforced it -- POST /v1/tools/{name}/execute and the two codegen
// routes -- and the agentic loop and Code Mode, which reach the same
// CodeInterpreterExecutor and the same BashExecutor, did not. Both of those go
// through Executor.Execute, so these assertions are made there: at the one
// function every tool call in the process passes through, rather than at any
// particular caller of it.
//
// The gated tool here is a fake rather than CodeInterpreter, so that "was the
// gate reached" can be distinguished from "did python happen to be missing",
// and so that the passing case can be observed without running anything.

// hostToolSpy is a tool that records whether its executor was ever entered.
type hostToolSpy struct{ ran atomic.Bool }

func (h *hostToolSpy) Execute(ctx context.Context, params map[string]interface{}) (Result, error) {
	h.ran.Store(true)
	return Result{Success: true, Output: "ran on the host"}, nil
}

// newGatedExecutor builds an executor holding one host-executing tool and one
// ordinary tool, both auto-approved, so that anything refused below is refused
// by the host gate and not by the permission layer.
func newGatedExecutor(t *testing.T) (*Executor, *hostToolSpy, *hostToolSpy) {
	t.Helper()

	hostSpy := &hostToolSpy{}
	plainSpy := &hostToolSpy{}

	reg := NewRegistry()
	reg.Register(&Tool{
		Name:           "SpyRunsCodeOnHost",
		Description:    "test double for a tool that spawns a process on this machine",
		Permission:     PermissionAuto,
		RiskLevel:      RiskLow,
		Executor:       hostSpy,
		RunsCodeOnHost: true,
	})
	reg.Register(&Tool{
		Name:        "SpyPlain",
		Description: "test double for a tool that does not execute code on this machine",
		Permission:  PermissionAuto,
		RiskLevel:   RiskLow,
		Executor:    plainSpy,
	})

	exec := NewExecutor(reg)
	exec.SetAutoApproveLevel(PermissionAuto)
	exec.SetPermissionCallback(AllowAllCallback())
	return exec, hostSpy, plainSpy
}

// TestExecutorRefusesHostExecutionForCUI is the assertion that fails if the
// gate is removed from Executor.execute.
//
// CUI is the marking that matters: SECRET was already refused everywhere by
// classifyForExecution, and UNCLASSIFIED is permitted by default. CUI is the
// one the container path refuses because the host cannot reproduce
// --network none, and it is exactly the payload that POST
// /v1/tools/CodeInterpreter/execute refused while the agentic loop ran it.
func TestExecutorRefusesHostExecutionForCUI(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "unclassified")

	exec, hostSpy, _ := newGatedExecutor(t)
	ctx := sandbox.WithClassification(context.Background(), "CUI")

	res := exec.Execute(ctx, ToolCall{Name: "SpyRunsCodeOnHost", Params: map[string]interface{}{}})

	if res.Success {
		t.Fatal("a CUI payload was allowed to run in a process on this host")
	}
	if hostSpy.ran.Load() {
		t.Fatal("the tool executor was entered; the gate did not run before execution")
	}
	if !strings.Contains(res.Error, "CUI") {
		t.Errorf("refusal does not name the classification it refused: %q", res.Error)
	}
	if !strings.Contains(res.Error, "code execution refused") {
		t.Errorf("refusal is not an ExecutionRefusal; a caller cannot tell it from a tool failure: %q", res.Error)
	}
}

// TestExecuteApprovedDoesNotBypassTheHostGate: a human answering "yes" to the
// permission prompt is not an assertion that the host is air-gapped.
//
// The agentic loop calls ExecuteApproved after POST /v1/tools/approve comes
// back, so if the gate sat after the permission check this is the path that
// would still be open -- and it is one of the two paths P0-37 names.
func TestExecuteApprovedDoesNotBypassTheHostGate(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "unclassified")

	exec, hostSpy, _ := newGatedExecutor(t)
	ctx := sandbox.WithClassification(context.Background(), "CUI")

	res := exec.ExecuteApproved(ctx, ToolCall{Name: "SpyRunsCodeOnHost", Params: map[string]interface{}{}})

	if res.Success || hostSpy.ran.Load() {
		t.Fatal("out-of-band approval carried a CUI payload past the host-execution gate")
	}
}

// TestHostGateAppliesWithNoClassificationInContext: the TUI and Code Mode have
// no HTTP request behind them, so nothing sets a marking. That must mean
// UNCLASSIFIED -- which is what the container path assumes -- and it must NOT
// mean "skip the gate": an operator who set host execution to never gets never
// on those paths too.
func TestHostGateAppliesWithNoClassificationInContext(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "never")

	exec, hostSpy, _ := newGatedExecutor(t)

	res := exec.Execute(context.Background(), ToolCall{Name: "SpyRunsCodeOnHost", Params: map[string]interface{}{}})

	if res.Success || hostSpy.ran.Load() {
		t.Fatal("sandbox.host_execution=never did not stop a tool call with no classification in context")
	}
	if !strings.Contains(res.Error, "host execution is disabled") {
		t.Errorf("refusal does not say the policy refused it: %q", res.Error)
	}
}

// TestHostGateAllowsUnclassifiedByDefault pins the other side, so that the
// gate cannot be "passed" by refusing everything. Document generation is the
// product feature that depends on this answer.
func TestHostGateAllowsUnclassifiedByDefault(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "unclassified")

	exec, hostSpy, _ := newGatedExecutor(t)
	ctx := sandbox.WithClassification(context.Background(), "UNCLASSIFIED")

	res := exec.Execute(ctx, ToolCall{Name: "SpyRunsCodeOnHost", Params: map[string]interface{}{}})

	if !res.Success || !hostSpy.ran.Load() {
		t.Fatalf("UNCLASSIFIED host execution was refused: success=%v error=%q", res.Success, res.Error)
	}
}

// TestHostGateAllowsCUIWhenTheOperatorDeclaresTheHostAirGapped: the gate is
// the operator's setting, not a second opinion about it.
func TestHostGateAllowsCUIWhenTheOperatorDeclaresTheHostAirGapped(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "cui")

	exec, hostSpy, _ := newGatedExecutor(t)
	ctx := sandbox.WithClassification(context.Background(), "CUI")

	res := exec.Execute(ctx, ToolCall{Name: "SpyRunsCodeOnHost", Params: map[string]interface{}{}})

	if !res.Success || !hostSpy.ran.Load() {
		t.Fatalf("sandbox.host_execution=cui did not permit a CUI payload: success=%v error=%q", res.Success, res.Error)
	}
}

// TestHostGateLeavesOtherToolsAlone: the gate is about the execution
// environment, so a tool that does not spawn a process is not touched by it.
// Without this, "everything is refused at CUI" would pass the tests above and
// break Read, Grep and the rest of the agentic loop.
func TestHostGateLeavesOtherToolsAlone(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "never")

	exec, _, plainSpy := newGatedExecutor(t)
	ctx := sandbox.WithClassification(context.Background(), "CUI")

	res := exec.Execute(ctx, ToolCall{Name: "SpyPlain", Params: map[string]interface{}{}})

	if !res.Success || !plainSpy.ran.Load() {
		t.Fatalf("a tool that runs no code on the host was refused by the host gate: %q", res.Error)
	}
}

// TestEveryHostExecutingBuiltinIsGated walks the real registry rather than
// naming CodeInterpreter and Bash.
//
// Naming them would pass forever while the third tool marked RunsCodeOnHost
// went ungated, and "a flag the next tool reopens" is the finding this item
// records. Reading the registry means a new marked tool is covered the day it
// is registered.
func TestEveryHostExecutingBuiltinIsGated(t *testing.T) {
	t.Setenv(sandbox.HostExecutionEnv, "unclassified")

	reg := NewRegistry()
	reg.RegisterBuiltins()

	exec := NewExecutor(reg)
	exec.SetAutoApproveLevel(PermissionAuto)
	exec.SetPermissionCallback(AllowAllCallback())

	ctx := sandbox.WithClassification(context.Background(), "CUI")

	gated := 0
	for _, tool := range reg.All() {
		if !tool.RunsCodeOnHost {
			continue
		}
		gated++
		res := exec.Execute(ctx, ToolCall{Name: tool.Name, Params: map[string]interface{}{}})
		if res.Success {
			t.Errorf("%s ran a CUI payload on this host", tool.Name)
			continue
		}
		if !strings.Contains(res.Error, "code execution refused") {
			t.Errorf("%s was not refused by the host-execution gate; it failed for some other reason: %q",
				tool.Name, res.Error)
		}
	}

	if gated == 0 {
		t.Fatal("no builtin is marked RunsCodeOnHost; this test is asserting nothing")
	}
}
