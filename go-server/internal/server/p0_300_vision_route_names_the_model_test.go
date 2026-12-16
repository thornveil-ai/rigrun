// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-300 — AN ANSWER NAMES THE MODEL THAT PRODUCED IT
// ---------------------------------------------------------------------------
//
// The defect was that the BACKEND switch and the MODEL-NAME switch were two
// different conditions written to look like one. The backend moved to the
// vision server whenever one was configured; the name moved only for a virtual
// model. So an explicitly-chosen model's request went to the vision backend
// under that model's name.
//
// These tests drive the real executeLocalRequest and record which backend was
// called and with what name, so they measure the thing that was wrong rather
// than the helper that now decides it.
// ---------------------------------------------------------------------------

// recordingBackend answers anything and remembers the model it was asked for.
type recordingBackend struct {
	*backend.MockBackend
	name string

	mu     sync.Mutex
	models []string
}

func newRecordingBackend(name, defaultModel string) *recordingBackend {
	r := &recordingBackend{MockBackend: backend.NewMockBackend(), name: name}
	r.DefaultModel = defaultModel
	r.GetDefaultModelFunc = func() string { return defaultModel }
	r.ChatWithOptionsFunc = func(ctx context.Context, model string, messages []llm.Message, opts *llm.Options) (*llm.ChatResponse, error) {
		r.mu.Lock()
		r.models = append(r.models, model)
		r.mu.Unlock()
		return &llm.ChatResponse{Message: llm.Message{Role: "assistant", Content: "ok"}}, nil
	}
	return r
}

func (r *recordingBackend) calls() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.models...)
}

// visionRig builds a server with a main backend and a separate vision backend,
// which is the only configuration in which P0-300 can occur.
func visionRig(t *testing.T) (*Server, *recordingBackend, *recordingBackend) {
	t.Helper()
	srv := NewServer(0)
	main := newRecordingBackend("main", "qwen3:8b")
	vision := newRecordingBackend("vision", "gemma3:4b")
	srv.backend = main
	srv.visionBackend = vision
	srv.visionModel = "gemma3:4b"
	return srv, main, vision
}

// TestP0300ImagesGoToTheBackendThatMatchesTheName is the row, driven end to end
// through executeLocalRequest.
func TestP0300ImagesGoToTheBackendThatMatchesTheName(t *testing.T) {
	cases := []struct {
		name string

		requested  string
		wantServer string // "main" or "vision"
		wantModel  string
		why        string
	}{
		{
			name:       "auto routes to the vision backend AS the vision model",
			requested:  "auto",
			wantServer: "vision",
			wantModel:  "gemma3:4b",
			why:        "the user asked the router to choose, so the vision model IS the choice",
		},
		{
			name:       "an explicitly chosen model keeps ITS backend",
			requested:  "qwen3:8b",
			wantServer: "main",
			wantModel:  "qwen3:8b",
			why:        "THE ROW. this went to the vision backend under the name qwen3:8b",
		},
		{
			name:       "an explicit pick of the vision model reaches the vision backend",
			requested:  "gemma3:4b",
			wantServer: "vision",
			wantModel:  "gemma3:4b",
			why:        "the name and the server that serves it must not be separated either",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, main, vision := visionRig(t)

			req := ChatCompletionRequest{
				Model:          tc.requested,
				Messages:       []ChatMessage{{Role: "user", Content: "what is in this picture"}},
				resolvedImages: []ResolvedImage{{Base64Data: "aGk="}},
			}
			if _, err := srv.executeLocalRequest(context.Background(), req); err != nil {
				t.Fatalf("COULD NOT CHECK: executeLocalRequest: %v", err)
			}

			mainCalls, visionCalls := main.calls(), vision.calls()
			if len(mainCalls)+len(visionCalls) != 1 {
				t.Fatalf("COULD NOT CHECK: expected exactly one backend call, got main=%v vision=%v", mainCalls, visionCalls)
			}

			gotServer, gotModel := "main", ""
			if len(visionCalls) == 1 {
				gotServer, gotModel = "vision", visionCalls[0]
			} else {
				gotModel = mainCalls[0]
			}

			if gotServer != tc.wantServer {
				t.Errorf("images for %q went to the %s backend, want %s — %s",
					tc.requested, gotServer, tc.wantServer, tc.why)
			}
			if gotModel != tc.wantModel {
				t.Errorf("the backend was asked for model %q, want %q — %s",
					gotModel, tc.wantModel, tc.why)
			}
		})
	}
}

