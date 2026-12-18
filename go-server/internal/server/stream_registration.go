// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"log"
	"net/http"
	"sync"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// P1-8 — nothing registered a stream.
//
// streaming.StreamRegistry was constructed in cmd/serve, StartCleanup was
// called on it, and Server.Stop drained it on shutdown. Every outward sign of
// a working subsystem was present. Register, Cancel, CancelAllForUser,
// MarkComplete, MarkError, Touch and ActiveForUser had, between them, zero
// callers outside the registry's own tests — so the map was empty for the
// life of the process. The cleanup goroutine woke every 30 seconds and swept
// nothing, which is the most convincing disguise available: a log line, a
// live goroutine, and no effect.
//
// Concretely, none of the three advertised behaviours existed:
//
//   - Per-user concurrency cap: Register enforces it and was never called, so
//     a client could open unlimited concurrent streams.
//   - Cancellation: Cancel needs a registered entry and a CancelFunc. Neither
//     existed, and there was no endpoint to call it from, so an in-flight
//     generation could not be stopped except by dropping the socket.
//   - Idle reaping: cleanupExpired ranged over the empty map.
//
// This file supplies the registration. handleStreamingCompletion calls
// beginStream before it writes a single byte, which is what lets a refusal be
// an HTTP 429 rather than an error event on a stream that already returned 200.

// activeStream is one registered, in-flight stream. A nil *activeStream is
// valid and inert: it is what beginStream returns when no registry is
// configured, and every method below tolerates it so the streaming path needs
// no nil checks of its own.
type activeStream struct {
	reg *streaming.StreamRegistry
	id  string

	mu   sync.Mutex
	done bool
}

// beginStream registers the stream and returns a request whose context is
// cancelled when the stream is cancelled — by the owner through
// DELETE /v1/streams/{id}, by the idle reaper, or at shutdown.
//
// It returns ok=false when the per-user cap refuses the stream, having already
// written 429. The caller must return immediately.
//
// The returned request replaces r for the remainder of the handler. Rebinding
// the context on the *request* rather than threading a ctx parameter is
// deliberate: handleStreamingCompletion delegates to handleResearchMode and
// handleAgenticToolStream, which take r and read r.Context() themselves. A
// separate ctx variable would have left those two paths uncancellable.
func (s *Server) beginStream(w http.ResponseWriter, r *http.Request, streamID string) (*http.Request, *activeStream, bool) {
	s.mu.RLock()
	reg := s.streamRegistry
	s.mu.RUnlock()

	if reg == nil {
		// No registry configured. cmd/serve — the production entry point —
		// always supplies one; this is the posture of a Server built directly
		// by a test or an embedder. There is deliberately no lazily created
		// fallback registry: a cap invented here would differ from the
		// operator's configured one, and two different limits is worse than
		// one visible limit.
		return r, nil, true
	}

	userID := getUserIDFromContext(r)
	ctx, cancel := context.WithCancel(r.Context())

	if _, err := reg.Register(streamID, userID, nil, cancel); err != nil {
		cancel()
		log.Printf("STREAM_REFUSED | user=%s active=%d max=%d id=%s",
			sanitizeLogValue(userID), reg.ActiveForUser(userID), reg.MaxPerUser(), streamID)
		w.Header().Set("X-Stream-Max-Concurrent", itoa(reg.MaxPerUser()))
		s.writeProblem(w, problemTooManyStreams(reg.MaxPerUser()))
		return r, nil, false
	}

	// The client needs the id to cancel the stream, and it needs it before the
	// first chunk arrives — a header, not an event.
	w.Header().Set("X-Stream-Id", streamID)

	live := &activeStream{reg: reg, id: streamID}
	// Carried on the context so the branch handlers — reached as (w, r, req)
	// and unable to take another parameter without changing their signatures —
	// can keep their stream from being reaped. See touchStream.
	ctx = context.WithValue(ctx, activeStreamKey{}, live)

	return r.WithContext(ctx), live, true
}

