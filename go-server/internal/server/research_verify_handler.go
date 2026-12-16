// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/research"
)

// POST /research/verify-claim
//
// Trust Layer M3: on-demand re-verification of a single (usually flagged) claim.
// Runs a fresh web search for the claim and asks the active local model to judge
// whether the gathered evidence supports it. Body: {"claim": "...", "topic": "..."}.
func (s *Server) handleVerifyClaim(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Claim string `json:"claim"`
		Topic string `json:"topic"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "Invalid request body")
		return
	}
	if strings.TrimSpace(req.Claim) == "" {
		s.writeError(w, http.StatusBadRequest, "Missing claim")
		return
	}

	s.mu.RLock()
	b := s.backend
	s.mu.RUnlock()
	if b == nil {
		s.writeError(w, http.StatusServiceUnavailable, "No inference backend configured")
		return
	}

	model := b.GetDefaultModel()
	chat := func(ctx context.Context, m string, messages []llm.Message, opts *llm.Options, format string) (string, error) {
		resp, err := b.ChatWithFormat(ctx, m, messages, opts, format)
		if err != nil {
			return "", err
		}
		if resp == nil {
			return "", nil
		}
		return resp.Message.Content, nil
	}

	check, err := research.VerifyClaim(r.Context(), req.Claim, req.Topic, model, chat)
	if err != nil {
		s.writeJSON(w, http.StatusInternalServerError, map[string]interface{}{
			"error":   "verify_failed",
			"message": err.Error(),
		})
		return
	}
	s.writeJSON(w, http.StatusOK, check)
}
