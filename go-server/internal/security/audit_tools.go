// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// AU-2: Tool Execution Audit Logging Bridge
//
// This file bridges tool execution events into the security audit system.
// It implements tools.AuditLoggerInterface without importing the tools package
// to avoid import cycles (tools/web.go already imports security).

package security

import (
	"fmt"
	"strings"
	"time"
)

// ToolAuditAdapter bridges tool execution events into the security audit system.
// Implements tools.AuditLoggerInterface (verified structurally, not via import).
type ToolAuditAdapter struct {
	auditLogger *AuditLogger
	useGlobal   bool
}

// NewToolAuditAdapter creates a new adapter that logs tool executions to the
// given audit logger.
func NewToolAuditAdapter(logger *AuditLogger) *ToolAuditAdapter {
	return &ToolAuditAdapter{auditLogger: logger}
}

// NewGlobalToolAuditAdapter creates an adapter that resolves GlobalAuditLogger()
// on each call so servers constructed before cmd/serve installs the protected
// audit logger (and tests that swap it) always write into the active chain.
func NewGlobalToolAuditAdapter() *ToolAuditAdapter {
	return &ToolAuditAdapter{useGlobal: true}
}

// LogToolExecution converts tool execution parameters into an AuditEvent and logs it.
// This method signature matches tools.AuditLoggerInterface to satisfy the interface
// structurally (Go structural typing) without requiring an import of the tools package.
func (a *ToolAuditAdapter) LogToolExecution(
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
	a.LogToolExecutionWithSource(
		timestamp,
		toolName,
		sessionID,
		userID,
		approved,
		"",
		success,
		errMsg,
		duration,
		riskLevel,
		paramKeys,
	)
}

// LogToolExecutionWithSource logs a tool execution along with its approval
// source (for example approved_by=policy when W6's per-user approval policy
// skips the interactive prompt).
func (a *ToolAuditAdapter) LogToolExecutionWithSource(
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
) {
	logger := a.auditLogger
	if a.useGlobal {
		logger = GlobalAuditLogger()
	}
	if logger == nil || !logger.IsEnabled() {
		return
	}

	// Build description
	description := fmt.Sprintf("Tool '%s' executed: approved=%v success=%v",
		toolName, approved, success)

	// Build metadata
	metadata := map[string]string{
		"tool_name":  toolName,
		"risk_level": riskLevel,
		"duration":   duration.String(),
		"approved":   fmt.Sprintf("%v", approved),
	}
	if approvedBy != "" {
		metadata["approved_by"] = approvedBy
	}
	if len(paramKeys) > 0 {
		metadata["param_keys"] = strings.Join(paramKeys, ",")
	}
	if errMsg != "" {
		metadata["error"] = errMsg
	}

	auditEvent := AuditEvent{
		Timestamp: timestamp,
		EventType: "TOOL_EXECUTION",
		SessionID: sessionID,
		UserID:    userID,
		Success:   success,
		Error:     errMsg,
		Metadata:  metadata,
		Query:     description,
	}

	// Log to audit system; errors are handled by the AuditLogger itself (AU-5).
	// We intentionally ignore the error here because the AuditLogger's own
	// failure handling (circuit breaker, callbacks) manages AU-5 compliance.
	_ = logger.Log(auditEvent)
}
