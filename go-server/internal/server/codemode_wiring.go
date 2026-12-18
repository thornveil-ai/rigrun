// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"fmt"
	"log"
	"sort"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/plan"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// Code Mode wiring.
//
// Every Code Mode endpoint returned 503 "code mode controller not configured".
// The controller existed, was tested, and had a config field on Server — and
// nothing in the production path ever set that field. The single missing piece
// was an implementation of plan.LLMClient, an interface with one method, which
// no production type provided.
//
// This is the same shape as the other dead features in this codebase: the
// feature is built, the seam is cut, and the two halves were never joined. It
// presents to the user as a feature that exists in the UI and fails at runtime.

// planChatBackend is the only capability plan generation needs: one
// non-streaming completion. Declared narrowly rather than taking
// backend.FullBackend so the dependency matches the use, and so this is
// testable without stubbing model management and streaming as well.
type planChatBackend interface {
	Chat(ctx context.Context, model string, messages []llm.Message) (*llm.ChatResponse, error)
}

// backendPlanClient adapts a backend to plan.LLMClient, whose single method is
// GenerateCompletion(ctx, prompt) (string, error).
type backendPlanClient struct {
	b     planChatBackend
	model string
}

// GenerateCompletion runs a one-shot, non-streaming completion.
//
// Plan generation is a single structured request with no partial value — a half
// -streamed plan is not a plan — so this deliberately uses the non-streaming
// path rather than assembling chunks.
func (c *backendPlanClient) GenerateCompletion(ctx context.Context, prompt string) (string, error) {
	if c.b == nil {
		return "", fmt.Errorf("code mode: no backend configured")
	}
	resp, err := c.b.Chat(ctx, c.model, []llm.Message{
		{Role: "user", Content: prompt},
	})
	if err != nil {
		return "", fmt.Errorf("code mode: plan generation failed: %w", err)
	}
	if resp == nil {
		return "", fmt.Errorf("code mode: backend returned no response")
	}
	content := strings.TrimSpace(resp.Message.Content)
	if content == "" {
		// An empty completion is a failure, not an empty plan. Returning ""
		// here would let the caller proceed with a plan of zero steps and
		// report success — the silent-success pattern this codebase keeps
		// producing.
		//
		// P0-1580: "backend returned an empty completion" names a symptom and
		// hands the user nothing, and it was the sentence three packaged runs
		// reached after 87-280 s of waiting. The response already carries the
		// diagnosis: done_reason "length" means the model reached the end of
		// its context window before it produced any answer. Measured on
		// gemma4:12b, that was 3,659 generated tokens of discarded reasoning
		// inside a 4,096-token context, every run. The cause is fixed in
		// llm.Client.Chat, so this branch should now be rare — but a model
		// served with a small context can still hit it, and when it does the
		// product must say what happened rather than what it saw.
		//
		// The remedy is in-app (the model picker), never homework.
		if resp.DoneReason == "length" {
			return "", fmt.Errorf(
				"code mode: %s used its whole context window before it produced a plan "+
					"(%d tokens generated, none of them an answer), so there is nothing to run. "+
					"This is not a timeout and waiting longer will not help. "+
					"Choose a model with more room for this conversation in the model picker, "+
					"then describe the task again",
				modelOrUnknown(c.model), resp.EvalCount)
		}
		return "", fmt.Errorf("code mode: backend returned an empty completion")
	}
	return content, nil
}

// P1-7: Code Mode executed nothing.
//
// The controller was reachable (see above), plans were generated, steps were
// walked — and every step set its result to "Completed (no tool executor
// configured)" and reported success, because the controller's executor field
// was nil. Its only setter, SetExecutor, had zero callers in the binary.
//
// Two halves were missing, not one:
//
//   - Nobody supplied a runner. The server has built a *tools.Executor since
//     NewServer and hands it to the agentic loop; Code Mode simply never asked
//     for it. toolCallRunner below is the adapter, and getCodeModeController is
//     the caller.
//   - The planning prompt advertised tool names that do not exist. It listed
//     read_file / write_file / edit_file / execute_command / search_files /
//     search_content; the registry holds Read, Write, Edit, Glob, Grep, Bash,
//     WebFetch, WebSearch, CodeInterpreter. Wiring the runner alone would have
//     turned silent no-ops into "unknown tool" on every single step. The
//     vocabulary is now read off the same registry the runner dispatches
//     against, so the two cannot drift.

