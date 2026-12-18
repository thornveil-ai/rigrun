// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package tools provides the agentic tool system for rigrun TUI.
package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	tea "github.com/charmbracelet/bubbletea"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// AU-2: AUDIT LOGGING INTERFACE

// AuditLoggerInterface allows the executor to log tool executions to the audit system.
// This interface is defined in the tools package to avoid import cycles.
// The implementation lives in the security package (ToolAuditAdapter).
// IMPORTANT: This interface uses only primitive/stdlib types to prevent import cycles.
type AuditLoggerInterface interface {
	LogToolExecution(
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
	)
}

// ApprovalSourceAuditLogger is an optional extension implemented by
// security.ToolAuditAdapter so policy-approved calls record approved_by=policy
// without breaking existing AuditLoggerInterface test doubles.
type ApprovalSourceAuditLogger interface {
	LogToolExecutionWithSource(
		timestamp time.Time,
		toolName string,
		sessionID string,
		userID string,
		approved bool,
		approvedBy string,
		success bool,
		errMsg string,
		duration time.Duration,
		riskLevel string,
		paramKeys []string,
	)
}

// PERFORMANCE: Pre-compiled regex (compiled once at startup)

var (
	// Tool call parsing patterns
	jsonToolCallRegex  = regexp.MustCompile(`\{[^{}]*"name"\s*:\s*"([^"]+)"[^{}]*(?:"parameters"|"input")\s*:\s*(\{[^{}]*\})[^{}]*\}`)
	functionCallRegex  = regexp.MustCompile(`\b([A-Z][a-zA-Z]*)\s*\(\s*([^)]*)\s*\)`)
	keyValuePairsRegex = regexp.MustCompile(`(\w+)\s*=\s*(?:"([^"]*)"|\x60([^\x60]*)\x60|'([^']*)'|(\S+))`)
)

// PERMISSION CALLBACK

// PermissionCallback is called to check if a tool execution should be allowed.
// Returns true if the tool call is approved.
type PermissionCallback func(tool *Tool, params map[string]interface{}) bool

// AllowAllCallback returns a permission callback that allows all executions.
func AllowAllCallback() PermissionCallback {
	return func(tool *Tool, params map[string]interface{}) bool {
		return true
	}
}

// DenyAllCallback returns a permission callback that denies all executions.
func DenyAllCallback() PermissionCallback {
	return func(tool *Tool, params map[string]interface{}) bool {
		return false
	}
}

// DenyHighRiskCallback returns a callback that denies high/critical risk tools.
//
// P0-81: it was called ConfirmHighRiskCallback and it confirms nothing. It asks
// nobody, waits for nothing, and returns `tool.RiskLevel < RiskHigh` — a risk
// tier comparison. The name mattered because this is THE permission callback
// installed on both executors (server.go and codemode_wiring.go), and a reader
// auditing those lines saw the word "Confirm" and had every reason to believe a
// human was in the loop on a RiskHigh tool. Nobody is. The tool is simply
// refused, which is the correct behaviour on a path with nobody to ask — the
// name was the only thing lying.
//
// Where a human IS asked, it is not here: the agentic loop's
// NeedsPermissionWithParams emits tool_pending_approval and blocks on
// POST /v1/tools/approve. Two different mechanisms, and one of them used to
// borrow the other's vocabulary.
func DenyHighRiskCallback() PermissionCallback {
	return func(tool *Tool, params map[string]interface{}) bool {
		return tool.RiskLevel < RiskHigh
	}
}

// EXECUTION RECORD

// ExecutionRecord tracks the result of a tool execution for audit purposes.
type ExecutionRecord struct {
	// ToolName is the name of the executed tool
	ToolName string

	// Params are the parameters passed to the tool
	Params map[string]interface{}

	// Result is the outcome of the execution
	Result Result

	// Timestamp is when the execution started
	Timestamp time.Time

	// Duration is how long the execution took
	Duration time.Duration

	// Approved indicates whether the execution was approved
	Approved bool

	// ApprovedBy records how an Ask-level call was authorized ("human" or "policy"), if set.
	ApprovedBy string
}

