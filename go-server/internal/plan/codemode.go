// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package plan provides plan creation and execution for multi-step tasks.
package plan

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"
)

// CODE MODE STATES

// CodeModeState represents the current state of code mode.
type CodeModeState int

const (
	// ModeOff - Code mode is disabled (normal chat)
	ModeOff CodeModeState = iota

	// ModeIdle - Code mode enabled, waiting for a task
	ModeIdle

	// ModePlanning - AI is generating a plan for the task
	ModePlanning

	// ModeReview - Plan generated, waiting for user approval
	ModeReview

	// ModeExecuting - Plan approved, executing steps autonomously
	ModeExecuting

	// ModePaused - Execution paused by user
	ModePaused
)

// String returns the string representation of a code mode state.
func (s CodeModeState) String() string {
	switch s {
	case ModeOff:
		return "Off"
	case ModeIdle:
		return "Idle"
	case ModePlanning:
		return "Planning"
	case ModeReview:
		return "Review"
	case ModeExecuting:
		return "Executing"
	case ModePaused:
		return "Paused"
	default:
		return "Unknown"
	}
}

// USER ACTION

// UserAction represents a user's response to a plan review.
type UserAction int

const (
	// ActionApprove - User approves the plan as-is
	ActionApprove UserAction = iota

	// ActionReject - User rejects the plan entirely
	ActionReject

	// ActionEdit - User wants to modify the plan
	ActionEdit

	// ActionPause - User wants to pause execution
	ActionPause

	// ActionResume - User wants to resume execution
	ActionResume

	// ActionCancel - User wants to cancel the current operation
	ActionCancel
)

// String returns the string representation of a user action.
func (a UserAction) String() string {
	switch a {
	case ActionApprove:
		return "Approve"
	case ActionReject:
		return "Reject"
	case ActionEdit:
		return "Edit"
	case ActionPause:
		return "Pause"
	case ActionResume:
		return "Resume"
	case ActionCancel:
		return "Cancel"
	default:
		return "Unknown"
	}
}

// CODE MODE EVENT

// CodeModeEvent represents a state change or notification from code mode.
type CodeModeEvent struct {
	// Type identifies the kind of event
	Type CodeModeEventType

	// State is the current code mode state after this event
	State CodeModeState

	// Plan is the current plan (nil if no plan active)
	Plan *Plan

	// StepIndex is the index of the step this event relates to (-1 if N/A)
	StepIndex int

	// Message is a human-readable description of the event
	Message string

	// Error is set if the event represents an error
	Error error

	// Timestamp is when this event occurred
	Timestamp time.Time
}

// CodeModeEventType identifies the kind of code mode event.
type CodeModeEventType int

const (
	// EventToggled - Code mode was toggled on or off
	EventToggled CodeModeEventType = iota

	// EventPlanStarted - Plan generation has started
	EventPlanStarted

	// EventPlanReady - Plan is ready for review
	EventPlanReady

	// EventPlanApproved - Plan was approved by user
	EventPlanApproved

	// EventPlanRejected - Plan was rejected by user
	EventPlanRejected

	// EventStepStarted - A step started executing
	EventStepStarted

	// EventStepCompleted - A step completed successfully
	EventStepCompleted

	// EventStepFailed - A step failed
	EventStepFailed

	// EventPlanCompleted - Entire plan completed
	EventPlanCompleted

	// EventPlanFailed - Plan execution failed
	EventPlanFailed

	// EventPaused - Execution was paused
	EventPaused

	// EventResumed - Execution was resumed
	EventResumed

	// EventCancelled - Operation was cancelled
	EventCancelled

	// EventError - An error occurred
	EventError
)

