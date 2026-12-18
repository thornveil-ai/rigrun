// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/plan"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// P0-364 — AN "ASK" TIER THAT CANNOT ASK IS A DENY TIER.
//
// MEASURED BEFORE ANY CODE WAS WRITTEN. TestCodeModeRefusesHighRiskTools, the
// pre-existing test for this path, passed in 0.09 s with this in the log:
//
//	AUDIT | action=code_mode_event type=StepFailed ... msg="Step 1 failed:
//	       tool Bash failed: permission denied for tool: Bash"
//
// Nought-point-nine tenths of a second. Nobody was asked, nobody could have
// been, and the sentence the user got was "permission denied" — which names
// neither who denied it nor how it could ever be allowed.
//
// THE ROW'S PREMISE IS PARTLY REFUTED, and this matters because acting on it as
// written would have built a second approval system beside the one that already
// works. The row says a PermissionAsk tool is refused "with no UI that could
// grant it". The UI exists and is complete: ToolApprovalDialog renders the tool,
// its arguments, its risk level, whether it runs code on this host, what
// isolation contains it, and a countdown to the deadline — and answers on
// POST /v1/tools/approve, which delivers into ToolApprovalRegistry. The agentic
// chat loop has used every piece of that since P0-34.
//
// What was true is narrower and is this repo's signature defect: CODE MODE WAS
// NEVER JOINED TO IT. newCodeModeToolExecutor installed DenyHighRiskCallback and
// the runner never consulted the approval registry, so the one Code Mode path
// had a refusal where the chat path had a question.
//
// These tests drive the real HTTP surface — the same rig as
// codemode_execution_test.go, real middleware, real bearer token — and answer on
// the real POST /v1/tools/approve. Nothing spawns a process: the tool that is
// approved and executed is Write, into the test's own t.TempDir(); the tool that
// carries the host-execution facts is Bash, and it is REJECTED, so the shell is
// never reached.