// EXECUTOR

// Executor orchestrates tool execution with permission handling and audit logging.
type Executor struct {
	registry     *Registry
	permissionCb PermissionCallback
	autoApprove  PermissionLevel // Auto-approve up to this level
	history      []ExecutionRecord
	mu           sync.Mutex

	// Configuration
	workDir       string
	maxOutputSize int           // Max output size in bytes (default: 30000)
	maxTimeout    time.Duration // Maximum execution timeout

	// AU-2: Audit logging for tool executions
	auditLogger AuditLoggerInterface
	// auditSessionID names the process-or-connection-scoped session that tool
	// executions are ATTRIBUTED TO in the audit log. It is not, and has never
	// been, the scope an always-allow grant is matched against.
	//
	// P4-26: this field was called sessionID, and 30B then added a per-call
	// SessionID to ToolCall for grant scoping. Two unrelated things named
	// "session" in one type, one of them a security scope -- so the next
	// person reading grant-scoping code would reasonably assume the executor's
	// field WAS the scope, wire an always-allow grant to it, and widen every
	// grant from one agentic run to the whole executor. Nothing was broken;
	// the collision was the defect. The audit one is renamed because it is the
	// one with the qualifier available: ToolCall.SessionID is genuinely the
	// session a call belongs to, and checkPermission takes it as a parameter
	// rather than reading any field.
	auditSessionID string
	userID         string
}

// NewExecutor creates a new tool executor with the given registry.
//
// P0-34: autoApprove starts at PermissionAuto, and the comment it replaces
// ("PermissionAsk // Don't auto-approve anything by default") was the exact
// inverse of what that value did. PermissionAuto is 0 and PermissionAsk is 1,
// so checkPermission's `toolPermission <= e.autoApprove` read 1 <= 1 and
// approved every Ask-level tool — Write, Edit, and Bash, the last of them
// RiskCritical — before permissionCb was ever consulted. The callback below
// was unreachable, and POST /v1/tools/Bash/execute ran arbitrary shell
// commands on the host.
func NewExecutor(registry *Registry) *Executor {
	return &Executor{
		registry:      registry,
		permissionCb:  DenyHighRiskCallback(), // IL5: Deny high/critical risk tools by default
		autoApprove:   PermissionAuto,         // Only "Auto" tools skip the callback; see SetAutoApproveLevel
		history:       make([]ExecutionRecord, 0),
		workDir:       ".",
		maxOutputSize: 30000,
		maxTimeout:    10 * time.Minute,
	}
}

// SetPermissionCallback sets the callback function for permission checks.
func (e *Executor) SetPermissionCallback(cb PermissionCallback) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.permissionCb = cb
}

// SetAutoApproveLevel sets the permission level up to which tools are
// auto-approved. Tools with permission level <= this level skip the callback.
//
// P0-34: the level is CAPPED at PermissionAuto, and a request for more is
// refused loudly rather than honoured. "Ask" names a question, and this type
// has nobody to ask: Execute is called from HTTP handlers, from the agentic
// loop, and from Code Mode, none of which can block on a human from inside
// checkPermission. An executor that treats "ask" as "yes" is not a permission
// system, and that is precisely how a RiskCritical shell tool became reachable
// over HTTP.
//
// A caller that has genuinely obtained a human's answer says so per call, via
// ExecuteApproved, so the approval is tied to the decision that produced it
// rather than becoming a standing property of the executor. A standing
// decision belongs in the registry — GrantAlwaysAllow or SetPermissionOverride —
// where it is recorded against the tool and visible to GetPermissionWithParams.
func (e *Executor) SetAutoApproveLevel(level PermissionLevel) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if level > PermissionAuto {
		fmt.Fprintf(os.Stderr,
			"[P0-34] Executor.SetAutoApproveLevel(%s) refused: auto-approval is capped at %s. "+
				"Per-call approval goes through ExecuteApproved; a standing decision goes through "+
				"Registry.GrantAlwaysAllow or SetPermissionOverride.\n",
			level, PermissionAuto)
		level = PermissionAuto
	}
	e.autoApprove = level
}