// String returns the string representation of a code mode event type.
func (t CodeModeEventType) String() string {
	switch t {
	case EventToggled:
		return "Toggled"
	case EventPlanStarted:
		return "PlanStarted"
	case EventPlanReady:
		return "PlanReady"
	case EventPlanApproved:
		return "PlanApproved"
	case EventPlanRejected:
		return "PlanRejected"
	case EventStepStarted:
		return "StepStarted"
	case EventStepCompleted:
		return "StepCompleted"
	case EventStepFailed:
		return "StepFailed"
	case EventPlanCompleted:
		return "PlanCompleted"
	case EventPlanFailed:
		return "PlanFailed"
	case EventPaused:
		return "Paused"
	case EventResumed:
		return "Resumed"
	case EventCancelled:
		return "Cancelled"
	case EventError:
		return "Error"
	default:
		return "Unknown"
	}
}

// EVENT HANDLER

// EventHandler is called when a code mode event occurs.
type EventHandler func(event CodeModeEvent)

// CODE MODE CONTROLLER

// CodeModeController manages the code mode lifecycle: toggling, planning,
// review, and autonomous execution of multi-step plans.
type CodeModeController struct {
	mu sync.RWMutex

	// state is the current code mode state
	state CodeModeState

	// generator creates plans from task descriptions
	generator *Generator

	// currentPlan is the active plan (nil when no plan)
	currentPlan *Plan

	// runner executes the tool calls of each step. Nil means Code Mode cannot
	// execute anything, and approving a plan fails rather than reporting that
	// its steps completed — see executeStepInContext.
	runner ToolRunner

	// eventHandler receives state change notifications
	eventHandler EventHandler

	// history stores completed plans for the session
	history []*Plan

	// maxHistory limits how many plans to keep in history
	maxHistory int

	// stepTimeout is the maximum duration for a single step
	stepTimeout time.Duration

	// cancel cancels the current planning or execution context
	cancel context.CancelFunc

	// lastOutcome is how the previous run ENDED, kept after the plan itself has
	// been archived.
	//
	// P0-240. Approving a plan produced `new_state=Executing` and then, two
	// seconds later, `state=Idle` with zero steps run, no error logged and none
	// shown. Both halves of that silence live here:
	//
	//   - executePlan calls archivePlan() on failure, which sets currentPlan to
	//     nil, so the very next status poll answers "Idle" with no plan and
	//     StatusSummary falls through to "Code mode active. Describe a task to
	//     get started." -- the exact string the user saw, under a panel still
	//     showing the plan at 0/4.
	//   - the failure was emitted as EventStepFailed/EventPlanFailed, and
	//     WithEventHandler had ZERO production callers, so eventHandler was nil
	//     and emit() discarded every one of them.
	//
	// The desktop panel polls status-only (state/active/summary) and does not
	// read history -- that is deliberate, see FINISH.md P3-66 -- so the status
	// response is the ONLY channel a failure can reach the user through. This
	// field is what puts it there.
	lastOutcome *RunOutcome
}

// RunOutcome records how the last approved run finished, so a status poll can
// still report it after the plan has been archived. See lastOutcome.
type RunOutcome struct {
	PlanID string
	// Failed is false for a run that completed every step.
	Failed bool
	// StepIndex is the zero-based step the run failed on; -1 when it completed.
	StepIndex int
	// StepDescription is the failing step, so the message names the work rather
	// than only a number.
	StepDescription string
	// Err is the failure, verbatim. Never wrapped into something friendlier:
	// "Docker is not installed" is the answer the user needs, and a generic
	// "execution failed" is how this defect stayed invisible.
	Err error
	// At is when the run finished.
	At time.Time
}

// Summary renders an outcome as the one line a status poll shows.
func (o *RunOutcome) Summary() string {
	if o == nil {
		return ""
	}
	if !o.Failed {
		return "Last plan completed."
	}
	if o.StepDescription != "" {
		return fmt.Sprintf("Last plan FAILED at step %d (%s): %v", o.StepIndex+1, o.StepDescription, o.Err)
	}
	return fmt.Sprintf("Last plan FAILED at step %d: %v", o.StepIndex+1, o.Err)
}

// TOOL RUNNER