// activeStreamKey carries the registered stream on the request context.
type activeStreamKey struct{}

// touchStream records activity for the stream this request belongs to.
//
// It exists for handleResearchMode and handleAgenticToolStream. Both are
// registered by beginStream — so both are capped and cancellable — and both
// can legitimately go quiet for long stretches while a pipeline runs.
// Registering them without a touch would hand the idle reaper a live research
// run to cancel at the 120-second mark: a regression introduced by fixing
// P1-8 rather than part of the fix. Both already emit a heartbeat every 15s,
// and that heartbeat is the honest liveness signal, so that is where this is
// called from.
//
// Safe on a request with no registered stream: it does nothing.
func touchStream(r *http.Request) {
	if r == nil {
		return
	}
	if live, ok := r.Context().Value(activeStreamKey{}).(*activeStream); ok {
		live.touch()
	}
}

// touch records activity so the idle reaper does not cancel a stream that is
// producing tokens. Without this the reaper would cancel any generation whose
// first token took longer than the idle timeout.
func (a *activeStream) touch() {
	if a == nil {
		return
	}
	a.reg.Touch(a.id)
}

// finish deregisters the stream as completed. Safe to call more than once, so
// it can be deferred and also called explicitly.
func (a *activeStream) finish() {
	if a == nil || !a.claim() {
		return
	}
	a.reg.MarkComplete(a.id)
}

// fail deregisters the stream as errored, which is what separates an upstream
// failure from a clean completion in the metrics.
func (a *activeStream) fail() {
	if a == nil || !a.claim() {
		return
	}
	a.reg.MarkError(a.id)
}

// claim returns true exactly once, for the first of finish/fail to run.
func (a *activeStream) claim() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.done {
		return false
	}
	a.done = true
	return true
}

// problemTooManyStreams is the refusal a client sees when it holds the maximum
// number of concurrent streams.
//
// FINISH.md P0-2701. THE DETAIL REACHES THE USER VERBATIM: lib/api.ts's
// joinProblem puts Title and Detail straight into the sentence the renderer
// shows. It used to read
//
//	"You already have 3 concurrent streams open, which is the configured
//	 maximum. Cancel one with DELETE /v1/streams/{id}, or raise the limit
//	 with RIGRUN_MAX_CONCURRENT_STREAMS (see [streaming] in
//	 config.example.toml)."
//
// -- an HTTP verb and path to issue by hand, an environment variable to set,
// and a config file to go and read: three errands, handed to a person who is
// looking at a chat window. That is the family P0-1624 forbids, and the
// homework gate could not see it for two independent reasons the row records
// (the sentence is ASSEMBLED from separate literals, and neither "cancel" nor
// "see" is in its imperative vocabulary).
//
// What replaces it says the same fact without the errands: the user already
// has a control for this -- the stop button on a response that is running --
// and that is what the sentence names.
//
// THE OPERAND MOVES TO AN EXTENSION, it is not deleted. An API client that
// wants to act on the limit reads `max_concurrent_streams` off the problem
// document, which is where RFC 7807 puts machine-readable operands and where
// P0-341 already puts this product's. The environment variable that raises the
// limit stays documented in config.example.toml, which is a document an
// operator reads deliberately -- not a sentence pushed at a user mid-chat.
func problemTooManyStreams(maxPerUser int) *ProblemDetails {
	return (&httputil.ProblemDetails{
		Type:   "urn:rigrun:error:streaming:too_many_concurrent",
		Title:  "Too Many Concurrent Streams",
		Status: http.StatusTooManyRequests,
		// P0-307: ONE sentence, in internal/streaming, because imagegenapi
		// enforces the same cap and cannot import this package.
		Detail: streaming.TooManyConcurrentDetail(maxPerUser),
	}).With("max_concurrent_streams", maxPerUser)
}

// itoa avoids pulling strconv in for two call sites.
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