// SetWorkDir updates the working directory for tool execution.
func (e *Executor) SetWorkDir(dir string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.workDir = dir
}

// GetWorkDir returns the current working directory.
func (e *Executor) GetWorkDir() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.workDir
}

// SetAuditLogger sets the audit logger for AU-2 tool execution logging.
func (e *Executor) SetAuditLogger(logger AuditLoggerInterface) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.auditLogger = logger
}

// SetAuditSessionID sets the session ID that tool executions are attributed to
// in the audit log (AU-2).
//
// P4-26: named SetSessionID until the grant scope arrived and made the bare
// word ambiguous. This does NOT set the scope of an always-allow grant -- that
// travels per call on ToolCall.SessionID and is never read from the executor.
func (e *Executor) SetAuditSessionID(id string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.auditSessionID = id
}

// SetUserID sets the user ID for audit logging.
func (e *Executor) SetUserID(id string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.userID = id
}

// History returns a copy of the execution history.
func (e *Executor) History() []ExecutionRecord {
	e.mu.Lock()
	defer e.mu.Unlock()

	// Return a copy to prevent external modification
	result := make([]ExecutionRecord, len(e.history))
	copy(result, e.history)
	return result
}

// ClearHistory clears the execution history.
func (e *Executor) ClearHistory() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.history = make([]ExecutionRecord, 0)
}

// Registry returns the tool registry.
func (e *Executor) Registry() *Registry {
	return e.registry
}

// EXECUTION

// TOOLS: Proper timeout, validation, and resource cleanup
// DefaultToolTimeout is the default timeout applied when context has no deadline
const DefaultToolTimeout = 30 * time.Second

// Execute runs a tool call and returns the result.
// It handles permission checking, execution, timeout handling, and history recording.
func (e *Executor) Execute(ctx context.Context, call ToolCall) Result {
	return e.execute(ctx, call, false)
}

// ExecuteApproved runs a tool call whose PermissionAsk has already been
// answered "yes" by a human, out of band, for this specific call.
//
// P0-34: this is the ONLY way to satisfy an "ask" without the permission
// callback, and it exists because the agentic loop genuinely does ask. It
// emits tool_pending_approval over SSE and blocks on POST /v1/tools/approve
// before it gets here, so refusing the call afterwards would be a false
// refusal — the user was asked, and answered.
//
// It is a separate, greppable method rather than a flag on the executor
// precisely so that the approval cannot outlive the call it belongs to. Do not
// call it on a path that has not just obtained a human decision. It does NOT
// override PermissionNever, and it does NOT override a PermissionFunc's
// path-based denial: both surface as PermissionNever-or-above from
// GetPermissionWithParams and are refused regardless.
func (e *Executor) ExecuteApproved(ctx context.Context, call ToolCall) Result {
	return e.execute(ctx, call, true)
}

