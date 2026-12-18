// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// Write deadlines for streaming responses.
//
// http.Server.WriteTimeout is 300 seconds. It is an ABSOLUTE deadline measured
// from the start of the request, not an idle timeout, so it applies to a
// streaming response exactly as it applies to a short one: five minutes after
// the request began, further writes fail and the stream dies mid-sentence.
//
// The comment on WriteTimeout claimed the 15-second SSE heartbeat kept these
// connections alive. It does not — nothing a handler writes moves an absolute
// deadline, and a heartbeat is just one more write racing the same clock. Any
// agentic run, deep-reasoning turn, or research pipeline that passed five
// minutes was being cut off, which also made the iteration and loop-timeout
// budgets above it meaningless: they described work the transport would never
// allow to finish.
//
// Raising WriteTimeout globally is the wrong fix, and setting it to 0 is worse
// — it would remove the bound from every ordinary request and hand out a slow
// -write DoS. So the default stays, and streaming handlers extend their own
// deadline as they go. A stream that is producing keeps living; a stream that
// stops producing still dies on schedule.

// SSEWriteWindow is how far ahead a live stream pushes its write deadline each
// time it produces something. Comfortably longer than the 15-second heartbeat
// interval, so an ordinary gap between events never trips it, and short enough
// that a wedged stream is released promptly.
// P0-212: the value now lives in internal/streaming, because sandboxapi and
// imagegenapi are separate packages and could not reach an unexported constant
// here. Kept as an alias so the census test and every caller in this package
// read the same way they always did.
const SSEWriteWindow = streaming.WriteWindow

// extendSSEDeadline pushes this response's write deadline SSEWriteWindow into
// the future. Safe to call on every event.
//
// Returns false when the deadline could not be set — an unwrapped
// ResponseWriter, or a server with no deadline support. That is not fatal: the
// stream still works, it is simply back to being bounded by WriteTimeout, so
// the caller carries on rather than failing the request.
func extendSSEDeadline(w http.ResponseWriter) bool {
	return streaming.ExtendWriteDeadline(w)
}

// beginSSEStream marks the start of a streaming response and takes it off the
// global write deadline. Call once, after the SSE headers are written.
//
// label identifies the stream in logs when deadline control is unavailable, so
// a five-minute truncation gets diagnosed as a transport limit instead of
// being chased through the model layer.
func beginSSEStream(w http.ResponseWriter, label string) {
	streaming.BeginStream(w, label)
}