// newCodeModeToolExecutor builds the executor Code Mode dispatches through.
//
// It is a sibling of s.toolExecutor over the SAME registry rather than that
// executor itself. When this was written the difference was one line —
// SetAutoApproveLevel — because tools.NewExecutor defaulted autoApprove to
// PermissionAsk and Executor.checkPermission short-circuited on
// `toolPermission <= autoApprove`, so every PermissionAsk tool (Write, Edit,
// and Bash, the last of them RiskCritical) was approved before the callback was
// consulted. Code Mode could not inherit that: it executes model-authored plans
// with no human in the loop, so "Ask" has nobody to ask and must not mean
// "yes". Lowering the bar to PermissionAuto was how it routed around the hole.
//
// P0-34 has since closed the hole at the source. PermissionAuto is the
// executor's default and SetAutoApproveLevel is capped there, so the call below
// no longer changes anything — Code Mode gets the posture it always wanted
// (Read, Glob and Grep run; Write, Edit and Bash are refused, loudly, as a
// failed step) with or without it.
//
// The two lines are kept anyway, and this is a judgement call worth stating:
// they are now an assertion rather than a workaround. Code Mode's requirement
// is not "whatever the default happens to be", it is "nothing that would need
// asking", and a sibling executor that states its own posture cannot be
// silently loosened by a change to NewExecutor. That is exactly the failure
// this comment previously documented.
//
// What is NOT kept is a separate executor for the sake of it: the callback and
// the level are identical to s.toolExecutor's now, and if a future change gives
// Code Mode nothing of its own to say, this function should be deleted rather
// than left as a copy that drifts.
func newCodeModeToolExecutor(reg *tools.Registry) *tools.Executor {
	if reg == nil {
		return nil
	}
	exec := tools.NewExecutor(reg)
	exec.SetAutoApproveLevel(tools.PermissionAuto)
	exec.SetPermissionCallback(tools.DenyHighRiskCallback())
	return exec
}

// toolCallRunner adapts *tools.Executor to plan.ToolRunner.
//
// P0-364: it now ASKS. Permission policy is still not re-implemented here —
// the registry says what a tool needs and the executor enforces it — but the
// step between those two, raising the question to a human, is this type's job
// because it is the only place in Code Mode that sits between a plan step and
// a tool call. See codemode_approval.go for the whole mechanism and for why it
// reuses the agentic loop's channel rather than inventing a second one.
type toolCallRunner struct {
	exec *tools.Executor

	// registry is what decides whether a call needs asking, and what the
	// question says about the tool. It is the same registry exec dispatches
	// against; a second one would let the prompt describe a different tool from
	// the one that runs.
	registry *tools.Registry

	// approvals is the blocking registry POST /v1/tools/approve delivers into.
	// Nil means this build has no way to ask, which is refused loudly rather
	// than degraded into a silent deny.
	approvals *ToolApprovalRegistry

	// board publishes the live question on GET /v1/code/mode, which is the only
	// channel Code Mode has to the user.
	board *codeModeAskBoard

	// runID names the plan run an ask belongs to, so an "always allow" grant is
	// scoped to it and expires with it. It returns "" when there is no current
	// plan, and that empty string is what makes the client hide a button that
	// could not have worked.
	runID func() string
}

// Run executes one tool call. A refusal, an unknown tool, or a failed tool all
// return an error — the step must not be able to look successful.
func (r *toolCallRunner) Run(ctx context.Context, call plan.ToolCall) (string, error) {
	if r == nil || r.exec == nil {
		return "", fmt.Errorf("code mode: no tool executor")
	}

	sessionID := ""
	if r.runID != nil {
		sessionID = r.runID()
	}
	tc := tools.ToolCall{Name: call.Name, Params: call.Arguments, SessionID: sessionID}

	// preApproved stays false unless a human said yes to THIS call. It is the
	// only thing that reaches Executor.ExecuteApproved, and it is not a flag the
	// runner can set on any other ground.
	preApproved := false

	// The decision to ask is the registry's, evaluated with the real arguments
	// and the real run scope, so a path-based PermissionFunc and a live
	// always-allow grant both count. A nil registry is not a reason to skip the
	// question — it is a reason to refuse, because nothing can be known about
	// the tool.
	if r.registry == nil {
		return "", fmt.Errorf(
			"code mode: no tool registry, so nothing is known about %q and it was not run", call.Name)
	}

	// An unknown tool falls through to the executor, whose "unknown tool: X" is
	// already the right sentence and is what TestCodeModeUnknownToolFailsThePlan
	// pins.
	if r.registry.Get(call.Name) != nil {
		switch perm := r.registry.GetPermissionInSession(sessionID, call.Name, call.Arguments); {
		case perm >= tools.PermissionNever:
			// PermissionNever is not an Ask. Asking a question whose only
			// possible answer is refused anyway wastes a human decision and
			// teaches people that the dialog is noise.
			return "", fmt.Errorf(
				"code mode: %s is never permitted with these arguments, so there was nothing to approve "+
					"and this step did not run", call.Name)
		case perm >= tools.PermissionAsk:
			if err := r.askForCodeModeTool(ctx, call.Name, call.Description, call.Arguments, sessionID); err != nil {
				return "", fmt.Errorf("code mode: %w", err)
			}
			preApproved = true
		}
	}

	// DenyHighRiskCallback is still installed on this executor and that is
	// deliberate. On the approved branch it is never consulted (preApproved
	// short-circuits ahead of it), and on every other branch it is the backstop
	// that refuses a RiskHigh tool reaching the executor without having been
	// asked about — which is what would happen if a future caller bypassed this
	// runner. Defence in depth, not a duplicate of the check above.
	var res tools.Result
	if preApproved {
		res = r.exec.ExecuteApproved(ctx, tc)
	} else {
		res = r.exec.Execute(ctx, tc)
	}
	if !res.Success {
		if res.Error == "" {
			return "", fmt.Errorf("tool %q failed without reporting a reason", call.Name)
		}
		return "", fmt.Errorf("%s", res.Error)
	}
	return res.Output, nil
}