func (e *Executor) execute(ctx context.Context, call ToolCall, preApproved bool) Result {
	start := time.Now()

	// Look up the tool in the registry
	tool := e.registry.Get(call.Name)
	if tool == nil {
		return Result{
			Success:  false,
			Error:    "unknown tool: " + call.Name,
			Duration: time.Since(start),
		}
	}

	// P0-37: HOST-EXECUTION GATE.
	//
	// RunsCodeOnHost used to be enforced by whichever caller remembered to.
	// Three did -- POST /v1/tools/{name}/execute and the two codegen routes --
	// and the agentic loop and Code Mode, which reach the same
	// CodeInterpreterExecutor and the same BashExecutor, did not. A CUI payload
	// the tool route refuses would have run on either of them.
	//
	// It runs here because this is the one function every tool call in the
	// process passes through: TUI, agentic loop, Code Mode, batch and HTTP. A
	// new tool marked RunsCodeOnHost is gated the moment it is registered, with
	// nobody having to notice.
	//
	// BEFORE the permission check, and before preApproved is consulted, on
	// purpose. The two answer different questions and neither is entitled to
	// assume the other: permission is "may this caller run this tool", the gate
	// is "may code carrying this marking run in a process on this machine at
	// all". A human approving a CUI payload over POST /v1/tools/approve does
	// not make the host air-gapped, so ExecuteApproved must not pass either.
	if tool.RunsCodeOnHost {
		if err := sandbox.AuthorizeHostExecutionInContext(ctx); err != nil {
			record := ExecutionRecord{
				ToolName:  call.Name,
				Params:    call.Params,
				Timestamp: start,
				Approved:  false,
				Duration:  time.Since(start),
			}
			record.Result = Result{
				Success:  false,
				Error:    err.Error(),
				Duration: record.Duration,
			}
			e.addToHistory(record)
			e.logToolExecution(record, tool) // AU-2: a refusal is an auditable event
			return record.Result
		}
	}

	// P3-189: NETWORK-EGRESS GATE.
	//
	// The registry half of the AC-4 ceiling, and it sits beside the
	// host-execution gate for the same reason: this is the one function every
	// tool call in the process goes through, so a tool marked NetworkEgress is
	// gated the moment it is registered rather than the moment somebody
	// remembers to filter it out of a list.
	//
	// BEFORE the permission check and before preApproved is consulted, exactly
	// as above. A human approving a WebSearch over POST /v1/tools/approve has
	// answered "may this caller run this tool"; they have not made CUI
	// releasable to DuckDuckGo, and ExecuteApproved must not read as though
	// they had.
	if tool.NetworkEgress {
		if _, err := AuthorizeEgressInContext(ctx, tool.Name); err != nil {
			record := ExecutionRecord{
				ToolName:  call.Name,
				Params:    call.Params,
				Timestamp: start,
				Approved:  false,
				Duration:  time.Since(start),
			}
			record.Result = Result{
				Success:  false,
				Error:    err.Error(),
				Duration: record.Duration,
			}
			e.addToHistory(record)
			e.logToolExecution(record, tool) // AU-2: a refusal is an auditable event
			return record.Result
		}
	}

	// Check permission level
	e.mu.Lock()
	approved := e.checkPermission(tool, call.SessionID, call.Params, preApproved)
	e.mu.Unlock()

	// Record the execution attempt
	approvedBy := ""
	if approved {
		approvedBy = call.ApprovedBy
	}
	record := ExecutionRecord{
		ToolName:   call.Name,
		Params:     call.Params,
		Timestamp:  start,
		Approved:   approved,
		ApprovedBy: approvedBy,
	}

	// If not approved, record and return early
	if !approved {
		record.Duration = time.Since(start)
		record.Result = Result{
			Success:  false,
			Error:    "permission denied for tool: " + call.Name,
			Duration: record.Duration,
		}

		e.addToHistory(record)
		e.logToolExecution(record, tool) // AU-2: Log denied execution
		return record.Result
	}

	// Validate parameters using comprehensive validation
	if err := e.validateParams(tool, call.Params); err != nil {
		result := Result{
			Success:  false,
			Error:    "parameter validation failed: " + err.Error(),
			Duration: time.Since(start),
		}
		record.Duration = result.Duration
		record.Result = result
		e.addToHistory(record)
		e.logToolExecution(record, tool) // AU-2: Log validation failure
		return result
	}

	// TOOLS: Add timeout if not in context
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, DefaultToolTimeout)
		defer cancel()
	}

	// Execute with timeout using goroutine pattern to ensure cleanup
	resultCh := make(chan Result, 1)
	errCh := make(chan error, 1)

	go func() {
		result, err := tool.Executor.Execute(ctx, call.Params)
		if err != nil {
			errCh <- err
		} else {
			resultCh <- result
		}
	}()

	var result Result
	select {
	case result = <-resultCh:
		// Execution completed successfully
	case err := <-errCh:
		result = Result{
			Success: false,
			Error:   err.Error(),
		}
	case <-ctx.Done():
		result = Result{
			Success: false,
			Error:   "tool execution timed out: " + ctx.Err().Error(),
		}
	}

	result.Duration = time.Since(start)

	// Truncate output if too large
	if len(result.Output) > e.maxOutputSize {
		result.Output = result.Output[:e.maxOutputSize]
		result.Truncated = true
	}

	// Record the execution
	record.Duration = result.Duration
	record.Result = result
	e.addToHistory(record)
	e.logToolExecution(record, tool) // AU-2: Log tool execution to audit system

	return result
}