// ToolRunner executes one tool call and returns its output.
//
// Code Mode used to depend on *PlanExecutor here, reached through a SetExecutor
// method with no caller anywhere in the binary. That was not only dead, it was
// the wrong shape: a *PlanExecutor is built around one specific *Plan, while
// the controller mints a new plan per task and only ever needed "run this one
// call" — it reached into the unexported executeToolCall to get it, and that
// path ignored the caller's context entirely. Narrowing the dependency to this
// interface is what lets the production path supply the tool executor the
// server already builds, and what makes step execution testable.
type ToolRunner interface {
	// Run executes call and returns its output. It must honour ctx, and it
	// must return a non-nil error whenever the tool did not run or failed —
	// never empty output with a nil error.
	Run(ctx context.Context, call ToolCall) (string, error)
}

// CodeModeOption is a functional option for configuring CodeModeController.
type CodeModeOption func(*CodeModeController)

// WithToolRunner sets the runner that executes each step's tool calls.
// Without one, approving a plan fails: see executeStepInContext.
func WithToolRunner(r ToolRunner) CodeModeOption {
	return func(c *CodeModeController) {
		c.runner = r
	}
}

// WithEventHandler sets the event handler for code mode events.
func WithEventHandler(handler EventHandler) CodeModeOption {
	return func(c *CodeModeController) {
		c.eventHandler = handler
	}
}

// WithMaxHistory sets the maximum number of plans to keep in history.
func WithMaxHistory(max int) CodeModeOption {
	return func(c *CodeModeController) {
		if max > 0 {
			c.maxHistory = max
		}
	}
}

// WithStepTimeout sets the maximum duration for executing a single step.
func WithStepTimeout(d time.Duration) CodeModeOption {
	return func(c *CodeModeController) {
		if d > 0 {
			c.stepTimeout = d
		}
	}
}

// NewCodeModeController creates a new code mode controller.
func NewCodeModeController(generator *Generator, opts ...CodeModeOption) *CodeModeController {
	c := &CodeModeController{
		state:       ModeOff,
		generator:   generator,
		maxHistory:  20,
		stepTimeout: 5 * time.Minute,
	}
	for _, opt := range opts {
		opt(c)
	}
	return c
}

// STATE QUERIES

// State returns the current code mode state.
func (c *CodeModeController) State() CodeModeState {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.state
}

// IsActive returns true if code mode is enabled (any state except Off).
func (c *CodeModeController) IsActive() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.state != ModeOff
}

// CurrentPlan returns the active plan, or nil.
func (c *CodeModeController) CurrentPlan() *Plan {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.currentPlan
}

// History returns completed plans from this session.
func (c *CodeModeController) History() []*Plan {
	c.mu.RLock()
	defer c.mu.RUnlock()
	result := make([]*Plan, len(c.history))
	copy(result, c.history)
	return result
}

// TOGGLE

// Toggle switches code mode on or off. Returns the new state.
func (c *CodeModeController) Toggle() CodeModeState {
	c.mu.Lock()

	if c.state == ModeOff {
		c.state = ModeIdle
		c.mu.Unlock()
		c.emit(CodeModeEvent{
			Type:    EventToggled,
			State:   ModeIdle,
			Message: "Code mode enabled",
		})
		return ModeIdle
	}

	// Cancel any in-progress work
	if c.cancel != nil {
		c.cancel()
		c.cancel = nil
	}

	// Archive current plan if present
	c.archivePlan()

	c.state = ModeOff
	c.mu.Unlock()
	c.emit(CodeModeEvent{
		Type:    EventToggled,
		State:   ModeOff,
		Message: "Code mode disabled",
	})
	return ModeOff
}

// PLANNING

