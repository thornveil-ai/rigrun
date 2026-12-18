// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/storage"
)

// CODE MODE: THE ASK
//
// P0-364. Code Mode planned in 105 seconds and could never execute, because
// the executor it dispatches through carried DenyHighRiskCallback and nothing
// else -- so a tool marked PermissionAsk was refused without anybody being
// asked. The row called that "an 'ask' tier that cannot ask", and it is right:
// with no channel to raise a question on, Ask is a second spelling of Deny.
//
// THE BRIEF'S PREMISE IS HALF WRONG, AND THE HALF THAT IS WRONG IS THE
// EXPENSIVE ONE. The row says there is "no UI that could grant it". There is.
// The product ships a complete, four-field approval dialog
// (features/chat/components/tool-approval-dialog.tsx), a blocking registry
// (ToolApprovalRegistry), a prompt builder that reads the facts off the tool
// registry rather than from the caller (approvalPrompt), and an endpoint that
// delivers the answer (POST /v1/tools/approve). All of it is live, and the
// agentic chat loop uses all of it.
//
// What was missing was the JOIN. This is the same defect this repo keeps
// producing -- a built capability whose halves were never connected (P1-7,
// P0-146, P0-240 in this very feature) -- and the honest fix is therefore NOT
// a second approval mechanism. It is Code Mode asking on the channel that
// already exists.
//
// The one thing Code Mode genuinely lacks is a PUSH channel: it has no SSE
// stream, only GET /v1/code/mode, which the desktop already polls every two
// seconds while a plan executes. So the question is published on that poll --
// CodeModeStatusResponse.PendingApproval -- and the answer comes back on the
// unmodified POST /v1/tools/approve. No new endpoint, no second dialog, no
// second timeout.
//
// Four properties are load-bearing and each is tested:
//
//  1. THE USER IS TOLD WHAT THEY ARE APPROVING. The prompt is built by
//     approvalPrompt, so it carries runs_code_on_host, isolation, risk_level
//     and the arguments -- the four fields P3-165 established -- plus the plan
//     step that wants it, which the chat path has no equivalent of.
//  2. ISOLATION IS STATED, AND "UNKNOWN" STAYS UNKNOWN. P0-352 is the adjacent
//     row: code runs on the host and the product does not say so. Every tool
//     Code Mode can reach declares its own Isolation, and a tool that declares
//     none renders as "unknown" rather than as anything reassuring.
//  3. DENY IS THE DEFAULT ON TIMEOUT OR DISMISSAL. The wait is
//     ToolApprovalRegistry's own, whose select falls through to a refusal after
//     ApprovalWindow. Nothing here can turn a missed click into a yes.
//  4. A REFUSAL SAYS WHY. Rejected, expired, abandoned, never-permitted and
//     no-channel are five different sentences, not one silent denial. The
//     sentence lands in the step error, which P0-240 wired through to
//     CodeModeStatusResponse.LastError, so the panel can show it.

// codeModeAskOutcome is how one ask ended. It exists because "not approved" is
// four different facts and the user is owed the right one: a rejection is a
// decision, an expiry is a decision NOT made, an abandonment is the run going
// away underneath the question, and they read very differently in a step error.
type codeModeAskOutcome int

const (
	// codeModeAskApproved: a human answered yes to this specific call.
	codeModeAskApproved codeModeAskOutcome = iota

	// codeModeAskRejected: a human answered no.
	codeModeAskRejected

	// codeModeAskExpired: ApprovalWindow elapsed with no answer. DENY. This is
	// the default, and it is the whole reason the wait is a select with a
	// timeout arm rather than a blocking receive.
	codeModeAskExpired

	// codeModeAskAbandoned: the caller's context ended first -- the plan was
	// cancelled, or the step timed out -- so nobody is waiting for the answer.
	codeModeAskAbandoned
)

