// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"strings"
	"testing"
)

// P1-35, at the predicate the callers actually branch on.
//
// The HTTP-level proof is TestCodeInterpreterOverHTTPIsRefusedWithoutApproval
// in internal/server, which drives a real route. This one covers what that
// route cannot reach: the agentic loop's decision to ASK, which is a call to
// Registry.NeedsPermissionWithParams and nothing else, and the per-call
// approval that has to work afterwards or the ask is just a refusal with extra
// steps.
//
// The reasoning for the change itself is on the tool, next to the field.

// TestCodeInterpreterAsksBeforeRunningPythonOnTheHost is the ledger item.
func TestCodeInterpreterAsksBeforeRunningPythonOnTheHost(t *testing.T) {
	t.Parallel()

	reg := NewRegistry()
	tool := reg.Get(CodeInterpreterTool.Name)
	if tool == nil {
		t.Fatalf("%s is not in the default registry; this test would be asserting about nothing",
			CodeInterpreterTool.Name)
	}

	// The two facts that make the question worth asking. Without both, a pass
	// here says nothing: a low-risk tool need not ask, and a tool that does not
	// run code on this machine is not what P1-35 is about.
	if tool.RiskLevel != RiskCritical {
		t.Fatalf("RiskLevel = %v, want RiskCritical", tool.RiskLevel)
	}
	if !tool.RunsCodeOnHost {
		t.Fatal("RunsCodeOnHost is false; this tool executes Python in a process on this machine")
	}

	params := map[string]interface{}{"code": "print('hi')"}

	// This exact call is the agentic loop's branch — see the
	// NeedsPermissionWithParams check in internal/server/agentic_handlers.go.
	// False here means the loop emits no tool_pending_approval, waits on no
	// answer, and runs host Python on a model's say-so.
	if !reg.NeedsPermissionWithParams(CodeInterpreterTool.Name, params) {
		t.Errorf("%s does not ask. It is RiskCritical, it runs arbitrary Python on this host, "+
			"and PermissionAuto means DenyHighRiskCallback — the executor's IL5 default, whose "+
			"job is to refuse exactly this risk level — is never reached.", CodeInterpreterTool.Name)
	}

	// And on a path with nobody to ask, "ask" must resolve to a refusal rather
	// than a silent yes. This is the executor NewServer, Code Mode and the TUI
	// all build.
	exec := NewExecutor(reg)
	exec.SetPermissionCallback(DenyHighRiskCallback())
	res := exec.Execute(context.Background(), ToolCall{Name: CodeInterpreterTool.Name, Params: params})
	if res.Success {
		t.Errorf("%s ran with no approval: %q", CodeInterpreterTool.Name, res.Output)
	}
	// A refusal specifically. "python not installed" is also !Success, and would
	// leave the hole open on every machine that has Python.
	if !strings.Contains(res.Error, "permission denied") {
		t.Errorf("error = %q, want a permission denial; anything else means the request reached "+
			"the executor body and merely happened to fail", res.Error)
	}

	// The other half of asking: an answer must be able to be YES. A tool that
	// can never run is not a permission system either, and the agentic loop
	// carries a real human's approval back through this method.
	approved := exec.ExecuteApproved(context.Background(),
		ToolCall{Name: CodeInterpreterTool.Name, Params: map[string]interface{}{"code": "x = 1"}})
	if strings.Contains(approved.Error, "permission denied") {
		t.Errorf("an approved call was still refused on permission grounds: %q\n"+
			"the agentic loop asks the user and then calls ExecuteApproved; if that cannot "+
			"succeed, the approval dialog is decorative", approved.Error)
	}
}

// TestReadOnlyToolsStillDoNotAsk keeps the change honest about its scope.
//
// "Make the risky one ask" must not become "make everything ask". Read, Glob
// and Grep run without prompting, and if closing P1-35 changed that, the
// agentic loop would stop for permission on every file it looks at and somebody
// would reopen this by lowering the bar for all of them.
func TestReadOnlyToolsStillDoNotAsk(t *testing.T) {
	t.Parallel()

	reg := NewRegistry()
	for _, name := range []string{"Glob", "Grep"} {
		if reg.Get(name) == nil {
			t.Fatalf("%s is not registered", name)
		}
		if reg.NeedsPermissionWithParams(name, map[string]interface{}{"pattern": "*.go"}) {
			t.Errorf("%s now asks for permission; it reads and does not execute", name)
		}
	}
}