// TestP0300TextRequestsAreUnaffected. The vision route must not fire without
// images, or every request would go to the vision server.
func TestP0300TextRequestsAreUnaffected(t *testing.T) {
	srv, main, vision := visionRig(t)

	req := ChatCompletionRequest{
		Model:    "auto",
		Messages: []ChatMessage{{Role: "user", Content: "hello"}},
	}
	if _, err := srv.executeLocalRequest(context.Background(), req); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	if got := vision.calls(); len(got) != 0 {
		t.Errorf("a request with no images reached the vision backend: %v", got)
	}
	if got := main.calls(); len(got) != 1 || got[0] != "qwen3:8b" {
		t.Errorf("main backend calls = %v, want exactly [qwen3:8b]", got)
	}
}

// TestP0300TheRefusalIsNoLongerSwitchedOffByAConfiguredVisionBackend is the
// user-visible half.
//
// refuseImagesModelCannotSee returned false for EVERY model whenever a vision
// backend existed, on the assumption that images always went there as the
// vision model. That assumption held only for a virtual name — so with a
// vision backend configured, an explicitly-chosen text-only model was handed
// images and nothing objected.
func TestP0300TheRefusalIsNoLongerSwitchedOffByAConfiguredVisionBackend(t *testing.T) {
	srv, _, _ := visionRig(t)
	oneImage := []ResolvedImage{{}}

	cases := []struct {
		model      string
		wantRefuse bool
		why        string
	}{
		{"gemma4:e2b", true, "known text-only AND explicitly chosen: it will not be re-routed, so it must be refused"},
		{"llama3.2:3b", true, "known text-only, explicitly chosen"},
		{"auto", false, "virtual: this really does go to the vision backend as the vision model"},
		{"gemma3:4b", false, "the vision model itself"},
		{"llava:13b", false, "vision-capable, explicitly chosen — their choice stands"},
		{"nobody-catalogued-this:7b", false, "UNKNOWN is not a refusal"},
	}

	for _, tc := range cases {
		t.Run(tc.model, func(t *testing.T) {
			rec := httptest.NewRecorder()
			got := srv.refuseImagesModelCannotSee(rec, oneImage, tc.model)
			if got != tc.wantRefuse {
				t.Errorf("model %q with a vision backend configured: refused=%v, want %v — %s\nbody: %s",
					tc.model, got, tc.wantRefuse, tc.why, rec.Body.String())
			}
			if got && !strings.Contains(rec.Body.String(), tc.model) {
				t.Errorf("the refusal does not name the model it refused: %s", rec.Body.String())
			}
		})
	}
}

// TestP0300VisionRouteNeverReturnsABackendWithoutItsName is the invariant the
// whole row reduces to, asserted on the decision itself: routed is never true
// with a backend but no resolved name, and never false having changed the name.
func TestP0300VisionRouteNeverReturnsABackendWithoutItsName(t *testing.T) {
	srv, _, vision := visionRig(t)

	for _, model := range []string{"", "auto", "auto-think-deep", "local", "qwen3:8b", "gemma3:4b", "gemma4:e2b", "llava:13b"} {
		be, resolved, routed := srv.visionRouteFor(model)
		switch {
		case routed:
			if be == nil {
				t.Errorf("%q: routed with a nil backend", model)
			}
			if be != backend.FullBackend(vision) {
				t.Errorf("%q: routed somewhere that is not the vision backend", model)
			}
			if resolved != srv.visionModel {
				t.Errorf("%q: routed to the vision backend as %q, not %q — this is the defect", model, resolved, srv.visionModel)
			}
		default:
			if be != nil {
				t.Errorf("%q: not routed, but a backend was returned", model)
			}
			if resolved != model {
				t.Errorf("%q: not routed, but the name changed to %q", model, resolved)
			}
		}
	}

	// With no vision backend configured nothing is ever routed.
	bare := NewServer(0)
	if bare.visionBackend != nil {
		t.Fatalf("INSTRUMENT BROKEN: NewServer came with a vision backend")
	}
	for _, model := range []string{"", "auto", "qwen3:8b"} {
		if _, resolved, routed := bare.visionRouteFor(model); routed || resolved != model {
			t.Errorf("%q: routed=%v resolved=%q with no vision backend configured", model, routed, resolved)
		}
	}
}
