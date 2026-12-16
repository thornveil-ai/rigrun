// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// P0-240. Driven in the packaged build, Approve produced:
//
//	AUDIT | action=code_mode_action type=Approve new_state=Executing
//	...2 s later...  state=Idle, zero steps, no error logged and none shown
//
// and the panel reverted to "Code mode active. Describe a task to get started."
// while still displaying the plan at 0/4.
//
// Two mechanisms, both proven here:
//
//  1. executePlan archives the failed plan, so the next status poll answers Idle
//     with no plan and StatusSummary falls through to the fresh-start string.
//  2. plan.WithEventHandler had ZERO production callers, so the controller's
//     eventHandler was nil and EventStepFailed / EventPlanFailed -- the only
//     carriers of the reason -- were dropped by emit().
//
// The desktop panel polls status-only and does not read history (P3-66), so the
// status response is the only channel a failure can reach the user through.
// This test drives the real route through the real middleware and asserts the
// user can find out why, on that channel.
//
// The plan's step names Bash, and the user REJECTS it. That is a real,
// reachable failure with a real reason, and it stands in for the field's
// "Docker was absent" without needing Docker.
//
// P0-364 changed how that failure is produced and this test changed with it.
// Bash used to be refused by DenyHighRiskCallback in under a tenth of a second
// with nobody asked -- an Ask tier with no channel to ask on. Code Mode now
// raises the question on this very status poll and blocks on the answer, so a
// test that approves the plan and waits for it to finish waits the whole
// approval window unless it answers. It answers no.
//
// The property under test is untouched: a run that failed must say WHY on the
// only channel the panel reads. What changed is that the reason is now a human
// decision rather than a policy the human was never consulted about -- which is
// a better P0-240 test, not a weaker one.
func TestApprovedPlanThatFailsSaysWhyOnTheStatusPoll(t *testing.T) {
	planJSON := `{
		"description": "Run a shell command",
		"steps": [
			{"description": "run the build", "tool_calls": [
				{"name": "Bash", "arguments": {"command": "echo hi"}, "description": "shell"}
			]}
		]
	}`
	rig := newCodeModeRig(t, planJSON)

	if status, body := rig.post(t, CodeModeCommandRequest{Task: "run a shell command"}); status != http.StatusOK {
		t.Fatalf("submit task: status %d body %v", status, body)
	}
	// Approves the PLAN, then waits for the question about the TOOL and says no.
	ask := rig.awaitPendingApproval(t)
	callID, _ := ask["tool_call_id"].(string)
	if code := rig.approveTool(t, callID, "Bash", false); code != http.StatusOK {
		t.Fatalf("POST /v1/tools/approve (reject) = %d, want 200", code)
	}

	var final map[string]any
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		_, body := rig.post(t, CodeModeCommandRequest{Command: "status"})
		if s, _ := body["state"].(string); s != "Executing" {
			final = body
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if final == nil {
		t.Fatal("run never left Executing within 10s")
	}

	if got, _ := final["state"].(string); got != "Idle" {
		t.Fatalf("state after a failed run = %q, want Idle", got)
	}

	lastErr, _ := final["last_error"].(string)
	if lastErr == "" {
		t.Fatalf("a failed run reported no last_error; the status poll is the only channel the panel reads. body=%#v", final)
	}
	// The reason must be the real one, not a generic "execution failed".
	if !strings.Contains(lastErr, "Bash") {
		t.Errorf("last_error does not name the failing tool: %q", lastErr)
	}
	if !strings.Contains(lastErr, "run the build") {
		t.Errorf("last_error does not name the failing step: %q", lastErr)
	}

	// The panel polls GET /v1/code/mode, not the POST "status" command, so the
	// GET route must carry it too. It is a SEPARATE response construction in
	// handleCodeModeStatus, and it was missed on the first pass of this fix.
	req, err := http.NewRequest(http.MethodGet, rig.ts.URL+"/v1/code/mode", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rig.jwt)
	resp, err := rig.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("GET /v1/code/mode: %v", err)
	}
	var getBody map[string]any
	if derr := json.NewDecoder(resp.Body).Decode(&getBody); derr != nil {
		t.Fatalf("decode GET body: %v", derr)
	}
	resp.Body.Close()
	if le, _ := getBody["last_error"].(string); le == "" {
		t.Fatalf("GET /v1/code/mode (the route the panel actually polls) reported no last_error: %#v", getBody)
	}

	summary, _ := final["summary"].(string)
	if strings.Contains(summary, "Describe a task to get started") {
		t.Fatalf("summary after a FAILED run is the fresh-start string: %q", summary)
	}
	if !strings.Contains(summary, "FAILED") {
		t.Errorf("summary does not disclose the failure: %q", summary)
	}
}

// The converse: a run that succeeds must NOT report a failure, and a new task
// must clear the previous run's failure rather than haunting the new plan.
func TestSuccessfulRunReportsNoLastError(t *testing.T) {
	planJSON := `{
		"description": "List this directory",
		"steps": [
			{"description": "glob", "tool_calls": [
				{"name": "Glob", "arguments": {"pattern": "*.go"}, "description": "glob"}
			]}
		]
	}`
	rig := newCodeModeRig(t, planJSON)

	if status, body := rig.post(t, CodeModeCommandRequest{Task: "list files"}); status != http.StatusOK {
		t.Fatalf("submit task: status %d body %v", status, body)
	}
	if status, body := rig.post(t, CodeModeCommandRequest{Command: "approve"}); status != http.StatusOK {
		t.Fatalf("approve: status %d body %v", status, body)
	}

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		_, body := rig.post(t, CodeModeCommandRequest{Command: "status"})
		if s, _ := body["state"].(string); s != "Executing" {
			if le, _ := body["last_error"].(string); le != "" {
				t.Fatalf("successful run reported last_error %q", le)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("run never left Executing within 10s")
}
