// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// RESPONSE TYPES

// PaginatedResponse is a type alias for httputil.PaginatedResponse.
type PaginatedResponse = httputil.PaginatedResponse

// RESPONSE HELPERS (bridge methods — delegate to httputil)

// writeProblem writes an RFC 7807 problem response with correct Content-Type.
func (s *Server) writeProblem(w http.ResponseWriter, p *ProblemDetails) {
	httputil.WriteProblem(w, p)
}

// UTILITY FUNCTIONS (bridge functions — delegate to httputil)

// parseIntParam parses an integer query parameter with a default and max value.
func parseIntParam(r *http.Request, name string, defaultVal int) int {
	return httputil.ParseIntParam(r, name, defaultVal)
}

// clamp returns val clamped to [min, max].
func clamp(val, min, max int) int {
	return httputil.Clamp(val, min, max)
}

// sanitizeLogValue strips control characters to prevent log injection.
func sanitizeLogValue(s string) string {
	return httputil.SanitizeLogValue(s)
}

// generateRequestID generates a unique request ID for tracing.
//
// P0-260: this wrapper is used only by LoggingMiddleware, where the id is a log
// label. It returns the error rather than swallowing it; the middleware decides
// to omit the label, which is the only caller that legitimately can.
func generateRequestID() (string, error) {
	return httputil.GenerateRequestID()
}