// SubmitTask submits a task for plan generation. Code mode must be active.
func (c *CodeModeController) SubmitTask(ctx context.Context, task string) error {
	c.mu.Lock()

	if c.state != ModeIdle {
		c.mu.Unlock()
		return fmt.Errorf("cannot submit task in state %s (expected Idle)", c.state)
	}

	if strings.TrimSpace(task) == "" {
		c.mu.Unlock()
		return fmt.Errorf("task description cannot be empty")
	}

	if c.generator == nil {
		c.mu.Unlock()
		return fmt.Errorf("plan generator not configured")
	}

	// Transition to planning state
	c.state = ModePlanning
	// P0-240: a new task supersedes the previous run's outcome; a stale failure
	// must not sit on top of a plan the user is about to review.
	c.lastOutcome = nil
	planCtx, cancel := context.WithCancel(ctx)
	c.cancel = cancel
	generator := c.generator
	c.mu.Unlock()

	c.emit(CodeModeEvent{
		Type:    EventPlanStarted,
		State:   ModePlanning,
		Message: fmt.Sprintf("Generating plan for: %s", task),
	})

	// Generate plan (may take time for LLM call)
	plan, err := generator.Generate(planCtx, task)
	if err != nil {
		c.mu.Lock()
		// Only transition back if we're still in planning state
		// (user may have toggled off while we were generating)
		if c.state == ModePlanning {
			c.state = ModeIdle
		}
		c.mu.Unlock()

		c.emit(CodeModeEvent{
			Type:    EventError,
			State:   c.State(),
			Message: fmt.Sprintf("Plan generation failed: %s", err),
			Error:   err,
		})
		return fmt.Errorf("plan generation failed: %w", err)
	}

	c.mu.Lock()
	// Verify we're still in planning state
	if c.state != ModePlanning {
		c.mu.Unlock()
		return fmt.Errorf("code mode state changed during planning (now %s)", c.state)
	}
	c.currentPlan = plan
	c.state = ModeReview
	c.mu.Unlock()

	c.emit(CodeModeEvent{
		Type:    EventPlanReady,
		State:   ModeReview,
		Plan:    plan,
		Message: fmt.Sprintf("Plan ready with %d steps", len(plan.Steps)),
	})

	return nil
}

// USER ACTIONS

// HandleAction processes a user action on the current plan.
func (c *CodeModeController) HandleAction(ctx context.Context, action UserAction) error {
	switch action {
	case ActionApprove:
		return c.approvePlan(ctx)
	case ActionReject:
		return c.rejectPlan()
	case ActionPause:
		return c.pauseExecution()
	case ActionResume:
		return c.resumeExecution(ctx)
	case ActionCancel:
		return c.cancelOperation()
	default:
		return fmt.Errorf("unknown action: %d", action)
	}
}

// approvePlan approves the current plan and starts execution.
func (c *CodeModeController) approvePlan(ctx context.Context) error {
	c.mu.Lock()

	if c.state != ModeReview {
		c.mu.Unlock()
		return fmt.Errorf("cannot approve in state %s (expected Review)", c.state)
	}

	if c.currentPlan == nil {
		c.mu.Unlock()
		return fmt.Errorf("no plan to approve")
	}

	if err := c.currentPlan.Approve(); err != nil {
		c.mu.Unlock()
		return fmt.Errorf("approval failed: %w", err)
	}

	c.state = ModeExecuting
	plan := c.currentPlan
	stepTimeout := c.stepTimeout
	c.mu.Unlock()

	c.emit(CodeModeEvent{
		Type:    EventPlanApproved,
		State:   ModeExecuting,
		Plan:    plan,
		Message: "Plan approved, starting execution",
	})

	// Execute asynchronously
	go c.executePlan(ctx, plan, stepTimeout)

	return nil
}

// rejectPlan rejects the current plan and returns to idle.
func (c *CodeModeController) rejectPlan() error {
	c.mu.Lock()

	if c.state != ModeReview {
		c.mu.Unlock()
		return fmt.Errorf("cannot reject in state %s (expected Review)", c.state)
	}

	plan := c.currentPlan
	c.currentPlan = nil
	c.state = ModeIdle
	c.mu.Unlock()

	c.emit(CodeModeEvent{
		Type:    EventPlanRejected,
		State:   ModeIdle,
		Plan:    plan,
		Message: "Plan rejected",
	})

	return nil
}