// planToolSpecs renders a tool registry as the planner's vocabulary, sorted so
// the prompt is stable across runs (Registry.All ranges over a map).
func planToolSpecs(reg *tools.Registry) []plan.ToolSpec {
	if reg == nil {
		return nil
	}
	all := reg.All()
	specs := make([]plan.ToolSpec, 0, len(all))
	for _, t := range all {
		if t == nil {
			continue
		}
		specs = append(specs, plan.ToolSpec{Name: t.Name, Description: t.Description})
	}
	sort.Slice(specs, func(i, j int) bool { return specs[i].Name < specs[j].Name })
	return specs
}

// newCodeModeControllerFor builds a Code Mode controller backed by the given
// backend and model, or nil when there is nothing to back it with.
//
// Returning nil rather than a controller wired to a nil backend is deliberate:
// getCodeModeController reports 503 for nil, which is the honest answer when
// no backend exists. A controller that accepted plans and then failed on every
// step would be worse.
//
// reg may be nil. That is not a degraded mode that still reports success: with
// no registry there is no runner, and the controller refuses to execute a step
// without one, so approving a plan fails loudly with "no tool runner
// configured" instead of reporting steps it never ran.
// approvals is the channel a PermissionAsk tool is raised on. Passing nil is
// legal and means this build cannot ask — every Ask-level tool then fails with
// a step error saying the permission cannot be granted here, which is the
// P0-364 state made audible instead of silent.
//
// The returned board is where the live question is published for
// GET /v1/code/mode to serve. It is returned rather than reached for later
// because the runner and the status handler have to be looking at the same one,
// and a second board is a question nobody can see.
func newCodeModeControllerFor(b planChatBackend, model string, reg *tools.Registry,
	approvals *ToolApprovalRegistry) (*plan.CodeModeController, *codeModeAskBoard) {

	if b == nil || model == "" {
		return nil, nil
	}
	gen := plan.NewGenerator(
		&backendPlanClient{b: b, model: model},
		plan.WithAvailableTools(planToolSpecs(reg)),
	)
	opts := []plan.CodeModeOption{plan.WithEventHandler(logCodeModeEvent)}

	board := newCodeModeAskBoard()
	var runner *toolCallRunner
	if exec := newCodeModeToolExecutor(reg); exec != nil {
		runner = &toolCallRunner{
			exec:      exec,
			registry:  reg,
			approvals: approvals,
			board:     board,
		}
		opts = append(opts, plan.WithToolRunner(runner))
	}

	ctrl := plan.NewCodeModeController(gen, opts...)

	// The run scope is the plan's own ID, read live rather than captured, so an
	// always-allow grant belongs to the plan that was executing when it was made
	// and to no later one. Closing over ctrl after construction is what makes
	// that possible; there is no earlier moment at which the plan ID exists.
	//
	// CurrentPlan takes the controller's read lock. It is safe to call from
	// here: runStepToolCalls holds no lock while a tool call is in flight.
	if runner != nil {
		runner.runID = func() string {
			if p := ctrl.CurrentPlan(); p != nil {
				return p.ID
			}
			return ""
		}
	}
	return ctrl, board
}

// logCodeModeEvent is the controller's event sink.
//
// P0-240: `plan.WithEventHandler` had ZERO callers in the binary, so
// CodeModeController.eventHandler was nil and `emit` dropped every event on the
// floor -- including EventStepFailed and EventPlanFailed, which carry the only
// copy of WHY an approved plan died. That is the literal mechanism behind
// "`type=Approve new_state=Executing` -> 2 s later `state=Idle`, zero steps, no
// error logged and none shown".
//
// This is the third instance of this codebase's dominant defect (see P0-146,
// P1-7): a fully-built subsystem whose halves were never joined. The option
// existed, was tested, and nothing production ever passed it.
//
// It logs at the same AUDIT prefix the Code Mode handlers already use, so a run
// reads as one sequence in the server log. The user-visible half is separate
// and does not depend on this: see CodeModeStatusResponse.LastError.
func logCodeModeEvent(ev plan.CodeModeEvent) {
	if ev.Error != nil {
		log.Printf("AUDIT | action=code_mode_event type=%s state=%s step=%d msg=%q error=%v",
			ev.Type, ev.State, ev.StepIndex, ev.Message, ev.Error)
		return
	}
	log.Printf("AUDIT | action=code_mode_event type=%s state=%s step=%d msg=%q",
		ev.Type, ev.State, ev.StepIndex, ev.Message)
}