// ExecuteBatch executes multiple tool calls and returns their results.
func (e *Executor) ExecuteBatch(ctx context.Context, calls []ToolCall) []Result {
	results := make([]Result, len(calls))
	for i, call := range calls {
		results[i] = e.Execute(ctx, call)
	}
	return results
}

// checkPermission determines if a tool execution should be allowed.
// Uses GetPermissionInSession for context-aware permission checking that considers
// path-based security rules in addition to tool-level permissions.
//
// preApproved records that a human has ALREADY answered the question for this
// specific call — see ExecuteApproved. It is a per-call fact, not a mode.
//
// sessionID is the agentic run the call belongs to; it is the scope an
// always-allow grant is matched against. An empty sessionID matches no grant,
// so a caller outside a run is asked exactly as it was before grants existed.
//
// The caller must hold e.mu.
func (e *Executor) checkPermission(tool *Tool, sessionID string, params map[string]interface{}, preApproved bool) bool {
	// Use GetPermissionInSession for context-aware permission checking
	// This ensures PermissionFunc (path-based security) is evaluated with
	// actual params, and that a grant only applies inside its own session.
	toolPermission := e.registry.GetPermissionInSession(sessionID, tool.Name, params)

	// PermissionNever means "never allowed, even with user approval" — the
	// constant's own words. Checked first so that neither auto-approval nor an
	// out-of-band approval can reach past it. This is also where a
	// PermissionFunc's path-based denial lands.
	if toolPermission >= PermissionNever {
		return false
	}

	// A human said yes to THIS call. Nothing further to decide.
	if preApproved {
		return true
	}

	// P0-34: silent approval covers PermissionAuto and nothing else.
	//
	// `<= e.autoApprove` is not wrong in itself; it was wrong paired with a
	// default of PermissionAsk, because PermissionAuto is 0 and PermissionAsk
	// is 1, so 1 <= 1 approved every Ask-level tool before the callback below
	// was consulted. SetAutoApproveLevel now caps the level at PermissionAuto,
	// and the explicit `< PermissionAsk` here is a second lock on the same
	// door: changing either one alone cannot reopen the hole.
	if toolPermission < PermissionAsk && toolPermission <= e.autoApprove {
		return true
	}

	// Otherwise, call the permission callback
	if e.permissionCb != nil {
		return e.permissionCb(tool, params)
	}

	// No callback and not auto-approvable: refuse. A tool that cannot obtain
	// approval is denied, never approved by default.
	return false
}

// addToHistory adds an execution record to the history.
func (e *Executor) addToHistory(record ExecutionRecord) {
	e.mu.Lock()
	defer e.mu.Unlock()

	// Limit history size to prevent unbounded growth
	const maxHistorySize = 1000
	if len(e.history) >= maxHistorySize {
		// Remove oldest entries
		e.history = e.history[len(e.history)-maxHistorySize+1:]
	}

	e.history = append(e.history, record)
}

// logToolExecution logs a tool execution to the audit system (AU-2).
// Uses recover to ensure audit failures never block tool execution (AU-5).
func (e *Executor) logToolExecution(record ExecutionRecord, tool *Tool) {
	e.mu.Lock()
	logger := e.auditLogger
	sessionID := e.auditSessionID
	userID := e.userID
	e.mu.Unlock()

	if logger == nil {
		return
	}

	// AU-5: Catch panics from audit logging -- do NOT block execution
	defer func() {
		if r := recover(); r != nil {
			fmt.Fprintf(os.Stderr, "[AU-5 WARNING] Audit logging panicked during tool execution logging: %v\n", r)
		}
	}()

	// Extract parameter keys only (not values) for security
	paramKeys := make([]string, 0, len(record.Params))
	for k := range record.Params {
		paramKeys = append(paramKeys, k)
	}

	// Determine risk level string
	riskLevel := "unknown"
	if tool != nil {
		riskLevel = tool.RiskLevel.String()
	}

	if srcLogger, ok := logger.(ApprovalSourceAuditLogger); ok && record.ApprovedBy != "" {
		srcLogger.LogToolExecutionWithSource(
			record.Timestamp,
			record.ToolName,
			sessionID,
			userID,
			record.Approved,
			record.ApprovedBy,
			record.Result.Success,
			record.Result.Error,
			record.Duration,
			riskLevel,
			paramKeys,
		)
		return
	}

	logger.LogToolExecution(
		record.Timestamp,
		record.ToolName,
		sessionID,
		userID,
		record.Approved,
		record.Result.Success,
		record.Result.Error,
		record.Duration,
		riskLevel,
		paramKeys,
	)
}

