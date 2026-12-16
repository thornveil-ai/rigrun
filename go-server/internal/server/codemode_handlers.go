// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/thornveil-ai/rigrun/internal/plan"
)

// CODE MODE TYPES

// CodeModeCommandRequest is the request body for POST /v1/code/mode.
type CodeModeCommandRequest struct {
	// Command is the code mode command (e.g., "toggle", "on", "off", "status",
	// "approve", "reject", "pause", "resume", "cancel", "plan", "history").
	// If empty and Task is set, treated as "task".
	Command string `json:"command"`

	// Task is the task description for plan generation (used with "task" command).
	Task string `json:"task,omitempty"`
}

// CodeModePlanningBudget is how long the server will wait for a Code Mode plan.
//
// P0-240. This number is a trade-off, and it was MEASURED rather than guessed.
// Driving the real planner prompt through the real plan.Generator against the
// three chat models installed on the development box (warm, model already
// resident; see internal/plan/plan_latency_measured_test.go, which pins these
// figures and explains how to re-derive them):
//
//	gemma4:e4b     17.1 s   plan produced, 4 steps
//	gemma4:12b     68.8 s   FAILED — truncated JSON, not a timeout
//	gemma4:26b     91.0 s   plan produced, 5 steps
//
// Two things follow, and the second refutes the obvious reading of the field
// report.
//
//  1. The old pair of budgets could not work. The desktop gave up at
//     DEFAULT_TIMEOUT_MS = 30 s and the server at 60 s, so ONE request had two
//     deadlines that disagreed: the user was told "try again" while the plan
//     arrived anyway. Not one model here plans inside 30 s, and the best one
//     does not plan inside 60 s. There is now one budget, and the desktop is
//     pointed at this same number.
//  2. gemma4:12b does not fail because it is SLOW. gemma4:26b is slower and
//     succeeds. The 12B returns truncated JSON — the same reasoning-model
//     failure as P0-238, where the token budget is spent on thinking. A longer
//     timeout will never fix it, and the 60 s cut-off was hiding the real
//     reason behind a deadline.
//
// So the budget covers the slowest model that actually WORKS (91 s) with
// headroom, because refusing work that would have succeeded is not honesty, it
// is a policy dressed as a timeout. What keeps this from hiding the cost is
// separate and deliberate: every plan generation logs its elapsed time
// (code_mode_plan_generated), and exceeding the budget answers 504 naming the
// model — not 400, which blamed the user's task for the model's speed.
const CodeModePlanningBudget = 180 * time.Second

// modelOrUnknown keeps an error message honest when no model is resolvable.
func modelOrUnknown(model string) string {
	if model == "" {
		return "the current model"
	}
	return model
}

// CodeModeStatusResponse is the response for code mode status queries.
type CodeModeStatusResponse struct {
	State   string `json:"state"`
	Active  bool   `json:"active"`
	Summary string `json:"summary"`
	// LastError is why the previous approved run ended, when it failed.
	//
	// P0-240: the desktop panel polls status-only and deliberately does not
	// read history (P3-66), so before this field a failed run was
	// unrepresentable on the only channel the panel reads: the poll answered
	// Idle with "Describe a task to get started" and the user was told nothing.
	LastError string `json:"last_error,omitempty"`

	// PendingApproval is the tool-approval question this run is blocked on.
	//
	// P0-364, and it is P0-240's field one step earlier in the same story: the
	// status poll is the ONLY channel this panel reads, so anything the run
	// needs from the user has to arrive on it. LastError carries why a run
	// died; this carries what it is waiting for while it is still alive.
	//
	// It is computed on every Code Mode response, so its ABSENCE is a positive
	// statement that nothing is pending -- unlike `plan`, whose absence on a
	// status-only response is silence (see P0-146). The client may therefore
	// dismiss a prompt when this field goes away.
	PendingApproval *CodeModePendingApproval `json:"pending_approval,omitempty"`
}

