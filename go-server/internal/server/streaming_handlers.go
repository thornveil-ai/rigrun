// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"time"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// getUserIDFromContext extracts the user ID from the request context.
// Delegates to httputil.GetUserID for use by extracted service packages.
func getUserIDFromContext(r *http.Request) string {
	return httputil.GetUserID(r)
}

// STREAM CONTROL (P1-8)
//
// The registry could already cancel, count and enumerate streams. There was no
// way to ask it to: no route reached Cancel or ActiveForUser, so a client that
// started a generation could only stop it by dropping the socket, and an
// operator could not see how many streams were open or what the cap was.

// StreamSummary is one active stream, as reported to its owner.
type StreamSummary struct {
	ID         string `json:"id"`
	State      string `json:"state"`
	CreatedAt  string `json:"created_at"`
	LastActive string `json:"last_active"`
}

// StreamListResponse is the body of GET /v1/streams.
//
// The limits travel with the list on purpose: "how many can I have" is the
// first question a 429 raises, and the answer must not require reading source
// or a config file the caller may not have.
type StreamListResponse struct {
	Streams []StreamSummary `json:"streams"`
	Active  int             `json:"active"`
	// MaxConcurrent is the per-user cap now in force.
	MaxConcurrent int `json:"max_concurrent"`
	// ConfigEnvVar names the environment variable that changes it.
	ConfigEnvVar string `json:"config_env_var"`
	// IdleTimeoutSecs and MaxDurationSecs are the reaping thresholds.
	IdleTimeoutSecs int `json:"idle_timeout_secs"`
	MaxDurationSecs int `json:"max_duration_secs"`
}

// handleListStreams handles GET /v1/streams — the caller's own active streams
// plus the limits in force.
func (s *Server) handleListStreams(w http.ResponseWriter, r *http.Request) {
	reg := s.registryOrProblem(w)
	if reg == nil {
		return
	}

	userID := getUserIDFromContext(r)
	entries := reg.SnapshotForUser(userID)
	summaries := make([]StreamSummary, 0, len(entries))
	for _, e := range entries {
		summaries = append(summaries, StreamSummary{
			ID:         e.ID,
			State:      e.State,
			CreatedAt:  e.CreatedAt.UTC().Format(time.RFC3339),
			LastActive: e.LastActive.UTC().Format(time.RFC3339),
		})
	}

	s.writeJSON(w, http.StatusOK, StreamListResponse{
		Streams:         summaries,
		Active:          len(summaries),
		MaxConcurrent:   reg.MaxPerUser(),
		ConfigEnvVar:    streaming.MaxPerUserEnv,
		IdleTimeoutSecs: reg.IdleTimeoutSeconds(),
		MaxDurationSecs: reg.MaxDurationSeconds(),
	})
}

// handleCancelStream handles DELETE /v1/streams/{id} — stop one in-flight
// stream. This is the caller for StreamRegistry.Cancel that never existed.
//
// A stream belonging to another user answers 404, not 403: whether an id
// exists is not something one user should be able to probe for another.
func (s *Server) handleCancelStream(w http.ResponseWriter, r *http.Request) {
	reg := s.registryOrProblem(w)
	if reg == nil {
		return
	}

	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "stream id required"))
		return
	}

	userID := getUserIDFromContext(r)
	entry, found := reg.Get(id)
	if !found || entry.UserID != userID {
		s.writeProblem(w, ProblemResourceNotFound("stream", id))
		return
	}

	if err := reg.Cancel(id); err != nil {
		// Lost a race with completion or the reaper. The stream is not
		// running, which is what the caller asked for.
		log.Printf("STREAM_CANCEL_MISS | id=%s user=%s err=%v", id, sanitizeLogValue(userID), err)
		s.writeProblem(w, ProblemResourceNotFound("stream", id))
		return
	}

	log.Printf("AUDIT | action=stream_cancel stream=%s user=%s", id, sanitizeLogValue(userID))
	s.writeJSON(w, http.StatusOK, map[string]any{
		"id":        id,
		"cancelled": true,
	})
}

// registryOrProblem returns the stream registry or writes a 503.
//
// 503 rather than an empty list: with no registry no stream was ever tracked,
// so "you have no streams" would be a false statement about a subsystem that
// is not running, and "cancelled" would be a lie.
func (s *Server) registryOrProblem(w http.ResponseWriter) *streaming.StreamRegistry {
	s.mu.RLock()
	reg := s.streamRegistry
	s.mu.RUnlock()
	if reg == nil {
		s.writeProblem(w, ProblemServerUnavailable("stream registry not configured: streams are not tracked on this server"))
		return nil
	}
	return reg
}

// handleStreamMetrics handles GET /api/v1/streaming/metrics — return metrics snapshot.
//
// Supports query parameter ?format=prometheus to return metrics in Prometheus
// exposition format (text/plain; version=0.0.4). Default format is JSON.
//
// If the server has an ExtendedMetrics instance wired, the JSON response
// includes rate and latency percentile fields. Otherwise it falls back to
// the basic MetricsSnapshot.
func (s *Server) handleStreamMetrics(w http.ResponseWriter, r *http.Request) {
	format := r.URL.Query().Get("format")

	// Try extended metrics first, fall back to basic.
	extMetrics := s.extendedMetrics

	if extMetrics != nil {
		snap := extMetrics.ExtendedSnapshot()

		if format == "prometheus" {
			data := []byte(snap.FormatPrometheus())
			w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			w.WriteHeader(http.StatusOK)
			w.Write(data)
			return
		}

		data, err := json.Marshal(snap)
		if err != nil {
			log.Printf("METRICS_ENCODE_ERROR | err=%v", err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(http.StatusOK)
		w.Write(data)
		return
	}

	// Fall back to basic StreamMetrics.
	metrics := s.streamMetrics
	if metrics == nil {
		// Return empty/zero metrics when not yet wired.
		metrics = streaming.NewStreamMetrics()
	}

	snapshot := metrics.Snapshot()

	if format == "prometheus" {
		data := []byte(streaming.FormatBasicPrometheus(snapshot))
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(http.StatusOK)
		w.Write(data)
		return
	}

	data, err := json.Marshal(snapshot)
	if err != nil {
		log.Printf("METRICS_ENCODE_ERROR | err=%v", err)
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	w.Write(data)
}
