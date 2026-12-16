// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package streaming

import (
	"log"
	"net/http"
	"time"
)

// Write-deadline control for streaming responses, in the one package every
// streaming service already imports.
//
// ===========================================================================
// WHY THIS MOVED HERE (P0-212)
// ===========================================================================
// P0-202 built this mechanism inside package server as beginSSEStream /
// extendSSEDeadline, unexported. That was right for the handlers it fixed and
// wrong for everything else: internal/server/sandboxapi and
// internal/server/imagegenapi are separate packages and COULD NOT CALL IT. So
// the two longest-running SSE paths in the tree were not "overlooked", they
// were unreachable from the fix — which is a far more durable kind of gap,
// because no amount of care in package server closes it.
//
// The correction is the mechanism, not a copy of it. package server's
// beginSSEStream and extendSSEDeadline now delegate here, so there is exactly
// one implementation and the census test in package server keeps recognising
// its callers by name.
//
// http.Server.WriteTimeout is an ABSOLUTE deadline measured from the start of
// the request, not an idle timeout. Nothing a handler writes moves it — a
// heartbeat is one more write racing the same clock. A stream that wants to
// outlive it has to reset its own deadline as it goes.

// WriteWindow is how far ahead a live stream pushes its write deadline each
// time it produces something.
//
// Comfortably longer than the 15-second heartbeat interval, so an ordinary gap
// between events never trips it, and short enough that a wedged stream is
// released promptly.
const WriteWindow = 90 * time.Second

// ExtendWriteDeadline pushes this response's write deadline WriteWindow into
// the future. Safe to call on every event.
//
// Returns false when the deadline could not be set — an unwrapped
// ResponseWriter, or a server with no deadline support. That is not fatal: the
// stream still works, it is simply back to being bounded by WriteTimeout, so
// the caller carries on rather than failing the request.
func ExtendWriteDeadline(w http.ResponseWriter) bool {
	rc := http.NewResponseController(w)
	return rc.SetWriteDeadline(time.Now().Add(WriteWindow)) == nil
}

// BeginStream marks the start of a streaming response and takes it off the
// global write deadline. Call once, after the SSE headers are written.
//
// label identifies the stream in logs when deadline control is unavailable, so
// a five-minute truncation gets diagnosed as a transport limit instead of being
// chased through the model layer.
func BeginStream(w http.ResponseWriter, label string) {
	if !ExtendWriteDeadline(w) {
		log.Printf("SSE_DEADLINE_UNAVAILABLE | stream=%s | falling back to the global WriteTimeout; "+
			"streams longer than it will be truncated", label)
	}
}

// SetWriteDeadlineIn pushes this response's write deadline `d` into the future
// and reports whether it could be set.
//
// FINISH.md P1-2684. ExtendWriteDeadline above exists for STREAMS, which reset
// a short window over and over as they produce events. A non-streaming handler
// produces nothing until it is finished, so it has nothing to reset and the
// 90-second window is useless to it -- but it is under the same absolute
// http.Server.WriteTimeout, and it is the path that carries images and the
// path an API client, a script and the mobile app take.
//
// Measured: a two-image request on a cold local model ran 458.881 s. The
// server computed a correct answer, the client received RemoteDisconnected
// with no body, and server.log recorded `200 | 458.881s`. Seven and a half
// minutes of GPU spent and a success in the log.
//
// The caller passes the budget it is about to grant the backend, so the
// transport deadline is DERIVED from the inference deadline instead of being
// a second number that has to be kept in step with it. Raising the global
// WriteTimeout instead would have been the wrong repair: that value exists to
// release wedged connections, and every request in the server would inherit
// the longest one.
func SetWriteDeadlineIn(w http.ResponseWriter, d time.Duration) bool {
	rc := http.NewResponseController(w)
	return rc.SetWriteDeadline(time.Now().Add(d)) == nil
}
