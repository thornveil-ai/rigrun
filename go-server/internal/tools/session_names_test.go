// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// session_names_test.go - P4-26: the two things named "session".
//
// Executor.auditSessionID (formerly Executor.sessionID) is an executor-wide
// attribution string for AU-2 audit records. ToolCall.SessionID is the
// per-call scope an always-allow grant is matched against. They are unrelated,
// and the rename is only half a fix -- a name can be undone. What actually
// stops the confusion is a test that fails when someone wires the executor's
// field into grant scoping, which is the concrete mistake P4-26 predicts:
// "the next person to read grant-scoping code will reasonably assume the
// executor's field IS the scope, and it is not."
//
// The failure that mistake produces is a widening: a grant approved for ONE
// agentic run would silently cover every call the executor ever makes.

package tools

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

// countingCallback answers every permission prompt with deny and records that
// it was consulted at all.
//
// "Was the human asked?" is the observable that matters here. A grant that
// wrongly applies does not produce a visible error -- it produces SILENCE,
// because the callback is never reached. Counting the calls is what turns that
// silence into a signal.
func countingCallback(asked *int) PermissionCallback {
	return func(tool *Tool, params map[string]interface{}) bool {
		*asked++
		return false
	}
}

// TestAuditSessionIsNotTheGrantScope is the anti-widening test.
//
// The tool is Write, not Read. Read defaults to PermissionAuto and resolves
// through a path-based PermissionFunc, so an ordinary path is auto-approved
// and the callback is never consulted -- which makes "the human was not asked"
// true whether the grant applied or not. The first draft of this test used it
// and its positive control was therefore worthless. Write is a flat
// PermissionAsk with no PermissionFunc, so being asked and not being asked are
// genuinely different outcomes. The BASELINE subtest below proves that before
// anything else runs.
func TestAuditSessionIsNotTheGrantScope(t *testing.T) {
	scratch := filepath.Join(t.TempDir(), "written.txt")
	writeParams := func() map[string]interface{} {
		return map[string]interface{}{"file_path": scratch, "content": "x"}
	}

	t.Run("baseline: without any grant the human IS asked", func(t *testing.T) {
		// The control that makes every assertion below mean something. If Write
		// were silently auto-approved, "asked == 0" would prove nothing about
		// grants and this whole test would pass over a broken scope.
		asked := 0
		e := NewExecutor(NewRegistry())
		e.SetPermissionCallback(countingCallback(&asked))
		e.Execute(context.Background(), ToolCall{Name: "Write", Params: writeParams(), SessionID: "run-a"})
		if asked != 1 {
			t.Fatalf("the human was asked %d times for an UNGRANTED Write, want 1. "+
				"This tool is auto-approved, so nothing below can distinguish a working "+
				"grant scope from a broken one.", asked)
		}
	})

	registry := NewRegistry()

	// A grant exists for exactly one agentic run.
	if _, err := registry.GrantAlwaysAllow("run-a", "Write", "call-1", 0); err != nil {
		t.Fatalf("GrantAlwaysAllow: %v", err)
	}

	exec := NewExecutor(registry)
	// The executor's OWN session is deliberately named the same as the granted
	// run. This is the trap: an implementation that read e.auditSessionID as
	// the grant scope would find a live grant here and approve silently.
	exec.SetAuditSessionID("run-a")

	t.Run("positive control: the grant DOES apply in its own run", func(t *testing.T) {
		asked := 0
		exec.SetPermissionCallback(countingCallback(&asked))
		exec.Execute(context.Background(), ToolCall{
			Name:      "Write",
			Params:    writeParams(),
			SessionID: "run-a",
		})
		if asked != 0 {
			t.Errorf("the human was asked %d times inside the granted run; the always-allow grant "+
				"is not being honoured, so the refusals below would prove nothing", asked)
		}
	})

	t.Run("a call in a DIFFERENT run is still asked", func(t *testing.T) {
		asked := 0
		exec.SetPermissionCallback(countingCallback(&asked))
		exec.Execute(context.Background(), ToolCall{
			Name:      "Write",
			Params:    writeParams(),
			SessionID: "run-b",
		})
		if asked != 1 {
			t.Errorf("the human was asked %d times, want 1. A grant scoped to run-a covered a call "+
				"in run-b -- which is what happens if grant scoping reads the executor's "+
				"audit session instead of the call's own SessionID.", asked)
		}
	})

	t.Run("an UNSCOPED call is still asked", func(t *testing.T) {
		// The sharpest case. The executor's audit session is "run-a" and a
		// live grant exists for "run-a", but this call belongs to no run. An
		// implementation reading the executor's field would approve it; the
		// correct one asks, because an empty SessionID matches no grant.
		asked := 0
		exec.SetPermissionCallback(countingCallback(&asked))
		exec.Execute(context.Background(), ToolCall{
			Name:   "Write",
			Params: writeParams(),
		})
		if asked != 1 {
			t.Errorf("the human was asked %d times for an UNSCOPED call, want 1. The executor's "+
				"audit session leaked into grant scoping, which turns a per-run grant into "+
				"a process-global one -- the exact permission P0-77 replaced.", asked)
		}
	})
}

// TestAuditSessionReachesTheAuditLogAndNothingElse pins the other direction:
// the renamed field still does the one job it has.
//
// Without this, "rename it and stop reading it" would pass the test above
// while quietly dropping session attribution from every AU-2 record.
func TestAuditSessionReachesTheAuditLogAndNothingElse(t *testing.T) {
	registry := NewRegistry()
	exec := NewExecutor(registry)

	rec := &recordingAuditLogger{}
	exec.SetAuditLogger(rec)
	exec.SetAuditSessionID("audit-session-42")
	exec.SetPermissionCallback(func(tool *Tool, params map[string]interface{}) bool { return true })

	exec.Execute(context.Background(), ToolCall{
		Name:      "Read",
		Params:    map[string]interface{}{"file_path": "nonexistent-by-design"},
		SessionID: "run-a", // deliberately DIFFERENT from the audit session
	})

	if len(rec.sessions) == 0 {
		t.Fatal("no audit record was written for the tool execution")
	}
	if got := rec.sessions[0]; got != "audit-session-42" {
		t.Errorf("audit record carried session %q, want %q. The audit log attributes to the "+
			"EXECUTOR's session; if this ever reports %q the two concepts have been "+
			"merged in the other direction.", got, "audit-session-42", "run-a")
	}
}

// recordingAuditLogger captures the session IDs handed to LogToolExecution.
type recordingAuditLogger struct {
	sessions []string
}

func (r *recordingAuditLogger) LogToolExecution(
	timestamp time.Time,
	toolName string,
	sessionID string,
	userID string,
	approved bool,
	success bool,
	errMsg string,
	duration time.Duration,
	riskLevel string,
	paramKeys []string,
) {
	r.sessions = append(r.sessions, sessionID)
}