// CodeModePlanResponse is the response when a plan is available.
type CodeModePlanResponse struct {
	State         string              `json:"state"`
	Active        bool                `json:"active"`
	Summary       string              `json:"summary"`
	Plan          *CodeModePlanDetail `json:"plan,omitempty"`
	FormattedPlan string              `json:"formatted_plan,omitempty"`
	// LastError: see CodeModeStatusResponse.LastError (P0-240).
	LastError string `json:"last_error,omitempty"`

	// PendingApproval: see CodeModeStatusResponse.PendingApproval (P0-364).
	// Carried on both response shapes so the client never has to know which
	// shape it is holding to find out whether a question is waiting.
	PendingApproval *CodeModePendingApproval `json:"pending_approval,omitempty"`
}

// CodeModePlanDetail is the JSON-friendly representation of a plan.
type CodeModePlanDetail struct {
	ID          string               `json:"id"`
	Description string               `json:"description"`
	Status      string               `json:"status"`
	Progress    string               `json:"progress"`
	Steps       []CodeModeStepDetail `json:"steps"`
	Duration    string               `json:"duration,omitempty"`
}

// CodeModeStepDetail is the JSON-friendly representation of a plan step.
type CodeModeStepDetail struct {
	ID          string `json:"id"`
	Description string `json:"description"`
	Status      string `json:"status"`
	Result      string `json:"result,omitempty"`
	Error       string `json:"error,omitempty"`
}

// CodeModeHistoryResponse is the response for the history command.
type CodeModeHistoryResponse struct {
	State  string               `json:"state"`
	Active bool                 `json:"active"`
	Plans  []CodeModePlanDetail `json:"plans"`
}

// GET /v1/code/mode — Get code mode status

// handleCodeModeStatus returns the current code mode state and status summary.
func (s *Server) handleCodeModeStatus(w http.ResponseWriter, r *http.Request) {
	ctrl := s.getCodeModeController(w)
	if ctrl == nil {
		return
	}

	log.Printf("AUDIT | action=code_mode_status state=%s", ctrl.State())

	resp := CodeModeStatusResponse{
		State:           ctrl.State().String(),
		Active:          ctrl.IsActive(),
		Summary:         ctrl.StatusSummary(),
		LastError:       codeModeLastError(ctrl),
		PendingApproval: s.codeModePendingApproval(),
	}
	s.writeJSON(w, http.StatusOK, resp)
}

// POST /v1/code/mode — Execute code mode command

// handleCodeModeCommand processes code mode commands: toggle, on, off, status,
// approve, reject, pause, resume, cancel, plan, history, task.
// NIST AU-3: All commands are audit-logged.
func (s *Server) handleCodeModeCommand(w http.ResponseWriter, r *http.Request) {
	ctrl := s.getCodeModeController(w)
	if ctrl == nil {
		return
	}

	var req CodeModeCommandRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, MaxRequestBodySize)).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	// Infer command from task if command is empty
	cmd := req.Command
	if cmd == "" && req.Task != "" {
		cmd = "task"
	}
	if cmd == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("command", "command or task required"))
		return
	}

	log.Printf("AUDIT | action=code_mode_command command=%s state=%s", cmd, ctrl.State())

	switch cmd {
	case "toggle":
		s.handleCodeModeToggle(w, ctrl)
	case "on":
		s.handleCodeModeOn(w, ctrl)
	case "off":
		s.handleCodeModeOff(w, ctrl)
	case "status":
		s.writeCodeModeStatus(w, ctrl)
	case "approve", "yes", "y":
		s.handleCodeModeAction(w, r, ctrl, plan.ActionApprove)
	case "reject", "no", "n":
		s.handleCodeModeAction(w, r, ctrl, plan.ActionReject)
	case "pause":
		s.handleCodeModeAction(w, r, ctrl, plan.ActionPause)
	case "resume":
		s.handleCodeModeAction(w, r, ctrl, plan.ActionResume)
	case "cancel":
		s.handleCodeModeAction(w, r, ctrl, plan.ActionCancel)
	case "plan":
		s.handleCodeModePlan(w, ctrl)
	case "history":
		s.handleCodeModeHistory(w, ctrl)
	case "task":
		s.handleCodeModeTask(w, r, ctrl, req.Task)
	default:
		s.writeProblem(w, ProblemValidationInvalidParameter("command",
			"must be one of: toggle, on, off, status, approve, reject, pause, resume, cancel, plan, history, task"))
	}
}