// validateParams validates tool parameters against the schema.
func (e *Executor) validateParams(tool *Tool, params map[string]interface{}) error {
	for _, param := range tool.Schema.Parameters {
		val, exists := params[param.Name]

		// Check required parameters
		if param.Required && (!exists || val == nil) {
			return &ValidationError{
				Param:   param.Name,
				Message: "required parameter is missing",
			}
		}

		// Skip validation for optional parameters that aren't provided
		if !exists || val == nil {
			continue
		}

		// Type validation
		if err := e.validateType(param, val); err != nil {
			return err
		}
	}

	return nil
}

// validateType validates a parameter value against its expected type.
func (e *Executor) validateType(param Parameter, val interface{}) error {
	switch param.Type {
	case "string":
		if _, ok := val.(string); !ok {
			return &ValidationError{
				Param:   param.Name,
				Message: "expected string",
			}
		}
	case "number":
		switch val.(type) {
		case int, int64, float64:
			// OK
		default:
			return &ValidationError{
				Param:   param.Name,
				Message: "expected number",
			}
		}
	case "boolean":
		if _, ok := val.(bool); !ok {
			return &ValidationError{
				Param:   param.Name,
				Message: "expected boolean",
			}
		}
	case "array":
		if _, ok := val.([]interface{}); !ok {
			return &ValidationError{
				Param:   param.Name,
				Message: "expected array",
			}
		}
	}

	return nil
}

// STANDALONE VALIDATION FUNCTION

// TOOLS: Proper timeout, validation, and resource cleanup
// ValidateToolArgs validates tool arguments against a schema before execution.
// This is a standalone function that can be used by any tool for input validation.
// It performs:
// - Required parameter checking
// - Type validation
// - Bounds checking for numeric values
// - String length validation
func ValidateToolArgs(schema *Schema, args map[string]interface{}) error {
	if schema == nil {
		return nil
	}

	// Check required parameters
	for _, param := range schema.Parameters {
		val, exists := args[param.Name]

		// Required parameter check
		if param.Required && (!exists || val == nil) {
			return &ValidationError{
				Param:   param.Name,
				Message: "missing required argument",
			}
		}

		// Skip validation for optional parameters that aren't provided
		if !exists || val == nil {
			continue
		}

		// Type checking
		if err := validateArgType(param, val); err != nil {
			return err
		}

		// Bounds checking for numbers
		if param.Type == "number" {
			if err := validateNumericBounds(param, val); err != nil {
				return err
			}
		}

		// String length validation
		if param.Type == "string" {
			if str, ok := val.(string); ok {
				if err := validateStringLength(param, str); err != nil {
					return err
				}
			}
		}
	}

	return nil
}

// validateArgType validates the type of an argument.
func validateArgType(param Parameter, val interface{}) error {
	switch param.Type {
	case "string":
		if _, ok := val.(string); !ok {
			return &ValidationError{
				Param:   param.Name,
				Message: "expected string type",
			}
		}
	case "number":
		switch val.(type) {
		case int, int64, int32, float64, float32:
			// OK
		default:
			return &ValidationError{
				Param:   param.Name,
				Message: "expected number type",
			}
		}
	case "boolean":
		if _, ok := val.(bool); !ok {
			return &ValidationError{
				Param:   param.Name,
				Message: "expected boolean type",
			}
		}
	case "array":
		if _, ok := val.([]interface{}); !ok {
			return &ValidationError{
				Param:   param.Name,
				Message: "expected array type",
			}
		}
	case "object":
		if _, ok := val.(map[string]interface{}); !ok {
			return &ValidationError{
				Param:   param.Name,
				Message: "expected object type",
			}
		}
	}
	return nil
}

