// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"encoding/json"
	"fmt"
	"strings"
)

// The done-reason vocabulary now lives in done_reason.go, which is also where
// DoneReasonTruncated moved to.
//
// P0-211: the comment that stood here asserted that "stop" and "length" are
// "both the model deciding to end". That is true of "stop" and FALSE of
// "length" — "length" is num_predict running out with the model in mid-word.
// The claim was not idle: it told every later reader that "length" was already
// an intentional ending and needed no handling, and server.go duly tested only
// for "truncated". A generation cut off by its own reply budget was published
// to clients as finish_reason "stop" for as long as both files existed.
//
// See backend.IsIncompleteDoneReason for the predicate that replaces reasoning
// about the strings one at a time.

// Upstream stream aborts.
//
// A policy gate sitting between this server and the model can end a stream by
// writing its own JSON payload into the SSE body instead of a completion chunk,
// then closing with [DONE]. signet does this when a check fails.
//
// That payload unmarshals cleanly into an openAIStreamChunk with no choices, so
// it used to be converted into an empty delta and ignored, and the [DONE] that
// followed looked like a normal end of stream. The user was handed a truncated
// answer with nothing to indicate it had been stopped, and the logs recorded a
// success — the single worst failure mode for a coding assistant, because the
// half-written code looks complete.
type streamAbort struct {
	Aborted       bool   `json:"signet_abort"`
	Reason        string `json:"reason"`
	Stage         string `json:"stage"`
	Check         string `json:"check"`
	CorrelationID string `json:"correlation_id"`
}

// Describe renders the abort for an error message, including whatever
// identifying detail the gate supplied so it can be found in the gate's audit
// log.
func (a *streamAbort) Describe() string {
	parts := []string{}
	if a.Check != "" {
		parts = append(parts, "check="+a.Check)
	}
	if a.Stage != "" {
		parts = append(parts, "stage="+a.Stage)
	}
	if a.CorrelationID != "" {
		parts = append(parts, "correlation_id="+a.CorrelationID)
	}
	detail := a.Reason
	if detail == "" {
		detail = "no reason given"
	}
	if len(parts) == 0 {
		return detail
	}
	return fmt.Sprintf("%s (%s)", detail, strings.Join(parts, " "))
}

// decodeStreamAbort returns an abort payload if this SSE data line is one, or
// nil if it is an ordinary chunk.
func decodeStreamAbort(data string) *streamAbort {
	// Cheap reject before paying for a JSON parse on every chunk of every
	// stream: the marker key must be present in the raw text.
	if !strings.Contains(data, "signet_abort") {
		return nil
	}
	var a streamAbort
	if err := json.Unmarshal([]byte(data), &a); err != nil {
		return nil
	}
	if !a.Aborted {
		return nil
	}
	return &a
}