// requestApprovalWithOutcome is RequestApproval that distinguishes a rejection
// from an expiry, and that gives up when its caller's context does.
//
// It is the implementation of both: RequestApproval delegates here rather than
// keeping a second copy of the same select. Two implementations of one wait is
// exactly how the agentic path and this one would drift apart, and P1-17 is the
// row for that class.
//
// The registry is the SAME registry POST /v1/tools/approve delivers into, which
// is the entire point: registering here is what makes the existing endpoint,
// the existing dialog and the existing confused-deputy check (Deliver refuses an
// answer naming a different tool) work for Code Mode with no changes.
func (r *ToolApprovalRegistry) requestApprovalWithOutcome(ctx context.Context, toolCallID, toolName string) (codeModeAskOutcome, bool) {
	outcome, always, _ := r.requestApprovalWithPolicy(ctx, toolCallID, toolName, "", nil)
	return outcome, always
}

func (r *ToolApprovalRegistry) requestApprovalWithPolicy(
	ctx context.Context,
	toolCallID, toolName, userID string,
	allowsByMode func(storage.ToolApprovalMode) bool,
) (codeModeAskOutcome, bool, storage.ToolApprovalMode) {
	ch := make(chan approvalDecision, 1)

	r.mu.Lock()
	r.pending[toolCallID] = pendingApproval{
		ch:           ch,
		toolName:     toolName,
		userID:       userID,
		allowsByMode: allowsByMode,
	}
	r.mu.Unlock()

	defer func() {
		r.mu.Lock()
		delete(r.pending, toolCallID)
		r.mu.Unlock()
	}()

	select {
	case decision := <-ch:
		if !decision.Approved {
			return codeModeAskRejected, decision.AlwaysAllow, ""
		}
		return codeModeAskApproved, decision.AlwaysAllow, decision.PolicyMode
	case <-ctx.Done():
		return codeModeAskAbandoned, false, ""
	case <-time.After(ApprovalWindow):
		// Auto-reject on timeout. A prompt that grants on a missed click is
		// worse than no prompt at all.
		return codeModeAskExpired, false, ""
	}
}

// CodeModePendingApproval is the question a Code Mode run is blocked on, as it
// appears on GET /v1/code/mode.
//
// It embeds toolPendingApprovalEvent so the wire shape is byte-identical to the
// tool_pending_approval SSE event the desktop already knows how to render.
// encoding/json promotes an embedded struct's exported fields, so
// `tool_call_id`, `tool_name`, `tool_input`, `runs_code_on_host`, `isolation`,
// `risk_level` and `timeout_seconds` appear at the top level of this object
// exactly as they do on the event. Copying the seven fields instead would have
// produced two descriptions of one thing, which is how the isolation fields got
// lost on the way to the client in the first place.
type CodeModePendingApproval struct {
	toolPendingApprovalEvent

	// CallDescription is what the plan said this tool call was for, in the
	// planner's own words.
	//
	// Code Mode asks in the middle of a multi-step plan the user approved
	// minutes ago, so "Bash wants to run" is a less complete question here than
	// it is in chat: WHICH part of the plan you approved is asking. The chat
	// loop has no equivalent and needs none.
	//
	// MEASURED, and it is the CALL's description rather than the STEP's: the
	// plan.ToolRunner seam is handed a plan.ToolCall and nothing else, so the
	// enclosing PlanStep.Description is not reachable from here. Widening that
	// interface to carry it is a change to the plan package and to every
	// implementation of ToolRunner, which is not worth making for a label --
	// the panel beside the dialog is already showing the plan and its running
	// step. Named rather than quietly mislabelled: a field called
	// step_description holding a call's description is how a UI ends up
	// asserting something nobody checked.
	CallDescription string `json:"call_description,omitempty"`

	// AlwaysAllowAvailable says whether a standing grant can be made from this
	// prompt. It is a statement about capability, not a preference.
	//
	// It is true when the ask is scoped to a real plan run, and false when it is
	// not. A grant with no run to be scoped to is refused by
	// Registry.GrantAlwaysAllow (ErrGrantSessionRequired), and a button that
	// silently buys nothing is precisely the P0-92 defect -- "Always Allow" as
	// two words that did not do what they said. The client hides the button
	// when this is false rather than offering a purchase that will not clear.
	AlwaysAllowAvailable bool `json:"always_allow_available"`
}