// validateNumericBounds checks if a numeric value is within acceptable bounds.
func validateNumericBounds(param Parameter, val interface{}) error {
	var numVal float64

	switch v := val.(type) {
	case int:
		numVal = float64(v)
	case int32:
		numVal = float64(v)
	case int64:
		numVal = float64(v)
	case float32:
		numVal = float64(v)
	case float64:
		numVal = v
	default:
		return nil // Already validated type
	}

	// Check for reasonable bounds to prevent DoS
	const maxReasonableValue = 1e15
	const minReasonableValue = -1e15

	if numVal > maxReasonableValue || numVal < minReasonableValue {
		return &ValidationError{
			Param:   param.Name,
			Message: "numeric value out of reasonable bounds",
		}
	}

	return nil
}

// validateStringLength checks if a string is within acceptable length bounds.
func validateStringLength(param Parameter, val string) error {
	// Prevent extremely long strings that could cause memory issues
	const maxStringLength = 10 * 1024 * 1024 // 10MB

	if len(val) > maxStringLength {
		return &ValidationError{
			Param:   param.Name,
			Message: "string value exceeds maximum length",
		}
	}

	return nil
}

// BUBBLE TEA INTEGRATION

// ExecuteWithPermission executes a tool, prompting for permission if needed.
// Returns a tea.Cmd that handles the execution flow.
// Uses NeedsPermissionWithParams for context-aware permission checking that considers
// path-based security rules in addition to tool-level permissions.
func (e *Executor) ExecuteWithPermission(call *ToolCall) tea.Cmd {
	tool := e.registry.Get(call.Name)
	if tool == nil {
		return func() tea.Msg {
			return ToolCompleteMsg{
				Call: call,
				Result: Result{
					Success: false,
					Error:   "unknown tool: " + call.Name,
				},
			}
		}
	}

	// Check if permission is needed using context-aware method with params
	// This ensures path-based security rules are evaluated (e.g., sensitive file access)
	// and that an always-allow grant is honoured only inside its own session.
	if e.registry.NeedsPermissionInSession(call.SessionID, call.Name, call.Params) {
		return func() tea.Msg {
			return ToolPermissionRequestMsg{
				Call: call,
				Tool: tool,
			}
		}
	}

	// Execute directly
	return e.executeAsync(call)
}

// executeAsync runs the tool asynchronously.
func (e *Executor) executeAsync(call *ToolCall) tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), e.maxTimeout)
		defer cancel()

		// SessionID travels with the call. Dropping it here would silently
		// discard the scope the permission decision above was made in.
		result := e.Execute(ctx, ToolCall{Name: call.Name, Params: call.Params, SessionID: call.SessionID})
		return ToolCompleteMsg{
			Call:   call,
			Result: result,
		}
	}
}

// TOOL CALL PARSING

// ParseToolCalls extracts tool calls from LLM response text.
// Supports various formats:
// - JSON tool_use blocks
// - Markdown code blocks with tool invocations
// - Direct function call syntax
func ParseToolCalls(text string) []*ToolCall {
	var calls []*ToolCall

	// Try parsing JSON tool_use format
	if jsonCalls := parseJSONToolCalls(text); len(jsonCalls) > 0 {
		calls = append(calls, jsonCalls...)
	}

	// Try parsing function call format: toolName(param1="value1", param2="value2")
	if fnCalls := parseFunctionCalls(text); len(fnCalls) > 0 {
		calls = append(calls, fnCalls...)
	}

	return calls
}

