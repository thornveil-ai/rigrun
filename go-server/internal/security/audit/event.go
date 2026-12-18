// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// event.go - the audit RECORD as the Reviewer holds it, and nothing that
// writes one.
//
// All that survives here of this package's former audit logger is the record
// type the Reviewer parses into and the default path it reads from. See the
// package comment in doc.go for why the logger and its duplicate record
// renderer are gone.

package audit

import (
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// AUDIT EVENT

// Event represents a single audit log entry.
// ActorType distinguishes who initiated an auditable event. Added 2026-06-12
// for Phase 0 substrate work — required by Phase 0.5 (system-initiated
// artifact backfill, model-emitted message classification changes) and by
// Phase 8.3 (private-mode session start, where the conversation is hidden
// from user view but the audit entry must still distinguish that the user
// asked for it).
//
// Backward compatibility: an empty ActorType reads as ActorUser, so existing
// audit log files (without the actor_type field) continue to parse and
// validate correctly. New audit events SHOULD set ActorType explicitly via
// the LogUserEvent / LogSystemEvent / LogModelEvent helpers.
type ActorType string

const (
	// ActorUser — initiated by a human user via the API surface. Default.
	ActorUser ActorType = "user"

	// ActorSystem — initiated by the server itself (backfill jobs,
	// scheduled tasks, garbage collection, anything that has no human
	// in the loop for this event).
	ActorSystem ActorType = "system"

	// ActorModel — initiated by an LLM emission (e.g., the model emitted
	// an artifact tag, the model classified content, the model executed
	// a tool call). Distinct from user even when the user's prompt
	// triggered the model.
	ActorModel ActorType = "model"
)

type Event struct {
	Timestamp time.Time `json:"timestamp"`
	EventType string    `json:"event_type"`
	SessionID string    `json:"session_id"`
	// UserID is column four of the record: WHO caused the event (AU-3).
	// Added in P0-31. The Reviewer had no field for it at all, so even once
	// the parser was reading the right column there was nowhere to put the
	// answer, and the admin review endpoint fell back to the session id.
	UserID    string            `json:"user_id,omitempty"`
	ActorType ActorType         `json:"actor_type,omitempty"` // empty = ActorUser (backward compat)
	Tier      string            `json:"tier,omitempty"`
	Query     string            `json:"query,omitempty"` // Truncated/redacted
	Tokens    int               `json:"tokens,omitempty"`
	Cost      float64           `json:"cost_cents,omitempty"`
	Success   bool              `json:"success"`
	Error     string            `json:"error,omitempty"`
	Metadata  map[string]string `json:"metadata,omitempty"`
}

// EffectiveActor returns the actor type for this event, resolving the empty
// default to ActorUser. Use this anywhere you need to read e.ActorType — it
// makes the backward-compat semantics explicit.
func (e *Event) EffectiveActor() ActorType {
	if e.ActorType == "" {
		return ActorUser
	}
	return e.ActorType
}

// WHY THERE IS NO Render HERE ANY MORE (P0-29)
//
// This file used to carry a second, complete implementation of the audit
// record format: Render, ToLogLine, ToJSON, the field escaping and the
// redaction patterns, all mirroring security.AuditEvent. When this package
// still had a logger that WROTE records, that duplicate was load-bearing and
// wrong -- two renderers for one file, and they had already drifted (nine
// columns from one, eight from the other, metadata dropped by this one).
//
// With the logger gone, nothing in the tree called any of it. Keeping an
// unused, untested copy of a format definition is not free: the next person to
// change the record shape changes one of them, both still compile, and the
// drift is invisible until a record on disk cannot be parsed. There is one
// definition of the format now -- internal/security/auditrecord -- and P0-31
// moved it below both packages so this package parses with the same code
// internal/security renders and signs with.
//
// What is left is what the Reviewer needs to hold a record it has parsed off
// disk, and the default path it reads from.
// HELPER FUNCTIONS

// DefaultPath returns the default audit log path (~/.rigrun/audit.log).
//
// P1-31: no working-directory fallback. See security.DefaultAuditPath, which
// this duplicates for the Reviewer half of the split.
func DefaultPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("refusing to place the audit log: cannot locate the home directory: %w", err)
	}
	return filepath.Join(home, ".rigrun", "audit.log"), nil
}