// codeModeAsk is one live question plus the moment it was raised, so the
// deadline sent to the client can be recomputed as time REMAINING.
type codeModeAsk struct {
	pending CodeModePendingApproval
	raised  time.Time
}

// codeModeAskBoard holds the question a Code Mode run is currently blocked on,
// for the status poll to publish.
//
// A poll is not a push, and that difference is not free: the client learns
// about the question up to one poll interval after it was raised. The board
// therefore does NOT re-send the full ApprovalWindow on every poll -- it sends
// what is actually left. A countdown that restarts at 60 every two seconds
// would never reach zero, and the user would click Approve on a prompt the
// server stopped waiting for. This is P3-93's finding (an expired prompt that
// still looks live) arriving by a different route.
type codeModeAskBoard struct {
	mu  sync.RWMutex
	ask *codeModeAsk
}

func newCodeModeAskBoard() *codeModeAskBoard { return &codeModeAskBoard{} }

// raise publishes a question. One Code Mode run executes its steps in sequence
// and each step's tool calls in sequence, so at most one ask is ever live.
func (b *codeModeAskBoard) raise(pending CodeModePendingApproval) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.ask = &codeModeAsk{pending: pending, raised: time.Now()}
}

// clear withdraws the question, but only if it is still the one this caller
// raised. An answered ask must never remove a later one.
func (b *codeModeAskBoard) clear(toolCallID string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.ask != nil && b.ask.pending.ToolCallID == toolCallID {
		b.ask = nil
	}
}

// current returns the live question with its deadline expressed as seconds
// remaining, or nil when nothing is pending.
//
// TimeoutSeconds is recomputed rather than replayed. It is clamped at zero and
// never goes negative: zero is what the dialog renders as "this window has
// closed", and the ask is withdrawn by the waiting goroutine a moment later.
func (b *codeModeAskBoard) current(now time.Time) *CodeModePendingApproval {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.ask == nil {
		return nil
	}
	out := b.ask.pending
	remaining := ApprovalWindow - now.Sub(b.ask.raised)
	if remaining < 0 {
		remaining = 0
	}
	out.TimeoutSeconds = int(remaining / time.Second)
	return &out
}

// codeModePendingApproval is what every Code Mode response publishes: the
// question a run is blocked on, or nil.
//
// Nil when Code Mode has never been used (no board yet) and nil when nothing is
// pending. Those two are the same answer to the client — "nothing is waiting on
// you" — and neither is a claim about whether asking is possible at all, which
// is a property of the build and surfaces as a step error if it is ever false.
func (s *Server) codeModePendingApproval() *CodeModePendingApproval {
	s.mu.RLock()
	board := s.codeModeAsks
	s.mu.RUnlock()
	if board == nil {
		return nil
	}
	return board.current(time.Now())
}

// newCodeModeApprovalID mints the identifier the answer must name.
//
// It is random rather than a counter. The agentic loop numbers its calls
// `call_<iteration>_<n>`, which is guessable, and POST /v1/tools/approve will
// deliver any answer whose ID matches something pending and whose tool name
// agrees. That is tolerable there because the ID is only alive while an SSE
// stream the same user opened is blocked on it; it is not a property worth
// copying onto a new path. An unguessable ID means an approval cannot be
// delivered by anyone who was not shown the question.
//
// A crypto/rand failure is an error, not a fallback to something weaker: the
// call is refused and the step fails saying so.
func newCodeModeApprovalID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("could not generate an approval id: %w", err)
	}
	return "codemode_" + hex.EncodeToString(b[:]), nil
}