// parseJSONToolCalls parses JSON-formatted tool calls.
// Uses pre-compiled jsonToolCallRegex.
func parseJSONToolCalls(text string) []*ToolCall {
	var calls []*ToolCall

	// Look for JSON objects with "name" and "parameters" or "input"
	// Pattern: {"name": "...", "parameters": {...}}
	matches := jsonToolCallRegex.FindAllStringSubmatch(text, -1)
	for _, match := range matches {
		if len(match) >= 3 {
			name := match[1]
			paramsJSON := match[2]

			var params map[string]interface{}
			if err := json.Unmarshal([]byte(paramsJSON), &params); err == nil {
				calls = append(calls, &ToolCall{
					Name:   name,
					Params: params,
				})
			}
		}
	}

	return calls
}

// parseFunctionCalls parses function-style tool calls.
// Uses pre-compiled functionCallRegex.
func parseFunctionCalls(text string) []*ToolCall {
	var calls []*ToolCall

	// Pattern: ToolName(key="value", ...)
	matches := functionCallRegex.FindAllStringSubmatch(text, -1)
	for _, match := range matches {
		if len(match) >= 3 {
			name := match[1]
			argsStr := match[2]

			// Parse key="value" pairs
			params := parseKeyValuePairs(argsStr)
			if len(params) > 0 {
				calls = append(calls, &ToolCall{
					Name:   name,
					Params: params,
				})
			}
		}
	}

	return calls
}

// parseKeyValuePairs parses key="value" or key=value pairs.
// Uses pre-compiled keyValuePairsRegex.
func parseKeyValuePairs(s string) map[string]interface{} {
	params := make(map[string]interface{})

	// Match key="value" or key=value
	matches := keyValuePairsRegex.FindAllStringSubmatch(s, -1)
	for _, match := range matches {
		if len(match) >= 2 {
			key := match[1]
			var value string

			// Find the non-empty capture group
			for i := 2; i < len(match); i++ {
				if match[i] != "" {
					value = match[i]
					break
				}
			}

			// Try to parse as number or boolean
			params[key] = parseValue(value)
		}
	}

	return params
}

// parseValue converts a string value to its appropriate type.
func parseValue(s string) interface{} {
	s = strings.TrimSpace(s)

	// Boolean
	if s == "true" {
		return true
	}
	if s == "false" {
		return false
	}

	// Number (integer)
	if isInteger(s) {
		var n int64
		for _, c := range s {
			n = n*10 + int64(c-'0')
		}
		return n
	}

	// String
	return s
}

// isInteger checks if a string represents an integer.
func isInteger(s string) bool {
	if len(s) == 0 {
		return false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// BUBBLE TEA MESSAGES

// ToolPermissionRequestMsg requests user permission for a tool.
type ToolPermissionRequestMsg struct {
	Call *ToolCall
	Tool *Tool
}

// ToolPermissionResponseMsg is the user's response to a permission request.
type ToolPermissionResponseMsg struct {
	Call        *ToolCall
	Allowed     bool
	AlwaysAllow bool // "Allow Always" was selected
}

// ToolExecutingMsg indicates a tool is currently executing.
type ToolExecutingMsg struct {
	Call *ToolCall
	Tool *Tool
}

// ToolCompleteMsg indicates a tool has finished executing.
type ToolCompleteMsg struct {
	Call   *ToolCall
	Result Result
}

// VALIDATION ERRORS

// ValidationError represents a parameter validation error.
type ValidationError struct {
	Param   string
	Message string
}

func (e *ValidationError) Error() string {
	return e.Param + ": " + e.Message
}

// EXECUTION STATISTICS

// ExecutionStats provides statistics about tool executions.
type ExecutionStats struct {
	TotalExecutions int
	Successful      int
	Failed          int
	Denied          int
	TotalDuration   time.Duration
	AvgDuration     time.Duration
}

// Stats returns statistics about the execution history.
func (e *Executor) Stats() ExecutionStats {
	e.mu.Lock()
	defer e.mu.Unlock()

	stats := ExecutionStats{}
	stats.TotalExecutions = len(e.history)

	for _, record := range e.history {
		if !record.Approved {
			stats.Denied++
		} else if record.Result.Success {
			stats.Successful++
		} else {
			stats.Failed++
		}
		stats.TotalDuration += record.Duration
	}

	if stats.TotalExecutions > 0 {
		stats.AvgDuration = stats.TotalDuration / time.Duration(stats.TotalExecutions)
	}

	return stats
}