// COMMAND IMPLEMENTATIONS

// handleCodeModeToggle toggles code mode on/off.
func (s *Server) handleCodeModeToggle(w http.ResponseWriter, ctrl *plan.CodeModeController) {
	newState := ctrl.Toggle()
	log.Printf("AUDIT | action=code_mode_toggle new_state=%s", newState)
	s.writeCodeModeStatus(w, ctrl)
}

// handleCodeModeOn ensures code mode is enabled.
func (s *Server) handleCodeModeOn(w http.ResponseWriter, ctrl *plan.CodeModeController) {
	if !ctrl.IsActive() {
		ctrl.Toggle()
	}
	log.Printf("AUDIT | action=code_mode_on state=%s", ctrl.State())
	s.writeCodeModeStatus(w, ctrl)
}

// handleCodeModeOff ensures code mode is disabled.
func (s *Server) handleCodeModeOff(w http.ResponseWriter, ctrl *plan.CodeModeController) {
	if ctrl.IsActive() {
		ctrl.Toggle()
	}
	log.Printf("AUDIT | action=code_mode_off state=%s", ctrl.State())
	s.writeCodeModeStatus(w, ctrl)
}

// handleCodeModeAction dispatches a user action (approve, reject, pause, resume, cancel).
func (s *Server) handleCodeModeAction(w http.ResponseWriter, r *http.Request, ctrl *plan.CodeModeController, action plan.UserAction) {
	ctx, cancel := codeModeActionContext(r, action)
	defer cancel()

	if err := ctrl.HandleAction(ctx, action); err != nil {
		log.Printf("AUDIT | action=code_mode_action type=%s error=%v", action, err)
		s.writeProblem(w, ProblemValidationInvalidParameter("command",
			err.Error()))
		return
	}

	log.Printf("AUDIT | action=code_mode_action type=%s new_state=%s", action, ctrl.State())

	// For actions that trigger async execution (approve, resume), return
	// status-only to avoid reading plan fields concurrently with the executor.
	if action == plan.ActionApprove || action == plan.ActionResume {
		s.writeCodeModeStatus(w, ctrl)
		return
	}
	s.writeCodeModePlanResponse(w, ctrl)
}

// codeModeActionContext returns the context an action should run under.
//
// Approve and resume start a goroutine that outlives the request: the handler
// answers 202-style with the new state while the plan runs on. Binding that
// goroutine to r.Context() — which is what the code did — cancelled the run
// the instant the response was written. Every step then failed with "context
// canceled", or, before the executor was connected, was never reached at all
// because the step body was a no-op that "completed" first. Connecting the
// executor is what made this visible: the very first real tool call died with
// "tool execution timed out: context canceled".
//
// WithoutCancel keeps the request's values — the audit and identity context
// travel with the run — while detaching its lifetime. The run is still
// bounded: CodeModeController applies its per-step timeout to every step.
//
// Synchronous actions (reject, pause, cancel) complete inside the request and
// keep the request deadline, so a client that hangs up is not waited on.
func codeModeActionContext(r *http.Request, action plan.UserAction) (context.Context, context.CancelFunc) {
	if action == plan.ActionApprove || action == plan.ActionResume {
		// The returned cancel is deliberately a no-op: the caller defers it,
		// and cancelling here is precisely the defect. Stopping a run is the
		// job of the pause and cancel commands, which reach the controller's
		// own cancel func.
		return context.WithoutCancel(r.Context()), func() {}
	}
	return context.WithTimeout(r.Context(), 30*time.Second)
}

