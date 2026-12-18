// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"strings"
	"testing"
)

// P0-34, executor-level contract.
//
// The HTTP-level proof lives in internal/server
// (TestBashOverHTTPIsRefusedWithoutApproval), which is the verification that
// matters: it drives the route that had the hole. These tests cover the parts
// of the contract that route cannot reach — the per-call approval the agentic
// loop needs, and the cap that stops the hole being reopened by configuration
// rather than by code.

// askRegistry holds one PermissionAsk tool, one PermissionAuto tool, and one
// PermissionNever tool, all with the same trivial executor, so the only
// variable is the permission level.
func askRegistry() *Registry {
	r := &Registry{
		tools:     make(map[string]*Tool),
		overrides: make(map[string]PermissionLevel),
		grants:    newGrantStore(),
	}
	r.Register(&Tool{
		Name: "AskTool", RiskLevel: RiskHigh, Permission: PermissionAsk,
		Executor: &mockToolExecutor{result: Result{Success: true, Output: "ask ran"}},
	})
	r.Register(&Tool{
		Name: "AutoTool", RiskLevel: RiskLow, Permission: PermissionAuto,
		Executor: &mockToolExecutor{result: Result{Success: true, Output: "auto ran"}},
	})
	r.Register(&Tool{
		Name: "NeverTool", RiskLevel: RiskCritical, Permission: PermissionNever,
		Executor: &mockToolExecutor{result: Result{Success: true, Output: "never ran"}},
	})
	return r
}

// TestNewExecutor_DoesNotAutoApproveAskTools is the defect in one assertion.
//
// The default executor must not approve an Ask-level tool on its own. Before
// P0-34 it did: autoApprove defaulted to PermissionAsk (1) and the check was
// `toolPermission <= autoApprove`, so 1 <= 1 was true and the callback below
// was never consulted.
func TestNewExecutor_DoesNotAutoApproveAskTools(t *testing.T) {
	t.Parallel()

	exec := NewExecutor(askRegistry())
	// DenyAll makes the assertion unambiguous: if the callback is reached at
	// all, the answer is no. A pass therefore means "the callback was reached",
	// which is the property under test.
	exec.SetPermissionCallback(DenyAllCallback())

	result := exec.Execute(context.Background(), ToolCall{Name: "AskTool"})
	if result.Success {
		t.Fatalf("an Ask-level tool was executed without the callback being consulted: %+v", result)
	}
	if !strings.Contains(result.Error, "permission denied") {
		t.Fatalf("error = %q, want a permission denial", result.Error)
	}

	// The other half: the default must still run the tools it is supposed to.
	if got := exec.Execute(context.Background(), ToolCall{Name: "AutoTool"}); !got.Success {
		t.Fatalf("a PermissionAuto tool was refused by the default executor: %+v", got)
	}
}

// TestSetAutoApproveLevel_CannotReachAsk is the cap.
//
// The bug was a default, but the shape of it — "auto-approve everything up to
// and including Ask" — remained expressible. Any deployment, or any future
// caller, could reopen it with one line and no code review would flag it as a
// security change. It is now not expressible.
func TestSetAutoApproveLevel_CannotReachAsk(t *testing.T) {
	t.Parallel()

	for _, level := range []PermissionLevel{PermissionAsk, PermissionNever} {
		exec := NewExecutor(askRegistry())
		exec.SetPermissionCallback(DenyAllCallback())
		exec.SetAutoApproveLevel(level)

		result := exec.Execute(context.Background(), ToolCall{Name: "AskTool"})
		if result.Success {
			t.Errorf("SetAutoApproveLevel(%s) reopened P0-34: an Ask-level tool ran "+
				"without the callback", level)
		}
		if got := exec.autoApprove; got != PermissionAuto {
			t.Errorf("SetAutoApproveLevel(%s): autoApprove = %s, want %s", level, got, PermissionAuto)
		}
	}
}

// TestExecuteApproved_SatisfiesAskButNotNever covers the agentic loop's path.
//
// The loop emits tool_pending_approval over SSE and blocks on
// POST /v1/tools/approve. When the human says yes, refusing anyway would be a
// false refusal — so ExecuteApproved exists. It must satisfy "ask" and must
// NOT satisfy "never", whose own documentation reads "never allowed, even with
// user approval".
func TestExecuteApproved_SatisfiesAskButNotNever(t *testing.T) {
	t.Parallel()

	exec := NewExecutor(askRegistry())
	exec.SetPermissionCallback(DenyAllCallback())

	approved := exec.ExecuteApproved(context.Background(), ToolCall{Name: "AskTool"})
	if !approved.Success {
		t.Fatalf("a human approved this call and it was refused anyway: %+v\n"+
			"closing P0-34 must not break the agentic approval flow", approved)
	}
	if approved.Output != "ask ran" {
		t.Errorf("output = %q, want the tool's output", approved.Output)
	}

	never := exec.ExecuteApproved(context.Background(), ToolCall{Name: "NeverTool"})
	if never.Success {
		t.Fatalf("PermissionNever was overridden by user approval: %+v\n"+
			"the constant reads \"never allowed, even with user approval\"", never)
	}
}

// TestExecuteApproved_HonoursPathBasedDenial guards the other bypass worth
// worrying about.
//
// GetPermissionWithParams checks PermissionFunc FIRST specifically so that a
// path-based security denial cannot be overridden by a user preference. An
// out-of-band approval must not be a way around it either: a user approving
// "Read a file" has not approved reading /etc/shadow.
func TestExecuteApproved_HonoursPathBasedDenial(t *testing.T) {
	t.Parallel()

	r := &Registry{
		tools:     make(map[string]*Tool),
		overrides: make(map[string]PermissionLevel),
		grants:    newGrantStore(),
	}
	r.Register(&Tool{
		Name: "PathGated", RiskLevel: RiskLow, Permission: PermissionAuto,
		PermissionFunc: func(params map[string]interface{}) PermissionLevel {
			if p, _ := params["path"].(string); strings.Contains(p, "secret") {
				return PermissionNever
			}
			return PermissionAuto
		},
		Executor: &mockToolExecutor{result: Result{Success: true, Output: "read"}},
	})

	exec := NewExecutor(r)

	denied := exec.ExecuteApproved(context.Background(),
		ToolCall{Name: "PathGated", Params: map[string]interface{}{"path": "/etc/secret"}})
	if denied.Success {
		t.Fatalf("a PermissionFunc denial was overridden by out-of-band approval: %+v", denied)
	}

	ok := exec.ExecuteApproved(context.Background(),
		ToolCall{Name: "PathGated", Params: map[string]interface{}{"path": "/tmp/ordinary"}})
	if !ok.Success {
		t.Fatalf("an allowed path was refused: %+v", ok)
	}
}