// approve answers a pending tool call on the endpoint the desktop uses.
func (r *codeModeRig) approveTool(t *testing.T, callID, toolName string, approved bool) int {
	t.Helper()

	body, err := json.Marshal(ToolApprovalRequest{
		ToolCallID: callID,
		ToolName:   toolName,
		Approved:   approved,
	})
	if err != nil {
		t.Fatalf("marshal approval: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, r.ts.URL+"/v1/tools/approve", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+r.jwt)

	resp, err := r.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("POST /v1/tools/approve: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Logf("POST /v1/tools/approve -> %d %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return resp.StatusCode
}

// getStatus reads GET /v1/code/mode — the only channel Code Mode has to the
// user, and therefore the only place a question can appear.
//
// It returns the status code alongside the body rather than failing on a
// non-200, because the polling loop below has to tell three answers apart and
// a t.Fatal here collapses them into one. THIS WAS MEASURED, not anticipated:
// the first falsification run of these tests reported
//
//	GET /v1/code/mode = 429 (Too Many Requests)
//
// which is true, useless, and hides the actual verdict. The loop had hammered
// the endpoint five hundred times waiting for a question the mutated build was
// never going to raise, and tripped the rate limiter before it could say so. A
// test that fails for a reason other than the one it is about is the
// "instrument certifies the wrong thing" failure in miniature, and the fix is
// the same three answers a gate owes: it worked, it is wrong, or it could not
// be checked.
func (r *codeModeRig) getStatus(t *testing.T) (int, map[string]any) {
	t.Helper()

	req, err := http.NewRequest(http.MethodGet, r.ts.URL+"/v1/code/mode", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+r.jwt)

	resp, err := r.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("GET /v1/code/mode: %v", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		return resp.StatusCode, map[string]any{"_raw": strings.TrimSpace(string(raw))}
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("decode status: %v (%s)", err, string(raw))
	}
	return resp.StatusCode, decoded
}

// awaitPendingApproval approves the plan, then polls the status endpoint until
// a question appears on it. Returns the pending_approval object.
//
// It polls rather than sleeps a fixed amount, and it fails with the last status
// body it saw, because "no question ever appeared" and "the question appeared
// and I missed it" are different bugs and the body tells them apart.
func (r *codeModeRig) awaitPendingApproval(t *testing.T) map[string]any {
	t.Helper()

	if status, body := r.post(t, CodeModeCommandRequest{Command: "approve"}); status != http.StatusOK {
		t.Fatalf("approve plan: status %d body %v", status, body)
	}

	var last map[string]any
	answered, throttled := 0, 0
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		code, body := r.getStatus(t)
		if code == http.StatusTooManyRequests {
			throttled++
			time.Sleep(250 * time.Millisecond)
			continue
		}
		answered++
		last = body
		if pa, ok := last["pending_approval"].(map[string]any); ok {
			return pa
		}
		// Slower than the desktop's own two-second poll, but fast enough to keep
		// the test short and slow enough that ten seconds of it does not turn into
		// a rate-limit test.
		time.Sleep(100 * time.Millisecond)
	}
	if answered == 0 {
		// COULD NOT CHECK. The endpoint never answered, so this says nothing
		// about whether Code Mode asks.
		t.Fatalf("GET /v1/code/mode never answered 200 in 10s (%d throttled). "+
			"This test could not check its subject; last body = %#v", throttled, last)
	}
	t.Fatalf("no pending_approval ever appeared on GET /v1/code/mode within 10s "+
		"across %d successful polls (%d throttled).\n"+
		"This is the P0-364 defect: an Ask-level tool was refused without the user being asked.\n"+
		"last status = %#v", answered, throttled, last)
	return nil
}

// awaitArchived polls history until the run lands, without approving first —
// the caller has already approved and answered the tool question.
func (r *codeModeRig) awaitArchived(t *testing.T) map[string]any {
	t.Helper()

	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		status, body := r.post(t, CodeModeCommandRequest{Command: "history"})
		if status != http.StatusOK {
			t.Fatalf("history: status %d body %v", status, body)
		}
		if plans, _ := body["plans"].([]any); len(plans) > 0 {
			last, ok := plans[len(plans)-1].(map[string]any)
			if !ok {
				t.Fatalf("history entry is not an object: %#v", plans[len(plans)-1])
			}
			return last
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("plan never reached history within 15s")
	return nil
}

// THE HEADLINE. A PermissionAsk tool reaches the user, the user says yes, and
// the tool runs — end to end, over HTTP, on the two endpoints the desktop uses.
//
// Write is RiskHigh and PermissionAsk. Before this change the step failed in
// under a tenth of a second with "permission denied for tool: Write" and the
// file was never created. The file's existence afterwards is the evidence a
// mock cannot fake: nothing but a real, approved execution puts it on disk.
func TestCodeModeAsksTheUserAndRunsTheToolWhenTheySayYes(t *testing.T) {
	const marker = "P0-364-APPROVED-BY-A-HUMAN"

	dir := t.TempDir()
	path := filepath.Join(dir, "approved.txt")
	pathJSON, err := json.Marshal(path)
	if err != nil {
		t.Fatalf("marshal path: %v", err)
	}

	planJSON := `{
		"description": "Write a file the user must approve",
		"steps": [
			{
				"description": "Write the evidence file",
				"tool_calls": [
					{"name": "Write", "arguments": {"file_path": ` + string(pathJSON) + `, "content": "` + marker + `"},
					 "description": "create the evidence file"}
				]
			}
		]
	}`

	rig := newCodeModeRig(t, planJSON)
	if status, body := rig.post(t, CodeModeCommandRequest{Task: "write a file"}); status != http.StatusOK {
		t.Fatalf("submit task: status %d body %v", status, body)
	}

	ask := rig.awaitPendingApproval(t)

	// The question has to be answerable and has to say what it is asking about.
	callID, _ := ask["tool_call_id"].(string)
	if callID == "" {
		t.Fatal("pending_approval carries no tool_call_id, so the answer has nothing to name")
	}
	if got, _ := ask["tool_name"].(string); got != "Write" {
		t.Errorf("pending_approval tool_name = %q, want Write", got)
	}
	// The planner's own words for this call. It is the CALL's description, not
	// the enclosing step's: plan.ToolRunner is handed a plan.ToolCall and the
	// step is not reachable from that seam. See CodeModePendingApproval.
	if got, _ := ask["call_description"].(string); got != "create the evidence file" {
		t.Errorf("pending_approval call_description = %q, want the planner's words for this call", got)
	}
	// The arguments are the decision. A prompt that does not show them is asking
	// the user to approve a name.
	input, _ := ask["tool_input"].(map[string]any)
	if got, _ := input["file_path"].(string); got != path {
		t.Errorf("pending_approval tool_input.file_path = %q, want %q", got, path)
	}
	// P3-93's countdown, and it must be time REMAINING, not the window replayed.
	secs, ok := ask["timeout_seconds"].(float64)
	if !ok || secs <= 0 || secs > ApprovalWindow.Seconds() {
		t.Errorf("pending_approval timeout_seconds = %v, want 0 < n <= %v", ask["timeout_seconds"], ApprovalWindow.Seconds())
	}

	// The file must not exist yet: the run is BLOCKED on the question, not
	// running ahead of it.
	if _, err := os.Stat(path); err == nil {
		t.Fatal("the tool ran before the user answered — the prompt is decorative")
	}

	if code := rig.approveTool(t, callID, "Write", true); code != http.StatusOK {
		t.Fatalf("POST /v1/tools/approve = %d, want 200", code)
	}

	archived := rig.awaitArchived(t)
	step := firstStep(t, archived)
	if gotErr, _ := step["error"].(string); gotErr != "" {
		t.Fatalf("step failed after the user approved it: %s", gotErr)
	}
	if got, _ := step["status"].(string); got != "Complete" {
		t.Errorf("step status = %q, want Complete", got)
	}

	// The evidence: the file is on disk with the content the plan asked for.
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("approved Write did not create the file: %v", err)
	}
	if !strings.Contains(string(got), marker) {
		t.Fatalf("file contents = %q, want it to contain %q", string(got), marker)
	}

	// The exact sentence the defect produced. Its reappearance is the
	// regression: reverting the wiring puts it back.
	if gotErr, _ := step["error"].(string); strings.Contains(gotErr, "permission denied for tool") {
		t.Errorf("the silent denial is back: %q", gotErr)
	}
}

// THE SECOND HALF OF THE ROW, AND THE ONE ADJACENT TO P0-352: the question has
// to carry whether approving it runs code on this machine, and what contains it.
//
// Bash is RiskCritical, RunsCodeOnHost and IsolationNone. The prompt must say
// all three. It is REJECTED here, so nothing is executed — and the rejection has
// to produce a sentence that says a human rejected it, not a bare "permission
// denied" that reads identically to the defect.
func TestCodeModeAskStatesHostExecutionAndIsolationThenHonoursAReject(t *testing.T) {
	planJSON := `{
		"description": "Try to run a shell command",
		"steps": [
			{
				"description": "Run a command",
				"tool_calls": [
					{"name": "Bash", "arguments": {"command": "echo hello"}, "description": "shell"}
				]
			}
		]
	}`

	rig := newCodeModeRig(t, planJSON)
	if status, body := rig.post(t, CodeModeCommandRequest{Task: "run a command"}); status != http.StatusOK {
		t.Fatalf("submit task: status %d body %v", status, body)
	}

	ask := rig.awaitPendingApproval(t)

	if got, _ := ask["runs_code_on_host"].(bool); !got {
		t.Error("pending_approval runs_code_on_host = false for Bash. " +
			"Approving a host execution while believing it is contained is the worst " +
			"outcome this prompt can produce (P0-352).")
	}
	if got, _ := ask["isolation"].(string); got != tools.IsolationNone.String() {
		t.Errorf("pending_approval isolation = %q, want %q", got, tools.IsolationNone.String())
	}
	if got, _ := ask["risk_level"].(string); got != tools.RiskCritical.String() {
		t.Errorf("pending_approval risk_level = %q, want %q", got, tools.RiskCritical.String())
	}

	callID, _ := ask["tool_call_id"].(string)
	if code := rig.approveTool(t, callID, "Bash", false); code != http.StatusOK {
		t.Fatalf("POST /v1/tools/approve (reject) = %d, want 200", code)
	}

	archived := rig.awaitArchived(t)
	if got, _ := archived["status"].(string); got != "Failed" {
		t.Errorf("plan status = %q, want Failed — a rejected tool must not run", got)
	}
	step := firstStep(t, archived)
	gotErr, _ := step["error"].(string)
	if !strings.Contains(gotErr, "you rejected") {
		t.Errorf("step error = %q, want it to say the USER rejected it. "+
			"A refusal that does not name its reason is the defect wearing a dialog.", gotErr)
	}
	if strings.Contains(gotErr, "permission denied for tool") {
		t.Errorf("the pre-P0-364 silent denial is back: %q", gotErr)
	}
}

// A plan step that asks for a tool nobody can grant must SAY SO. NO FALLBACKS:
// the one thing a permission that cannot be granted must never do is deny in
// silence, which is exactly what DenyHighRiskCallback did.
//
// This drives the runner directly because the wired server always supplies an
// approval registry; the state under test is a build that does not.
func TestCodeModeSaysSoWhenThereIsNobodyToAsk(t *testing.T) {
	reg := tools.NewRegistry()
	runner := &toolCallRunner{
		exec:     newCodeModeToolExecutor(reg),
		registry: reg,
		// approvals and board deliberately nil: no channel to ask on.
	}

	_, err := runner.Run(context.Background(), plan.ToolCall{
		Name:      "Write",
		Arguments: map[string]interface{}{"file_path": filepath.Join(t.TempDir(), "x"), "content": "y"},
	})
	if err == nil {
		t.Fatal("a tool that needs approval ran with no way to ask for it")
	}
	for _, want := range []string{"Write", "approval", "cannot be granted", "Nothing was executed"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("refusal %q does not contain %q", err.Error(), want)
		}
	}
}

// Deny is the default on every non-answer. Three of the four outcomes are
// exercised directly; the fourth is the 60-second arm and is covered by
// TestCodeModeApprovalExpiresClosedRatherThanOpen below.
func TestCodeModeAskDefaultsToDeny(t *testing.T) {
	t.Run("a delivered no is a no", func(t *testing.T) {
		reg := NewToolApprovalRegistry()
		go func() {
			for i := 0; i < 500; i++ {
				if reg.Deliver("c1", "Write", approvalDecision{Approved: false, AlwaysAllow: true}) == deliveryOK {
					return
				}
				time.Sleep(2 * time.Millisecond)
			}
		}()
		outcome, always := reg.requestApprovalWithOutcome(context.Background(), "c1", "Write")
		if outcome != codeModeAskRejected {
			t.Errorf("outcome = %v, want rejected", outcome)
		}
		// The flag travels; the REFUSAL is grantAlwaysAllow's, which is the one
		// site in this server that mints a grant. This assertion was briefly
		// written the other way round and TestDenialWithAlwaysAllowGrantsNothing
		// caught it: zeroing the flag here puts the P0-77 rule in two places,
		// and a rule enforced in two places is a rule that will one day be
		// enforced in one.
		if !always {
			t.Error("the always_allow flag was dropped before the caller could hand it to grantAlwaysAllow")
		}
		if _, granted := grantAlwaysAllow(tools.NewRegistry(), "run-1", "Write", "c1", false, always); granted {
			t.Error("a denial carrying always_allow minted a grant")
		}
	})

	t.Run("an abandoned run is a no", func(t *testing.T) {
		reg := NewToolApprovalRegistry()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer cancel()
		outcome, _ := reg.requestApprovalWithOutcome(ctx, "c2", "Write")
		if outcome != codeModeAskAbandoned {
			t.Errorf("outcome = %v, want abandoned", outcome)
		}
		if reg.PendingCount() != 0 {
			t.Errorf("PendingCount = %d after abandonment, want 0", reg.PendingCount())
		}
	})

	t.Run("only an approved delivery is a yes", func(t *testing.T) {
		reg := NewToolApprovalRegistry()
		go func() {
			for i := 0; i < 500; i++ {
				if reg.Deliver("c3", "Write", approvalDecision{Approved: true, AlwaysAllow: true}) == deliveryOK {
					return
				}
				time.Sleep(2 * time.Millisecond)
			}
		}()
		outcome, always := reg.requestApprovalWithOutcome(context.Background(), "c3", "Write")
		if outcome != codeModeAskApproved || !always {
			t.Errorf("outcome = %v alwaysAllow = %v, want approved/true", outcome, always)
		}
	})
}

// The 60-second arm, for real. It is slow by construction — ApprovalWindow is a
// package constant and shrinking it for a test would be testing a different
// timeout than the one that ships — so it is skipped under -short and runs
// otherwise. A prompt that grants on a missed click is worse than no prompt, and
// this is the only test that proves it does not.
func TestCodeModeApprovalExpiresClosedRatherThanOpen(t *testing.T) {
	if testing.Short() {
		t.Skip("takes ApprovalWindow (" + ApprovalWindow.String() + ") to run; -short skips it")
	}
	reg := NewToolApprovalRegistry()
	start := time.Now()
	outcome, always := reg.requestApprovalWithOutcome(context.Background(), "expiring", "Bash")
	elapsed := time.Since(start)

	if outcome != codeModeAskExpired {
		t.Errorf("outcome = %v after %v, want expired", outcome, elapsed)
	}
	if always {
		t.Error("an expired prompt granted always-allow")
	}
	if elapsed < ApprovalWindow {
		t.Errorf("waited %v, want at least ApprovalWindow (%v)", elapsed, ApprovalWindow)
	}
}

// A PermissionNever tool is not an Ask, and must not consume a human decision.
// Asking a question whose only possible answer is "refused anyway" is how people
// learn to click through dialogs.
func TestCodeModeDoesNotAskAboutWhatIsNeverPermitted(t *testing.T) {
	reg := tools.NewRegistry()
	reg.SetPermissionOverride("Read", tools.PermissionNever)

	approvals := NewToolApprovalRegistry()
	runner := &toolCallRunner{
		exec:      newCodeModeToolExecutor(reg),
		registry:  reg,
		approvals: approvals,
		board:     newCodeModeAskBoard(),
	}

	_, err := runner.Run(context.Background(), plan.ToolCall{
		Name:      "Read",
		Arguments: map[string]interface{}{"file_path": filepath.Join(t.TempDir(), "x")},
	})
	if err == nil {
		t.Fatal("a never-permitted tool ran")
	}
	if !strings.Contains(err.Error(), "never permitted") {
		t.Errorf("refusal = %q, want it to say the tool is never permitted", err.Error())
	}
	if approvals.PendingCount() != 0 {
		t.Errorf("PendingCount = %d: a question was raised that could not have been granted", approvals.PendingCount())
	}
}

// The question on the poll is the SAME SHAPE as the question on the SSE stream.
// The client renders one component for both, so a key that differs by a byte is
// a prompt that does not appear — the P3-159 producer/consumer shape again.
func TestCodeModePendingApprovalMatchesTheSSEWireShape(t *testing.T) {
	reg := tools.NewRegistry()
	ev := approvalPrompt(reg, "call-1", "Bash", map[string]interface{}{"command": "echo hi"})

	sse, err := json.Marshal(ev)
	if err != nil {
		t.Fatalf("marshal event: %v", err)
	}
	var sseKeys map[string]any
	if err := json.Unmarshal(sse, &sseKeys); err != nil {
		t.Fatalf("decode event: %v", err)
	}

	polled, err := json.Marshal(CodeModePendingApproval{toolPendingApprovalEvent: ev})
	if err != nil {
		t.Fatalf("marshal pending: %v", err)
	}
	var polledKeys map[string]any
	if err := json.Unmarshal(polled, &polledKeys); err != nil {
		t.Fatalf("decode pending: %v", err)
	}

	for k, want := range sseKeys {
		got, ok := polledKeys[k]
		if !ok {
			t.Errorf("pending_approval drops the SSE field %q; the dialog reads it and would render nothing", k)
			continue
		}
		if !jsonEqual(got, want) {
			t.Errorf("pending_approval[%q] = %v, SSE event = %v", k, got, want)
		}
	}
	// And the two fields the poll adds, which the SSE event has no need of.
	if _, ok := polledKeys["always_allow_available"]; !ok {
		t.Error("pending_approval has no always_allow_available: the client cannot tell whether the button works")
	}
}

func jsonEqual(a, b any) bool {
	ab, err1 := json.Marshal(a)
	bb, err2 := json.Marshal(b)
	return err1 == nil && err2 == nil && bytes.Equal(ab, bb)
}

// The countdown counts DOWN. The poll arrives up to one interval after the
// question was raised, so replaying the full window on every poll would produce
// a countdown that never reaches zero on a prompt the server has stopped waiting
// for — P3-93's "an expired prompt sat there looking live", by a slower route.
func TestCodeModeAskPublishesTimeRemainingNotTheWindow(t *testing.T) {
	board := newCodeModeAskBoard()
	board.raise(CodeModePendingApproval{
		toolPendingApprovalEvent: toolPendingApprovalEvent{
			ToolCallID:     "c1",
			ToolName:       "Bash",
			TimeoutSeconds: int(ApprovalWindow.Seconds()),
		},
	})

	// 10 seconds after it was raised, ~50 remain.
	later := time.Now().Add(10 * time.Second)
	got := board.current(later)
	if got == nil {
		t.Fatal("no question on the board")
	}
	if want := int(ApprovalWindow.Seconds()) - 10; got.TimeoutSeconds > want || got.TimeoutSeconds < want-2 {
		t.Errorf("timeout_seconds = %d ten seconds in, want ~%d", got.TimeoutSeconds, want)
	}

	// Past the window it is zero, never negative: a negative deadline renders as
	// a countdown running backwards.
	if got := board.current(time.Now().Add(2 * ApprovalWindow)); got == nil || got.TimeoutSeconds != 0 {
		t.Errorf("timeout_seconds past the window = %#v, want 0", got)
	}

	// And clearing is scoped to the call that raised it: answering an old
	// question must not withdraw a newer one.
	board.clear("some-other-call")
	if board.current(time.Now()) == nil {
		t.Error("clearing a different call ID withdrew the live question")
	}
	board.clear("c1")
	if board.current(time.Now()) != nil {
		t.Error("the question survived being cleared by its own call ID")
	}
}