// pauseExecution pauses the currently executing plan.
func (c *CodeModeController) pauseExecution() error {
	c.mu.Lock()

	if c.state != ModeExecuting {
		c.mu.Unlock()
		return fmt.Errorf("cannot pause in state %s (expected Executing)", c.state)
	}

	if c.cancel != nil {
		c.cancel()
		c.cancel = nil
	}

	c.state = ModePaused
	if c.currentPlan != nil {
		c.currentPlan.Pause()
	}
	plan := c.currentPlan
	c.mu.Unlock()

	c.emit(CodeModeEvent{
		Type:    EventPaused,
		State:   ModePaused,
		Plan:    plan,
		Message: "Execution paused",
	})

	return nil
}

// resumeExecution resumes a paused plan.
func (c *CodeModeController) resumeExecution(ctx context.Context) error {
	c.mu.Lock()

	if c.state != ModePaused {
		c.mu.Unlock()
		return fmt.Errorf("cannot resume in state %s (expected Paused)", c.state)
	}

	if c.currentPlan == nil {
		c.mu.Unlock()
		return fmt.Errorf("no plan to resume")
	}

	c.state = ModeExecuting
	plan := c.currentPlan
	stepTimeout := c.stepTimeout
	c.mu.Unlock()

	c.emit(CodeModeEvent{
		Type:    EventResumed,
		State:   ModeExecuting,
		Plan:    plan,
		Message: "Execution resumed",
	})

	go c.executePlan(ctx, plan, stepTimeout)

	return nil
}

// cancelOperation cancels any in-progress operation.
func (c *CodeModeController) cancelOperation() error {
	c.mu.Lock()

	if c.state == ModeOff || c.state == ModeIdle {
		c.mu.Unlock()
		return fmt.Errorf("nothing to cancel in state %s", c.state)
	}

	if c.cancel != nil {
		c.cancel()
		c.cancel = nil
	}

	if c.currentPlan != nil {
		c.currentPlan.Cancel()
	}

	c.archivePlan()
	c.state = ModeIdle
	c.mu.Unlock()

	c.emit(CodeModeEvent{
		Type:    EventCancelled,
		State:   ModeIdle,
		Message: "Operation cancelled",
	})

	return nil
}

// PLAN MODIFICATION

// EditStep modifies a step in the current plan. Only allowed during review.
func (c *CodeModeController) EditStep(stepID string, description string) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.state != ModeReview {
		return fmt.Errorf("can only edit steps in Review state (current: %s)", c.state)
	}

	if c.currentPlan == nil {
		return fmt.Errorf("no plan to edit")
	}

	step := c.currentPlan.GetStep(stepID)
	if step == nil {
		return fmt.Errorf("step not found: %s", stepID)
	}

	if !step.Editable {
		return fmt.Errorf("step %s is not editable", stepID)
	}

	step.Description = description
	return nil
}

// InsertStepAt adds a new step to the plan at the given index. Review state only.
func (c *CodeModeController) InsertStepAt(index int, step PlanStep) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.state != ModeReview {
		return fmt.Errorf("can only insert steps in Review state (current: %s)", c.state)
	}

	if c.currentPlan == nil {
		return fmt.Errorf("no plan to modify")
	}

	return c.currentPlan.InsertStep(index, step)
}

// RemoveStep removes a step from the plan by ID. Review state only.
func (c *CodeModeController) RemoveStep(stepID string) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.state != ModeReview {
		return fmt.Errorf("can only remove steps in Review state (current: %s)", c.state)
	}

	if c.currentPlan == nil {
		return fmt.Errorf("no plan to modify")
	}

	if c.currentPlan.GetStep(stepID) == nil {
		return fmt.Errorf("step not found: %s", stepID)
	}

	c.currentPlan.DeleteStep(stepID)
	return nil
}

// STATUS