// askForCodeModeTool raises the question, waits for the answer, and reports
// whether the call may proceed.
//
// The error it returns on a refusal is the sentence the user reads in the failed
// step, so each refusal path has its own. "Permission denied" -- what this path
// used to produce, from tools.Executor, with nobody having been asked -- is not
// among them.
func (r *toolCallRunner) askForCodeModeTool(ctx context.Context, name, callDescription string,
	args map[string]interface{}, sessionID string) error {

	if r.approvals == nil || r.board == nil {
		// NO FALLBACKS. This is the state the whole row is about, and the one
		// thing it must never do is deny in silence: a permission that cannot be
		// granted says so, and names what is missing.
		return fmt.Errorf(
			"%s needs your approval before it can run, and this server has no approval channel wired, "+
				"so the permission cannot be granted here. Nothing was executed", name)
	}

	callID, err := newCodeModeApprovalID()
	if err != nil {
		return fmt.Errorf("could not ask you about %s: %w. Nothing was executed", name, err)
	}

	// The facts come from the registry, never from the plan the model wrote.
	prompt := CodeModePendingApproval{
		toolPendingApprovalEvent: approvalPrompt(r.registry, callID, name, args),
		CallDescription:          callDescription,
		AlwaysAllowAvailable:     sessionID != "",
	}
	r.board.raise(prompt)
	defer r.board.clear(callID)

	log.Printf("AUDIT | action=code_mode_tool_approval_needed tool=%s call_id=%s run=%q runs_code_on_host=%t isolation=%s risk=%s",
		name, callID, sessionID, prompt.RunsCodeOnHost, prompt.Isolation, prompt.RiskLevel)

	workDir := ""
	if r.exec != nil {
		workDir = r.exec.GetWorkDir()
	}
	outcome, alwaysAllow, _ := r.approvals.requestApprovalWithPolicy(
		ctx,
		callID,
		name,
		"",
		func(newMode storage.ToolApprovalMode) bool {
			return evaluateToolApprovalPolicy(
				r.registry,
				sessionID,
				newMode,
				name,
				args,
				workDir,
				false,
				false,
				false,
			) == policyApprovedByMode
		},
	)

	switch outcome {
	case codeModeAskApproved:
		log.Printf("AUDIT | action=code_mode_tool_approved tool=%s call_id=%s", name, callID)
	case codeModeAskRejected:
		log.Printf("AUDIT | action=code_mode_tool_rejected tool=%s call_id=%s", name, callID)
		return fmt.Errorf("you rejected %s, so this step did not run", name)
	case codeModeAskAbandoned:
		log.Printf("AUDIT | action=code_mode_tool_abandoned tool=%s call_id=%s reason=%v", name, callID, ctx.Err())
		return fmt.Errorf("the run ended while %s was waiting for your approval (%v), so it did not run", name, ctx.Err())
	default:
		log.Printf("AUDIT | action=code_mode_tool_expired tool=%s call_id=%s window=%s", name, callID, ApprovalWindow)
		return fmt.Errorf(
			"the approval prompt for %s closed after %s with no answer, so it was denied and this step did not run",
			name, ApprovalWindow)
	}

	// The grant is minted at the one place in the server that mints grants, and
	// only with a run to scope it to. grantAlwaysAllow refuses an unapproved or
	// unscoped grant on its own; passing sessionID through unchecked is what
	// lets it do that rather than this function deciding twice.
	if alwaysAllow {
		if _, granted := grantAlwaysAllow(r.registry, sessionID, name, callID, true, true); !granted {
			// Not an error: the user said yes to THIS call and that answer
			// stands. What failed is the standing permission, and it is logged
			// by grantAlwaysAllow with a reason. AlwaysAllowAvailable is what
			// stops the client offering this when it cannot work.
			log.Printf("AUDIT | action=code_mode_always_allow_not_recorded tool=%s call_id=%s", name, callID)
		}
	}
	return nil
}
