// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/tools"
)

// TOOL HANDLER TYPES

// ToolSchemaResponse represents a tool's schema for the API response.
type ToolSchemaResponse struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	RiskLevel   string          `json:"risk_level"`
	Permission  string          `json:"permission"`
	InputSchema json.RawMessage `json:"input_schema"`

	// AlwaysAllowGrants lists the live always-allow grants covering this tool.
	//
	// P0-92: an always-allow grant used to be completely unobservable after the
	// click that made it. This listing serialised the tool's STATIC Permission
	// field, so a tool that had been permanently downgraded to auto-approve
	// still reported "Ask" here, and no other endpoint, page or log line would
	// tell you otherwise. Permission still reports the tool's own level -- that
	// is a property of the tool, and this endpoint names no session -- but the
	// grants that override it for a given run are now listed beside it, each
	// with the scope it applies to and the moment it expires.
	//
	// Empty when nothing is granted, which is the normal state.
	AlwaysAllowGrants []tools.Grant `json:"always_allow_grants,omitempty"`
}

// ToolGrantsResponse is the body of GET /v1/tools/grants.
type ToolGrantsResponse struct {
	// Grants are the live always-allow grants on this backend.
	Grants []tools.Grant `json:"grants"`

	// DefaultTTLSeconds and MaxTTLSeconds state the bounds the backend applies,
	// so a UI can tell the user how long "Always Allow" lasts before they click
	// it rather than after.
	DefaultTTLSeconds int `json:"default_ttl_seconds"`
	MaxTTLSeconds     int `json:"max_ttl_seconds"`
}

// ToolGrantRevokeRequest is the body of DELETE /v1/tools/grants.
//
// Naming a session and a tool revokes that one grant. Naming only a session
// revokes that session's grants. Naming neither requires all=true, so revoking
// everything is a deliberate act rather than the effect of an empty body.
type ToolGrantRevokeRequest struct {
	SessionID string `json:"session_id,omitempty"`
	ToolName  string `json:"tool_name,omitempty"`
	All       bool   `json:"all,omitempty"`
}

// ToolGrantRevokeResponse reports what was actually revoked.
type ToolGrantRevokeResponse struct {
	Revoked   int           `json:"revoked"`
	Remaining []tools.Grant `json:"remaining"`
}

// ToolExecutionRequest represents a tool execution request.
type ToolExecutionRequest struct {
	Input json.RawMessage `json:"input"`
}