// StatusSummary returns a human-readable summary of the current code mode state.
func (c *CodeModeController) StatusSummary() string {
	c.mu.RLock()
	defer c.mu.RUnlock()

	switch c.state {
	case ModeOff:
		return "Code mode is off."
	case ModeIdle:
		// P0-240: a run that just failed does not get to look like a fresh
		// start. This is the ONLY channel the panel reads (status-only:
		// state/active/summary), so if the reason is not in this string the
		// user never sees it.
		if c.lastOutcome != nil && c.lastOutcome.Failed {
			return c.lastOutcome.Summary() + " Describe a task to try again."
		}
		return "Code mode active. Describe a task to get started."
	case ModePlanning:
		return "Generating plan..."
	case ModeReview:
		if c.currentPlan == nil {
			return "Review mode (no plan)"
		}
		// P3-1834: this line is the ONLY channel the desktop panel reads, so
		// every verb it names is a promise about the panel's buttons. The
		// panel holds exactly two. EditStep/InsertStepAt/RemoveStep exist on
		// this controller and have zero non-test callers and no HTTP route --
		// so "edit" told the user to do a third thing the product cannot do.
		// Pinned by TestReviewStatusLineOffersOnlyReachableVerbs, which reads
		// the tree rather than this literal and will demand the word back the
		// day a route is wired.
		n := len(c.currentPlan.Steps)
		plural := "s"
		if n == 1 {
			plural = ""
		}
		return fmt.Sprintf("Plan ready: %d step%s. Approve or reject.", n, plural)
	case ModeExecuting:
		if c.currentPlan == nil {
			return "Executing (no plan)"
		}
		return fmt.Sprintf("Executing step %s: %s",
			c.currentPlan.Progress(),
			c.currentPlan.CurrentStepDescription())
	case ModePaused:
		if c.currentPlan == nil {
			return "Paused (no plan)"
		}
		return fmt.Sprintf("Paused at step %s. Resume or cancel.",
			c.currentPlan.Progress())
	default:
		return "Unknown state"
	}
}

// LastOutcome returns how the previous approved run ended, or nil if none has
// run in this session. See the lastOutcome field (P0-240).
func (c *CodeModeController) LastOutcome() *RunOutcome {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.lastOutcome
}

// FormatPlan returns a formatted string representation of the current plan.
func (c *CodeModeController) FormatPlan() string {
	c.mu.RLock()
	defer c.mu.RUnlock()

	if c.currentPlan == nil {
		return "No active plan."
	}

	return FormatPlanDisplay(c.currentPlan)
}

// FormatPlanDisplay formats a plan for display to the user.
func FormatPlanDisplay(p *Plan) string {
	var b strings.Builder

	b.WriteString(fmt.Sprintf("Plan: %s\n", p.Description))
	b.WriteString(fmt.Sprintf("Status: %s | Progress: %s\n", p.Status, p.Progress()))
	b.WriteString(strings.Repeat("-", 50))
	b.WriteString("\n")

	for i, step := range p.Steps {
		var marker string
		switch step.Status {
		case StepPending:
			marker = "[ ]"
		case StepRunning:
			marker = "[>]"
		case StepComplete:
			marker = "[x]"
		case StepFailed:
			marker = "[!]"
		case StepSkipped:
			marker = "[-]"
		default:
			marker = "[?]"
		}

		b.WriteString(fmt.Sprintf("%s %d. %s\n", marker, i+1, step.Description))

		if step.Status == StepFailed && step.Error != nil {
			b.WriteString(fmt.Sprintf("     Error: %s\n", step.Error))
		}

		if step.Status == StepComplete && step.Result != "" {
			// Truncate long results
			result := step.Result
			if len(result) > 200 {
				result = result[:200] + "..."
			}
			b.WriteString(fmt.Sprintf("     Result: %s\n", result))
		}
	}

	if !p.StartedAt.IsZero() {
		b.WriteString(fmt.Sprintf("\nDuration: %s\n", p.Duration().Round(time.Millisecond)))
	}

	return b.String()
}

// COMMAND PARSING

// IsCodeModeCommand returns true if the input is a code mode command.
func IsCodeModeCommand(input string) bool {
	trimmed := strings.TrimSpace(strings.ToLower(input))
	return trimmed == "/code" || strings.HasPrefix(trimmed, "/code ")
}

