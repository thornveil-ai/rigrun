// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package streaming

import (
	"sync/atomic"
	"time"
)

// StreamMetrics tracks streaming performance metrics using atomic operations.
//
// FINISH.md P0-223 — WHY THE PROMPT AND COMPLETION HALVES ARE COUNTED SEPARATELY.
//
// This struct used to carry only TotalTokens, and the Settings -> Usage tab
// wanted an input/output breakdown. Having no measurement, it invented one:
//
//	inputTokens:  Math.round(sessionTokens * 0.64)
//	outputTokens: Math.round(sessionTokens * 0.36)
//
// A fixed 64/36 ratio is not a measurement of anything. It was labelled
// "(estimated)", which is the shape that makes an invention read as a rounded
// truth, and it fed a dollar "saved" figure the user reads as fact.
//
// The split was never hard to get. Every call site of TokensDelivered already
// had both halves in scope as separate variables and was adding them together
// on the way in — P3-360 had already made the cost sites charge the prompt half.
// So the counters are two, the signature takes two, and a caller that does not
// know one of them has to say zero in the source where a reader can see it,
// rather than in a renderer four thousand lines away.
type StreamMetrics struct {
	ActiveStreams atomic.Int64
	TotalStreams  atomic.Int64
	// TotalTokens is the sum of the two counters below. It is kept as its own
	// atomic rather than derived so existing readers are byte-identical.
	TotalTokens           atomic.Int64
	TotalPromptTokens     atomic.Int64
	TotalCompletionTokens atomic.Int64
	TotalErrors           atomic.Int64
	TotalReconnects       atomic.Int64
	TotalCancels          atomic.Int64
	TotalBytes            atomic.Int64
}

// MetricsSnapshot is a point-in-time copy of streaming metrics for serialization.
type MetricsSnapshot struct {
	ActiveStreams int64 `json:"active_streams"`
	TotalStreams  int64 `json:"total_streams"`
	TotalTokens   int64 `json:"total_tokens"`
	// The measured halves of TotalTokens. A consumer that wants the
	// input/output split reads these; there is no ratio to apply and no
	// estimate to make. See the note on StreamMetrics.
	TotalPromptTokens     int64     `json:"total_prompt_tokens"`
	TotalCompletionTokens int64     `json:"total_completion_tokens"`
	TotalErrors           int64     `json:"total_errors"`
	TotalReconnects       int64     `json:"total_reconnects"`
	TotalCancels          int64     `json:"total_cancels"`
	TotalBytes            int64     `json:"total_bytes"`
	Timestamp             time.Time `json:"timestamp"`
}

// NewStreamMetrics creates a new zero-valued StreamMetrics.
func NewStreamMetrics() *StreamMetrics {
	return &StreamMetrics{}
}

// StreamStarted records a new stream opening.
func (m *StreamMetrics) StreamStarted() {
	m.ActiveStreams.Add(1)
	m.TotalStreams.Add(1)
}

// StreamCompleted records a stream completing normally.
func (m *StreamMetrics) StreamCompleted() {
	m.ActiveStreams.Add(-1)
}

// StreamError records a stream error.
func (m *StreamMetrics) StreamError() {
	m.TotalErrors.Add(1)
	m.ActiveStreams.Add(-1)
}

// StreamCancelled records a stream cancellation.
func (m *StreamMetrics) StreamCancelled() {
	m.TotalCancels.Add(1)
	m.ActiveStreams.Add(-1)
}

// TokensDelivered records tokens sent to a client, by direction.
//
// The two arguments are deliberate and are not a convenience. A single-argument
// version is exactly how the Usage tab came to invent its own 64/36 split: the
// halves were in scope at every call site and were added together one line
// before the call. Taking them separately means a caller that genuinely does not
// know one of them writes the zero HERE, where a reader of this package can see
// it, instead of a renderer estimating it later.
func (m *StreamMetrics) TokensDelivered(promptTokens, completionTokens int64) {
	m.TotalPromptTokens.Add(promptTokens)
	m.TotalCompletionTokens.Add(completionTokens)
	m.TotalTokens.Add(promptTokens + completionTokens)
}

// BytesWritten records bytes written to a client.
func (m *StreamMetrics) BytesWritten(count int64) {
	m.TotalBytes.Add(count)
}

// ReconnectAttempt records a client reconnection attempt.
func (m *StreamMetrics) ReconnectAttempt() {
	m.TotalReconnects.Add(1)
}

// Snapshot returns a point-in-time copy of all metrics.
func (m *StreamMetrics) Snapshot() MetricsSnapshot {
	return MetricsSnapshot{
		ActiveStreams:         m.ActiveStreams.Load(),
		TotalStreams:          m.TotalStreams.Load(),
		TotalTokens:           m.TotalTokens.Load(),
		TotalPromptTokens:     m.TotalPromptTokens.Load(),
		TotalCompletionTokens: m.TotalCompletionTokens.Load(),
		TotalErrors:           m.TotalErrors.Load(),
		TotalReconnects:       m.TotalReconnects.Load(),
		TotalCancels:          m.TotalCancels.Load(),
		TotalBytes:            m.TotalBytes.Load(),
		Timestamp:             time.Now(),
	}
}
