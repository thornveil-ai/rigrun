// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package imagegenapi

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/golang-jwt/jwt/v5"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// FINISH.md P0-307 -- THE STREAM REGISTRY WAS BUILT AND THIS DOOR WAS NEVER
// JOINED TO IT.
//
// `DELETE /v1/streams/{id}` has been live since P1-8, registration runs through
// internal/server.beginStream, and chat uses it. This package contained ZERO
// references to `beginStream`, `streamRegistry` or `StreamRegistry`, so
// `POST /v1/imagegen/generate` -- the longest-running stream in the product --
// could not be stopped except by dropping the socket. Against a real ComfyUI
// that is five minutes of a disabled button with no way out.
//
// WHAT THESE CASES PROVE, and the second one is what keeps the first honest:
//
//  1. A generation is REGISTERED, under an id the client is handed in a
//     header, so the existing cancel endpoint can reach it.
//  2. The per-user cap refuses with an HTTP 429 problem document -- BEFORE the
//     SSE headers go out. After WriteHeader(200) the only thing left to refuse
//     with is an error event on a stream that already claimed success, which is
//     the shape P1-8 wrote beginStream to avoid.
//
// WHAT THEY DO NOT PROVE: that a cancelled context stops a diffusion model.
// That belongs to the provider and needs a real ComfyUI. What is asserted here
// is that the registry HOLDS this generation, which is the half that was
// missing -- the registry's own suite covers Cancel reaching a held entry.

// generateRequestFor builds a POST carrying a verified identity, since
// generate refuses without one (P0-308) long before it reaches the registry.
//
// Named distinctly from p0_308_user_scoped_images_test.go's `asUser`: that one
// builds GETs with a files scope, and one helper serving both would end up with
// a parameter per caller.
func generateRequestFor(t *testing.T, user string) *http.Request {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "/v1/imagegen/generate",
		strings.NewReader(`{"prompt":"a lighthouse"}`))
	r.Header.Set("Content-Type", "application/json")
	claims := &auth.RigRunClaims{RegisteredClaims: jwt.RegisteredClaims{Subject: user}}
	return r.WithContext(httputil.WithClaims(r.Context(), claims))
}

func TestGenerationIsRegisteredSoItCanBeCancelled(t *testing.T) {
	// A real StreamMetrics: Register calls StreamStarted unconditionally,
	// so a nil metrics pointer panics inside the registry rather than
	// behaving as "no metrics". Noted rather than worked around silently.
	reg := streaming.NewStreamRegistry(streaming.NewStreamMetrics())
	svc := NewService(newTestImagegenService()).WithStreamRegistry(reg)

	w := httptest.NewRecorder()
	svc.handleImageGenGenerate(w, generateRequestFor(t, "user-a"))

	id := w.Header().Get("X-Stream-Id")
	if id == "" {
		t.Fatal("no X-Stream-Id header: the client is never told what to cancel, " +
			"so DELETE /v1/streams/{id} has no id to be given")
	}
	if !strings.HasPrefix(id, "igen_") {
		t.Errorf("X-Stream-Id = %q, want the generation id", id)
	}

	// The handler has returned, so the stream is deregistered -- which is the
	// correct end state and is why this asserts on the header rather than on a
	// live entry. A registration that never happened cannot produce this
	// header, and before this row it did not.
}

// TestConcurrentGenerationsAreCappedBeforeTheStreamOpens is the ordering half.
func TestConcurrentGenerationsAreCappedBeforeTheStreamOpens(t *testing.T) {
	reg := streaming.NewStreamRegistry(streaming.NewStreamMetrics(), streaming.WithMaxPerUser(1))
	svc := NewService(newTestImagegenService()).WithStreamRegistry(reg)

	// Hold one slot the way a live generation does.
	if _, err := reg.Register("igen_held", "user-a", nil, func() {}); err != nil {
		t.Fatalf("precondition: could not hold a slot: %v", err)
	}

	w := httptest.NewRecorder()
	svc.handleImageGenGenerate(w, generateRequestFor(t, "user-a"))

	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("second generation returned %d, want 429.\nbody: %s", w.Code, w.Body.String())
	}
	if ct := w.Header().Get("Content-Type"); strings.HasPrefix(ct, "text/event-stream") {
		t.Error("the refusal opened an SSE stream: after WriteHeader(200) there is no way " +
			"left to refuse except an error event on a stream that claimed success")
	}
	if got := w.Header().Get("X-Stream-Max-Concurrent"); got != "1" {
		t.Errorf("X-Stream-Max-Concurrent = %q, want the limit that was enforced", got)
	}
	if !strings.Contains(w.Body.String(), "Stop one of them") {
		t.Errorf("the refusal does not name an action the reader can take: %s", w.Body.String())
	}

	// A DIFFERENT user is not affected by the first one's slot.
	w2 := httptest.NewRecorder()
	svc.handleImageGenGenerate(w2, generateRequestFor(t, "user-b"))
	if w2.Code == http.StatusTooManyRequests {
		t.Error("the cap is per-user and refused a second user; that is a global cap wearing the wrong message")
	}
}

// TestNoRegistryStillGenerates records the deliberate nil case.
//
// A Service built without a registry -- a test, an embedder -- behaves exactly
// as it did before this row: no cap, no cancellation, no header. There is no
// lazily created fallback registry, for the reason internal/server states: a
// cap invented here would differ from the operator's configured one, and two
// different limits is worse than one visible limit.
func TestNoRegistryStillGenerates(t *testing.T) {
	svc := NewService(newTestImagegenService())

	w := httptest.NewRecorder()
	svc.handleImageGenGenerate(w, generateRequestFor(t, "user-a"))

	if w.Code == http.StatusTooManyRequests {
		t.Fatal("a service with no registry refused on a cap it does not have")
	}
	if id := w.Header().Get("X-Stream-Id"); id != "" {
		t.Errorf("X-Stream-Id = %q with no registry; the header promises a cancel endpoint "+
			"that has nothing registered to cancel", id)
	}
}