// ParseCodeModeInput parses a code mode input and returns the action.
// Returns the subcommand and any arguments.
func ParseCodeModeInput(input string) (subcommand string, args string) {
	trimmed := strings.TrimSpace(input)

	// Handle plain /code toggle
	if strings.EqualFold(trimmed, "/code") {
		return "toggle", ""
	}

	// Strip /code prefix
	rest := strings.TrimSpace(trimmed[len("/code"):])
	if rest == "" {
		return "toggle", ""
	}

	// Parse subcommands
	lower := strings.ToLower(rest)

	switch {
	case lower == "on":
		return "on", ""
	case lower == "off":
		return "off", ""
	case lower == "status":
		return "status", ""
	case lower == "approve" || lower == "yes" || lower == "y":
		return "approve", ""
	case lower == "reject" || lower == "no" || lower == "n":
		return "reject", ""
	case lower == "pause":
		return "pause", ""
	case lower == "resume":
		return "resume", ""
	case lower == "cancel":
		return "cancel", ""
	case lower == "plan":
		return "plan", ""
	case lower == "history":
		return "history", ""
	default:
		// Anything else is treated as a task description
		return "task", rest
	}
}

// INTERNAL HELPERS

// executePlan runs the plan steps with per-step event notifications.
func (c *CodeModeController) executePlan(ctx context.Context, plan *Plan, stepTimeout time.Duration) {
	execCtx, cancel := context.WithCancel(ctx)
	c.mu.Lock()
	c.cancel = cancel
	c.mu.Unlock()

	defer cancel()

	// Mark plan as running
	c.mu.Lock()
	plan.Start()
	c.mu.Unlock()

	for {
		c.mu.RLock()
		currentIdx := plan.CurrentStep
		totalSteps := len(plan.Steps)
		state := c.state
		c.mu.RUnlock()

		// Check if we've finished all steps
		if currentIdx >= totalSteps {
			break
		}

		// Check if we're still in executing state
		if state != ModeExecuting {
			return
		}

		// Check context
		select {
		case <-execCtx.Done():
			c.mu.Lock()
			if c.state == ModeExecuting {
				c.state = ModePaused
				plan.Pause()
			}
			c.mu.Unlock()
			return
		default:
		}

		step := &plan.Steps[currentIdx]

		// Emit step started
		c.emit(CodeModeEvent{
			Type:      EventStepStarted,
			State:     ModeExecuting,
			Plan:      plan,
			StepIndex: currentIdx,
			Message:   fmt.Sprintf("Starting step %d: %s", currentIdx+1, step.Description),
		})

		// Execute step with timeout
		stepCtx, stepCancel := context.WithTimeout(execCtx, stepTimeout)
		err := c.executeStepInContext(stepCtx, step)
		stepCancel()

		if err != nil {
			c.emit(CodeModeEvent{
				Type:      EventStepFailed,
				State:     ModeExecuting,
				Plan:      plan,
				StepIndex: currentIdx,
				Message:   fmt.Sprintf("Step %d failed: %s", currentIdx+1, err),
				Error:     err,
			})

			// Fail the plan on step failure
			c.mu.Lock()
			plan.Fail(err)
			// P0-240: record WHY before archivePlan() puts the plan out of the
			// status response's reach. Without this the next poll says Idle and
			// nothing else, which is how an approved plan died in two seconds
			// with no error logged and none shown.
			c.lastOutcome = &RunOutcome{
				PlanID:          plan.ID,
				Failed:          true,
				StepIndex:       currentIdx,
				StepDescription: step.Description,
				Err:             err,
				At:              time.Now(),
			}
			c.archivePlan()
			c.state = ModeIdle
			c.mu.Unlock()

			c.emit(CodeModeEvent{
				Type:    EventPlanFailed,
				State:   ModeIdle,
				Plan:    plan,
				Message: fmt.Sprintf("Plan failed at step %d: %s", currentIdx+1, err),
				Error:   err,
			})
			return
		}

		// Emit step completed
		c.emit(CodeModeEvent{
			Type:      EventStepCompleted,
			State:     ModeExecuting,
			Plan:      plan,
			StepIndex: currentIdx,
			Message:   fmt.Sprintf("Step %d completed", currentIdx+1),
		})

		// Advance to next step
		c.mu.Lock()
		plan.CurrentStep++
		c.mu.Unlock()
	}

	// All steps complete
	c.mu.Lock()
	plan.Complete()
	c.lastOutcome = &RunOutcome{PlanID: plan.ID, StepIndex: -1, At: time.Now()}
	c.archivePlan()
	c.state = ModeIdle
	c.mu.Unlock()

	c.emit(CodeModeEvent{
		Type:    EventPlanCompleted,
		State:   ModeIdle,
		Plan:    plan,
		Message: "Plan completed successfully",
	})
}