// handleCodeModePlan returns the formatted plan.
func (s *Server) handleCodeModePlan(w http.ResponseWriter, ctrl *plan.CodeModeController) {
	s.writeCodeModePlanResponse(w, ctrl)
}

// handleCodeModeHistory returns plan history.
func (s *Server) handleCodeModeHistory(w http.ResponseWriter, ctrl *plan.CodeModeController) {
	history := ctrl.History()
	plans := make([]CodeModePlanDetail, 0, len(history))
	for _, p := range history {
		plans = append(plans, planToDetail(p))
	}

	s.writeJSON(w, http.StatusOK, CodeModeHistoryResponse{
		State:  ctrl.State().String(),
		Active: ctrl.IsActive(),
		Plans:  plans,
	})
}

// handleCodeModeTask submits a task for plan generation.
func (s *Server) handleCodeModeTask(w http.ResponseWriter, r *http.Request, ctrl *plan.CodeModeController, task string) {
	if task == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("task", "task description required"))
		return
	}

	// Auto-enable code mode if off
	if !ctrl.IsActive() {
		ctrl.Toggle()
	}

	// P0-240: ONE clock, and it is named.
	//
	// Measured in the packaged build: planning takes ~26 s on gemma4:e4b and
	// does not finish at all on gemma4:12b, where the server gave up at
	// 60.006 s. The desktop's own fetch gave up first, at
	// DEFAULT_TIMEOUT_MS = 30 s, so a single request had two deadlines that
	// disagreed and the user got two answers to one question -- "try again"
	// from the client while the plan landed anyway.
	//
	// The budget is a named constant so the client can be pointed at the same
	// number instead of guessing a smaller one.
	ctx, cancel := context.WithTimeout(r.Context(), CodeModePlanningBudget)
	defer cancel()

	started := time.Now()
	if err := ctrl.SubmitTask(ctx, task); err != nil {
		elapsed := time.Since(started)
		log.Printf("AUDIT | action=code_mode_task error=%v elapsed=%s", err, elapsed.Round(time.Millisecond))

		// A planning timeout is not an invalid parameter, and answering 400
		// blamed the user's task for the model's speed. 504 is the honest code,
		// and the message names the model and the budget so the next action is
		// obvious -- and it is an in-app action, not homework.
		if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
			var model string
			s.mu.RLock()
			if s.backend != nil {
				model = s.backend.GetDefaultModel()
			}
			s.mu.RUnlock()
			problem := ProblemInferenceTimeout()
			problem.Detail = fmt.Sprintf(
				"Code Mode could not plan this task within %s using %s. Planning is one non-streaming completion, so a slow local model cannot finish it. Choose a faster model for this conversation in the model picker, then describe the task again.",
				CodeModePlanningBudget, modelOrUnknown(model))
			s.writeProblem(w, problem)
			return
		}

		s.writeProblem(w, ProblemValidationInvalidParameter("task", err.Error()))
		return
	}
	log.Printf("AUDIT | action=code_mode_plan_generated elapsed=%s", time.Since(started).Round(time.Millisecond))

	log.Printf("AUDIT | action=code_mode_task state=%s", ctrl.State())
	s.writeCodeModePlanResponse(w, ctrl)
}

// RESPONSE HELPERS

// writeCodeModeStatus writes a status-only response.
func (s *Server) writeCodeModeStatus(w http.ResponseWriter, ctrl *plan.CodeModeController) {
	s.writeJSON(w, http.StatusOK, CodeModeStatusResponse{
		State:           ctrl.State().String(),
		Active:          ctrl.IsActive(),
		Summary:         ctrl.StatusSummary(),
		LastError:       codeModeLastError(ctrl),
		PendingApproval: s.codeModePendingApproval(),
	})
}