// ToolExecutionResponse represents a tool execution response.
type ToolExecutionResponse struct {
	Name      string `json:"name"`
	Success   bool   `json:"success"`
	Output    string `json:"output"`
	Error     string `json:"error,omitempty"`
	Duration  string `json:"duration,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

// MaxToolRequestBodySize is the max request body for tool execution (5MB).
const MaxToolRequestBodySize = 5 * 1024 * 1024

// TOOL HANDLERS

// handleListTools handles GET /v1/tools
// Returns all registered tools from the tool registry with their schemas.
func (s *Server) handleListTools(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	registry := s.toolRegistry
	s.mu.RUnlock()

	if registry == nil {
		s.writeJSON(w, http.StatusOK, []ToolSchemaResponse{})
		return
	}

	allTools := registry.All()
	schemas := make([]ToolSchemaResponse, 0, len(allTools))

	// P0-92: read the live grants once and attach them per tool, so a user
	// looking at this list can see what they have already granted.
	grantsByTool := make(map[string][]tools.Grant)
	for _, g := range registry.ActiveGrants() {
		grantsByTool[g.ToolName] = append(grantsByTool[g.ToolName], g)
	}

	for _, tool := range allTools {
		schema := toolToSchemaResponse(tool)
		schema.AlwaysAllowGrants = grantsByTool[tool.Name]
		schemas = append(schemas, schema)
	}

	s.writeJSON(w, http.StatusOK, schemas)
}

// handleListToolGrants handles GET /v1/tools/grants.
//
// P0-77/P0-92: the always-allow grants a user has made, in one place, with the
// scope and expiry of each. Before this endpoint existed the only way to find
// out what had been granted was to read the process's memory, and the only way
// to undo it was to restart the backend.
func (s *Server) handleListToolGrants(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	registry := s.toolRegistry
	s.mu.RUnlock()

	resp := ToolGrantsResponse{
		Grants:            []tools.Grant{},
		DefaultTTLSeconds: int(tools.DefaultAlwaysAllowTTL.Seconds()),
		MaxTTLSeconds:     int(tools.MaxAlwaysAllowTTL.Seconds()),
	}
	if registry != nil {
		resp.Grants = registry.ActiveGrants()
	}

	s.writeJSON(w, http.StatusOK, resp)
}

// handleRevokeToolGrants handles DELETE /v1/tools/grants.
//
// It reports the number of grants actually removed. Revoking something that
// was not granted answers 0, not a fabricated success.
func (s *Server) handleRevokeToolGrants(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	var req ToolGrantRevokeRequest
	// An empty body is legal and means "nothing named", which the checks below
	// then refuse. A malformed body is not.
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && err != io.EOF {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON: " + err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	if !req.All && req.SessionID == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:   "about:blank",
			Title:  "Invalid Request",
			Status: http.StatusBadRequest,
			Detail: "Name the grant to revoke: session_id (optionally with tool_name), " +
				"or all=true to revoke every grant on this backend.",
			Instance: r.URL.Path,
		})
		return
	}
	if req.ToolName != "" && req.SessionID == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "tool_name requires session_id: grants are scoped to a session, not to a tool alone.",
			Instance: r.URL.Path,
		})
		return
	}

	s.mu.RLock()
	registry := s.toolRegistry
	s.mu.RUnlock()

	if registry == nil {
		s.writeJSON(w, http.StatusOK, ToolGrantRevokeResponse{Revoked: 0, Remaining: []tools.Grant{}})
		return
	}

	revoked := 0
	switch {
	case req.SessionID != "" && req.ToolName != "":
		if registry.RevokeAlwaysAllow(req.SessionID, req.ToolName) {
			revoked = 1
		}
	case req.SessionID != "":
		revoked = registry.RevokeSessionGrants(req.SessionID)
	default:
		revoked = registry.RevokeAllGrants()
	}

	log.Printf("TOOL_ALWAYS_ALLOW_REVOKED | session=%s tool=%s all=%t revoked=%d",
		req.SessionID, req.ToolName, req.All, revoked)

	s.writeJSON(w, http.StatusOK, ToolGrantRevokeResponse{
		Revoked:   revoked,
		Remaining: registry.ActiveGrants(),
	})
}

// handleExecuteTool handles POST /v1/tools/{name}/execute
// Parses the request, validates classification, and executes via the tool executor.
func (s *Server) handleExecuteTool(w http.ResponseWriter, r *http.Request) {
	// IL5: Limit request body size to prevent DoS
	r.Body = http.MaxBytesReader(w, r.Body, MaxToolRequestBodySize)

	toolName := r.PathValue("name")
	if toolName == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Tool name is required",
			Instance: r.URL.Path,
		})
		return
	}

	// Get registry and executor. Read before the classification guards because
	// the guard that applies depends on WHICH tool this is; the guards
	// themselves still run in their original order, so a request naming a tool
	// that does not exist still answers the way it always did.
	s.mu.RLock()
	registry := s.toolRegistry
	executor := s.toolExecutor
	s.mu.RUnlock()

	// P0-25: a tool that executes caller-supplied code on this host goes
	// through the SAME gate as POST /v1/codegen/execute.
	//
	// Both routes reach tools.CodeInterpreterExecutor — literally the same
	// type, and on a machine without Docker the same and only execution
	// environment. They did not reach the same decision. codegen consults
	// sandbox.AuthorizeHostExecution, which refuses CUI because the host has a
	// network stack and cannot reproduce the container's --network none. This
	// route consulted a string comparison against "classified"/"secret"/
	// "top secret" that never mentioned CUI, so the identical payload with the
	// identical header was refused there and executed here.
	//
	// This is a call to the existing gate, not a second copy of the rule: the
	// classification hard stops, the operator's sandbox.host_execution setting
	// and the RFC 7807 refusal all come from one place, so the two routes
	// cannot drift apart again.
	//
	// It runs BEFORE the older guard rather than after it, so that a
	// classification both refuse is refused on the same grounds with the same
	// problem type. A caller cannot treat two controls as one if they answer
	// with different error types.
	hostGated := false
	if registry != nil {
		if tool := registry.Get(toolName); tool != nil && tool.RunsCodeOnHost {
			hostGated = true
			if err := s.authorizeHostExecution(requestClassification(r)); err != nil {
				log.Printf("TOOL_EXEC_REFUSED | tool=%s classification=%s env=host detail=%v",
					sanitizeLogValue(toolName),
					normalizeClassificationForLog(requestClassification(r)), err)
				s.writeExecutionRefusal(w, r, err)
				return
			}
		}
	}

	// Classification guard (NIST AC-4, T-21): block tool execution for CLASSIFIED data.
	// Use server-side validated classification instead of trusting the client header alone.
	//
	// Retained for every tool the host gate does not cover. For the ones it
	// does it is strictly weaker — it does not know about CUI, and it maps an
	// unparseable header to CUI and then lets it through — so skipping it there
	// removes nothing.
	if !hostGated {
		serverClassification := s.detectClassification(nil, r.Header.Get("X-Classification"))
		validatedClassStr := strings.ToLower(serverClassification.String())
		if validatedClassStr == "classified" || validatedClassStr == "secret" ||
			validatedClassStr == "top secret" || validatedClassStr == "top_secret" {
			log.Printf("TOOL_EXEC_BLOCKED | tool=%s classification=%s reason=classified_data",
				sanitizeLogValue(toolName), sanitizeLogValue(validatedClassStr))
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:security:classification_blocked",
				Title:    "Forbidden",
				Status:   http.StatusForbidden,
				Detail:   "Tool execution is blocked for classified data",
				Instance: r.URL.Path,
			})
			return
		}
	}

	if registry == nil || executor == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Service Unavailable",
			Status:   http.StatusServiceUnavailable,
			Detail:   "Tool infrastructure not initialized",
			Instance: r.URL.Path,
		})
		return
	}

	// Verify tool exists in registry
	tool := registry.Get(toolName)
	if tool == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Not Found",
			Status:   http.StatusNotFound,
			Detail:   "Tool not found: " + toolName,
			Instance: r.URL.Path,
		})
		return
	}

	// Parse request body
	var req ToolExecutionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON: " + err.Error(),
			Instance: r.URL.Path,
		})
		return
	}

	// Parse input parameters from raw JSON
	var params map[string]interface{}
	if req.Input != nil && len(req.Input) > 0 {
		if err := json.Unmarshal(req.Input, &params); err != nil {
			s.writeProblem(w, &ProblemDetails{
				Type:     "about:blank",
				Title:    "Invalid Request",
				Status:   http.StatusBadRequest,
				Detail:   "Input must be a valid JSON object: " + err.Error(),
				Instance: r.URL.Path,
			})
			return
		}
	}
	if params == nil {
		params = make(map[string]interface{})
	}

	// Execute the tool
	toolCall := tools.ToolCall{
		Name:   toolName,
		Params: params,
	}

	log.Printf("TOOL_EXEC_START | tool=%s params_keys=%v", toolName, paramKeys(params))

	result := executor.Execute(r.Context(), toolCall)

	log.Printf("TOOL_EXEC_DONE | tool=%s success=%v duration=%v truncated=%v",
		toolName, result.Success, result.Duration, result.Truncated)

	// Build response
	resp := ToolExecutionResponse{
		Name:      toolName,
		Success:   result.Success,
		Output:    result.Output,
		Error:     result.Error,
		Duration:  result.Duration.String(),
		Truncated: result.Truncated,
	}

	status := http.StatusOK
	if !result.Success {
		status = http.StatusUnprocessableEntity
	}

	s.writeJSON(w, status, resp)
}

// handleGetToolSchema handles GET /v1/tools/{name}/schema
// Returns the schema for a specific tool from the registry.
func (s *Server) handleGetToolSchema(w http.ResponseWriter, r *http.Request) {
	toolName := r.PathValue("name")
	if toolName == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Tool name is required",
			Instance: r.URL.Path,
		})
		return
	}

	s.mu.RLock()
	registry := s.toolRegistry
	s.mu.RUnlock()

	if registry == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Not Found",
			Status:   http.StatusNotFound,
			Detail:   "Tool not found: " + toolName,
			Instance: r.URL.Path,
		})
		return
	}

	tool := registry.Get(toolName)
	if tool == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Not Found",
			Status:   http.StatusNotFound,
			Detail:   "Tool not found: " + toolName,
			Instance: r.URL.Path,
		})
		return
	}

	s.writeJSON(w, http.StatusOK, toolToSchemaResponse(tool))
}

// HELPERS

// toolToSchemaResponse converts a tools.Tool to the API schema response format.
func toolToSchemaResponse(tool *tools.Tool) ToolSchemaResponse {
	// Build JSON Schema from the tool's parameter definitions
	properties := make(map[string]interface{})
	var required []string

	for _, param := range tool.Schema.Parameters {
		prop := map[string]interface{}{
			"type":        param.Type,
			"description": param.Description,
		}
		if param.Default != nil {
			prop["default"] = param.Default
		}
		if len(param.Enum) > 0 {
			prop["enum"] = param.Enum
		}
		properties[param.Name] = prop

		if param.Required {
			required = append(required, param.Name)
		}
	}

	schema := map[string]interface{}{
		"type":       "object",
		"properties": properties,
	}
	if len(required) > 0 {
		schema["required"] = required
	}

	schemaJSON, _ := json.Marshal(schema)

	return ToolSchemaResponse{
		Name:        tool.Name,
		Description: tool.GetShortDescription(),
		RiskLevel:   tool.RiskLevel.String(),
		Permission:  tool.Permission.String(),
		InputSchema: json.RawMessage(schemaJSON),
	}
}

// paramKeys extracts parameter keys for logging (not values, for security).
func paramKeys(params map[string]interface{}) []string {
	keys := make([]string, 0, len(params))
	for k := range params {
		keys = append(keys, k)
	}
	return keys
}

// generateToolCallID creates a unique ID for tool call tracking.
func generateToolCallID() string {
	return "tc_" + time.Now().Format("20060102150405.000")
}