// executeStepInContext executes a single step by running each of its tool
// calls through the configured ToolRunner.
//
// Two conditions used to be reported as success and are now failures, because
// in both of them the step did nothing at all:
//
//   - No runner configured. The old code set the step result to
//     "Completed (no tool executor configured)" and marked it StepComplete, so
//     an approved plan walked to EventPlanCompleted having touched nothing.
//     Since SetExecutor had no caller, that was every Code Mode run there was.
//   - A step with no tool calls. Nothing to execute is not the same as
//     executed; a plan of prose steps reporting "completed" is the same lie in
//     a different place.
func (c *CodeModeController) executeStepInContext(ctx context.Context, step *PlanStep) error {
	c.mu.Lock()
	step.Status = StepRunning
	step.StartTime = time.Now()
	runner := c.runner
	c.mu.Unlock()

	// Check context before execution
	select {
	case <-ctx.Done():
		return c.failStep(step, ctx.Err())
	default:
	}

	if runner == nil {
		return c.failStep(step, fmt.Errorf(
			"code mode: no tool runner configured, so %q cannot be executed", step.Description))
	}
	if len(step.ToolCalls) == 0 {
		return c.failStep(step, fmt.Errorf(
			"code mode: step %q has no tool calls, so there is nothing to execute", step.Description))
	}

	if err := c.runStepToolCalls(ctx, runner, step); err != nil {
		return err
	}

	c.mu.Lock()
	step.Status = StepComplete
	step.EndTime = time.Now()
	c.mu.Unlock()

	return nil
}

// failStep records err against the step and returns it.
func (c *CodeModeController) failStep(step *PlanStep, err error) error {
	c.mu.Lock()
	step.Status = StepFailed
	step.Error = err
	step.EndTime = time.Now()
	c.mu.Unlock()
	return err
}

// runStepToolCalls runs every tool call in the step, in order, stopping at the
// first failure. ctx is passed through to each call, so cancelling the plan
// cancels the tool that is currently running.
func (c *CodeModeController) runStepToolCalls(ctx context.Context, runner ToolRunner, step *PlanStep) error {
	for i := range step.ToolCalls {
		select {
		case <-ctx.Done():
			return c.failStep(step, ctx.Err())
		default:
		}

		tc := step.ToolCalls[i]
		result, err := runner.Run(ctx, tc)
		if err != nil {
			return c.failStep(step, fmt.Errorf("tool %s failed: %w", tc.Name, err))
		}

		c.mu.Lock()
		if step.Result != "" {
			step.Result += "\n\n"
		}
		step.Result += fmt.Sprintf("[%s] %s", tc.Name, result)
		c.mu.Unlock()
	}
	return nil
}

// SetToolRunner installs the runner that executes plan steps. It is the
// production seam SetExecutor never had a caller for.
func (c *CodeModeController) SetToolRunner(r ToolRunner) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.runner = r
}

// archivePlan moves the current plan to history. Must be called with lock held.
func (c *CodeModeController) archivePlan() {
	if c.currentPlan != nil {
		c.history = append(c.history, c.currentPlan)
		// Trim history to max
		if len(c.history) > c.maxHistory {
			c.history = c.history[len(c.history)-c.maxHistory:]
		}
		c.currentPlan = nil
	}
}

// emit sends an event to the handler if one is registered.
func (c *CodeModeController) emit(event CodeModeEvent) {
	event.Timestamp = time.Now()

	c.mu.RLock()
	handler := c.eventHandler
	c.mu.RUnlock()

	if handler != nil {
		handler(event)
	}
}