// codeModeLastError renders the previous run's failure for the wire, or "" when
// the last run succeeded or none has run. P0-240.
func codeModeLastError(ctrl *plan.CodeModeController) string {
	out := ctrl.LastOutcome()
	if out == nil || !out.Failed {
		return ""
	}
	return out.Summary()
}

// writeCodeModePlanResponse writes a response including plan details if available.
func (s *Server) writeCodeModePlanResponse(w http.ResponseWriter, ctrl *plan.CodeModeController) {
	resp := CodeModePlanResponse{
		State:           ctrl.State().String(),
		Active:          ctrl.IsActive(),
		Summary:         ctrl.StatusSummary(),
		FormattedPlan:   ctrl.FormatPlan(),
		LastError:       codeModeLastError(ctrl),
		PendingApproval: s.codeModePendingApproval(),
	}

	if p := ctrl.CurrentPlan(); p != nil {
		detail := planToDetail(p)
		resp.Plan = &detail
	}

	s.writeJSON(w, http.StatusOK, resp)
}

// planToDetail converts a Plan to a JSON-friendly CodeModePlanDetail.
func planToDetail(p *plan.Plan) CodeModePlanDetail {
	steps := make([]CodeModeStepDetail, 0, len(p.Steps))
	for _, step := range p.Steps {
		sd := CodeModeStepDetail{
			ID:          step.ID,
			Description: step.Description,
			Status:      step.Status.String(),
			Result:      step.Result,
		}
		if step.Error != nil {
			sd.Error = step.Error.Error()
		}
		steps = append(steps, sd)
	}

	d := CodeModePlanDetail{
		ID:          p.ID,
		Description: p.Description,
		Status:      p.Status.String(),
		Progress:    p.Progress(),
		Steps:       steps,
	}

	if !p.StartedAt.IsZero() {
		d.Duration = p.Duration().Round(time.Millisecond).String()
	}

	return d
}

// getCodeModeController returns the code mode controller or writes a 503.
//
// The controller is built on first use rather than at startup. Nothing in the
// production path ever populated Config.CodeModeController, so this returned
// nil every time and every Code Mode endpoint answered 503 — a feature present
// in the UI and dead at runtime. Constructing here rather than in NewServer
// avoids depending on when the backend is configured: whatever backend and
// default model are in place at the first call are the ones it uses.
func (s *Server) getCodeModeController(w http.ResponseWriter) *plan.CodeModeController {
	s.mu.RLock()
	ctrl := s.codeModeController
	s.mu.RUnlock()
	if ctrl != nil {
		return ctrl
	}

	s.mu.Lock()
	// Re-check: another request may have built it between the two locks.
	if s.codeModeController == nil {
		var model string
		if s.backend != nil {
			model = s.backend.GetDefaultModel()
		}
		// P1-7: the tool registry is passed here. It has existed on the
		// Server since NewServer; Code Mode never asked for it, so the
		// controller had no runner and every step reported completion
		// having executed nothing.
		//
		// P0-364: and the approval registry, for the same reason. It has
		// existed on the Server just as long, the agentic chat loop has used it
		// all along, and Code Mode never asked for it — so its Ask-level tools
		// were refused by a callback with nobody to consult. Same defect, same
		// feature, one constructor later.
		s.codeModeController, s.codeModeAsks =
			newCodeModeControllerFor(s.backend, model, s.toolRegistry, s.toolApprovalRegistry)
	}
	ctrl = s.codeModeController
	s.mu.Unlock()

	if ctrl == nil {
		// Still nil means there is genuinely no backend to plan with, which is
		// the one case 503 is the honest answer to.
		s.writeProblem(w, ProblemServerUnavailable("code mode controller not configured: no backend available"))
		return nil
	}
	return ctrl
}
