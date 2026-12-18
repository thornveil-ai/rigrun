// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/storage"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// R5: write tool approvals, sandboxed tool executions, outbound network calls,
// and Air-gapped toggles into the tamper-evident hash-chained audit.log via
// security.GlobalAuditLogger() (resolved dynamically so servers always write to
// the active protected logger).

func activeAuditLogger() *security.AuditLogger {
	logger := security.GlobalAuditLogger()
	if logger == nil || !logger.IsEnabled() {
		return nil
	}
	return logger
}

// recordAirGappedToggleAudit writes an AIR_GAPPED_TOGGLE event to audit.log.
func recordAirGappedToggleAudit(previous, next, pinnedRefusal bool, errMsg string) {
	logger := activeAuditLogger()
	if logger == nil {
		return
	}
	meta := map[string]string{
		"air_gapped": fmt.Sprintf("%v", next),
		"previous":   fmt.Sprintf("%v", previous),
	}
	if pinnedRefusal {
		meta["pinned"] = "true"
	}
	if errMsg != "" {
		meta["error"] = errMsg
	}
	_ = logger.Log(security.AuditEvent{
		Timestamp: time.Now(),
		EventType: "AIR_GAPPED_TOGGLE",
		Success:   !pinnedRefusal,
		Error:     errMsg,
		Metadata:  meta,
		Query:     fmt.Sprintf("Air-gapped mode set to %v (was %v)", next, previous),
	})
}

// recordToolApprovalAudit writes a TOOL_APPROVAL event to audit.log whenever an
// agentic tool call approval decision is resolved (approved, policy_approved,
// rejected, approval_timeout, or abandoned).
func recordToolApprovalAudit(
	r *http.Request,
	sessionID string,
	callID string,
	toolName string,
	decision string,
	approvedBy string,
	approvalMode string,
) {
	logger := activeAuditLogger()
	if logger == nil {
		return
	}
	userID := ""
	if r != nil {
		userID = getUserID(r)
	}
	approved := decision == "approved" || decision == "policy_approved"
	meta := map[string]string{
		"tool_name": toolName,
		"call_id":   callID,
		"decision":  decision,
		"approved":  fmt.Sprintf("%v", approved),
	}
	if approvedBy != "" {
		meta["approved_by"] = approvedBy
	}
	if approvalMode != "" {
		meta["approval_mode"] = approvalMode
	}
	_ = logger.Log(security.AuditEvent{
		Timestamp: time.Now(),
		EventType: "TOOL_APPROVAL",
		SessionID: sessionID,
		UserID:    userID,
		Success:   approved,
		Metadata:  meta,
		Query:     fmt.Sprintf("Tool '%s' approval: decision=%s by=%s", toolName, decision, approvedBy),
	})
}

// recordSandboxCodeAudit writes a TOOL_EXECUTION event to audit.log for
// sandboxed CodeInterpreter runs (which execute via Docker rather than
// tools.Executor.Execute). Covers both human-approved and policy-approved runs.
func recordSandboxCodeAudit(
	r *http.Request,
	sessionID string,
	toolName string,
	approvedBy string,
	mode storage.ToolApprovalMode,
	result tools.Result,
) {
	logger := activeAuditLogger()
	if logger == nil {
		return
	}
	userID := ""
	if r != nil {
		userID = getUserID(r)
	}
	if approvedBy == "" {
		approvedBy = "human"
	}
	meta := map[string]string{
		"tool_name":   toolName,
		"approved":    "true",
		"approved_by": approvedBy,
		"isolation":   "sandbox",
		"duration":    result.Duration.String(),
	}
	if mode != "" {
		meta["approval_mode"] = string(mode)
	}
	if result.Error != "" {
		meta["error"] = result.Error
	}
	_ = logger.Log(security.AuditEvent{
		Timestamp: time.Now(),
		EventType: "TOOL_EXECUTION",
		SessionID: sessionID,
		UserID:    userID,
		Success:   result.Success,
		Error:     result.Error,
		Metadata:  meta,
		Query:     fmt.Sprintf("Tool '%s' executed: approved=true approved_by=%s isolation=sandbox success=%v", toolName, approvedBy, result.Success),
	})
}

// recordNetworkCallAudit writes a NETWORK_CALL event to audit.log for outbound
// network operations (web search, web fetch, research search, provider probe,
// and cloud completions) without logging raw query strings or URL secrets.
func recordNetworkCallAudit(
	r *http.Request,
	sessionID string,
	kind string,
	provider string,
	target string,
	success bool,
	errMsg string,
	duration time.Duration,
) {
	logger := activeAuditLogger()
	if logger == nil {
		return
	}
	userID := ""
	if r != nil {
		userID = getUserID(r)
	}
	meta := map[string]string{
		"kind":     kind,
		"duration": duration.String(),
	}
	if provider != "" {
		meta["provider"] = provider
	}
	if target != "" {
		meta["target"] = target
	}
	if errMsg != "" {
		meta["error"] = errMsg
	}
	_ = logger.Log(security.AuditEvent{
		Timestamp: time.Now(),
		EventType: "NETWORK_CALL",
		SessionID: sessionID,
		UserID:    userID,
		Success:   success,
		Error:     errMsg,
		Metadata:  meta,
		Query:     fmt.Sprintf("Network call (%s): provider=%s target=%s success=%v", kind, provider, target, success),
	})
}

// auditNetworkToolTarget returns (kind, redactedTarget, true) when toolName is
// a network-egressing tool (WebSearch or WebFetch). Query text and URL query
// parameters/credentials are stripped so secrets never enter audit.log.
func auditNetworkToolTarget(toolName string, params map[string]interface{}) (string, string, bool) {
	switch toolName {
	case "WebSearch":
		q, _ := params["query"].(string)
		return "web_search", fmt.Sprintf("query_len=%d", len(q)), true
	case "WebFetch":
		rawURL, _ := params["url"].(string)
		return "web_fetch", sanitizeURLForAudit(rawURL), true
	default:
		return "", "", false
	}
}

func sanitizeURLForAudit(rawURL string) string {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return ""
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return "invalid_url"
	}
	path := u.Path
	if len(path) > 120 {
		path = path[:120]
	}
	return u.Scheme + "://" + u.Host + path
}
