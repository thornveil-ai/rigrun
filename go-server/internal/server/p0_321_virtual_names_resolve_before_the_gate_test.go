// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/tools"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-321 — A ROUTING HINT IS NOT AN EXEMPTION
// ---------------------------------------------------------------------------
//
// refuseImagesModelCannotSee asked its question of the REQUESTED name, and
// exempted "auto"/"local"/"" on the reasoning that "the router picks one
// further down". The router does. Nobody asks again. Measured on this branch
// before the fix, with no vision backend and llama3.2:3b as the backend
// default:
//
//	refuseImagesModelCannotSee(images=1, model="auto") = false
//	backend default = "llama3.2:3b"    (llm.VisionSupport: known, TEXT-ONLY)
//	status = 200
//
// So the picture was dropped and the model answered about nothing.
//
// The row said streaming needed restructuring because headers are already
// sent. That premise is refuted below by SOURCE POSITION, not by opinion:
// the gate is called 237 lines above sw.WriteHeaders() on that path, and the
// resolution it needs is the same GetDefaultModel() call all three paths make.
// Resolving inside the gate fixes all three at the one call site they share.
// ---------------------------------------------------------------------------

// visionGateRig builds a server with a main backend and NO vision backend,
// which is the configuration the row is about: nothing to route images to, so
// whatever "auto" resolves to is what reads them.
func visionGateRig(t *testing.T, mainDefault string) *Server {
	t.Helper()
	srv := NewServer(0)
	srv.backend = newRecordingBackend("main", mainDefault)
	return srv
}

// TestP0321VirtualNameIsResolvedNotExempted is the row.
func TestP0321VirtualNameIsResolvedNotExempted(t *testing.T) {
	cases := []struct {
		name string

		requested   string
		mainDefault string
		noBackend   bool
		withVision  bool

		wantRefused bool
		wantInDetai []string
		why         string
	}{
		{
			name:        "THE ROW: auto resolving to a text-only model is refused",
			requested:   "auto",
			mainDefault: "llama3.2:3b",
			wantRefused: true,
			wantInDetai: []string{"auto", "llama3.2:3b", "no vision capability"},
			why:         "measured at 200-and-dropped before the fix",
		},
		{
			name:        "auto-think-deep is the same hint and gets the same answer",
			requested:   "auto-think-deep",
			mainDefault: "llama3.2:3b",
			wantRefused: true,
			wantInDetai: []string{"auto-think-deep", "llama3.2:3b"},
			why:         "isVirtualModelName matches the auto-* family by prefix; the gate must too",
		},
		{
			name:        "local resolving to a VISION-capable model is allowed",
			requested:   "local",
			mainDefault: "gemma3:4b",
			wantRefused: false,
			why:         "resolving is not refusing: the default can read images, so the images go",
		},
		{
			name:        "auto resolving to a model the table has never heard of is allowed",
			requested:   "auto",
			mainDefault: "some-unlisted-model:9b",
			wantRefused: false,
			why:         "P0-280's deliberate unknown-is-allowed rule, preserved through the resolution",
		},
		{
			name:        "auto with NO local backend is allowed, because nothing resolved",
			requested:   "auto",
			noBackend:   true,
			wantRefused: false,
			why:         "an absence of a backend is an absence of knowledge, not a text-only verdict",
		},
		{
			name:        "auto with a vision backend configured is allowed, unchanged",
			requested:   "auto",
			mainDefault: "llama3.2:3b",
			withVision:  true,
			wantRefused: false,
			why:         "visionRouteFor answers first: the images go to the vision model (P0-300)",
		},
		{
			name:        "an EXPLICIT text-only model is still refused, unchanged",
			requested:   "llama3.2:3b",
			mainDefault: "gemma3:4b",
			wantRefused: true,
			wantInDetai: []string{"llama3.2:3b", "no vision capability"},
			why:         "P0-280's behaviour must survive P0-321",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var srv *Server
			if tc.noBackend {
				// FINISH.md P0-2765. THIS CASE HAD NO "NO BACKEND" IN IT.
				//
				// It was `srv = NewServer(0)`, and NewServer(0) builds a backend
				// whose GetDefaultModel() is `gemma4:e4b`. So resolveVirtualModel
				// returned a model, the `resolved == ""` branch this case exists to
				// exercise was never reached, and the case was green because
				// gemma4:e4b was (wrongly) in the vision table. Correcting that
				// table is what made the vacuous pass visible -- wave 60's family,
				// found the way the others were: by changing something else.
				srv = NewServer(0)
				srv.mu.Lock()
				srv.backend = nil
				srv.mu.Unlock()
				if srv.resolveVirtualModel() != "" {
					t.Fatalf("INSTRUMENT BROKEN: this case needs nothing to resolve against, and %q resolved", srv.resolveVirtualModel())
				}
			} else {
				srv = visionGateRig(t, tc.mainDefault)
			}
			if tc.withVision {
				srv.visionBackend = newRecordingBackend("vision", "gemma3:4b")
				srv.visionModel = "gemma3:4b"
			}

			rec := httptest.NewRecorder()
			got := srv.refuseImagesModelCannotSee(rec, []ResolvedImage{{Base64Data: "aGk="}}, tc.requested)

			if got != tc.wantRefused {
				t.Fatalf("refuseImagesModelCannotSee(model=%q, default=%q) = %v, want %v\nwhy: %s\nstatus=%d body=%s",
					tc.requested, tc.mainDefault, got, tc.wantRefused, tc.why, rec.Code, rec.Body.String())
			}
			if !tc.wantRefused {
				if rec.Code != http.StatusOK || rec.Body.Len() != 0 {
					t.Fatalf("allowed, but something was written: status=%d body=%s", rec.Code, rec.Body.String())
				}
				return
			}

			if rec.Code != http.StatusBadRequest {
				t.Fatalf("refused with status %d, want 400\nbody: %s", rec.Code, rec.Body.String())
			}
			var pd struct {
				Type   string `json:"type"`
				Detail string `json:"detail"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &pd); err != nil {
				t.Fatalf("COULD NOT CHECK: refusal body is not a problem document: %v\nbody: %s", err, rec.Body.String())
			}
			if pd.Type != "urn:rigrun:error:vision:model_cannot_see" {
				t.Errorf("refusal URN = %q, want urn:rigrun:error:vision:model_cannot_see "+
					"(a NEW urn would be an error no shipped client renders)", pd.Type)
			}
			for _, want := range tc.wantInDetai {
				if !strings.Contains(pd.Detail, want) {
					t.Errorf("refusal detail does not name %q — the user chose %q and cannot act on an "+
						"error about a model they never typed.\ndetail: %s", want, tc.requested, pd.Detail)
				}
			}
		})
	}
}

// TestP0321RefusalForAVirtualNameOffersAnInAppChoice checks the copy rule the
// push doctrine states: an honest error is the floor, and an error that hands
// over a homework assignment is not done. Settings -> Backend is an in-app
// destination and is allowed; a terminal command or a URL is not.
func TestP0321RefusalForAVirtualNameOffersAnInAppChoice(t *testing.T) {
	srv := visionGateRig(t, "llama3.2:3b")
	rec := httptest.NewRecorder()
	if !srv.refuseImagesModelCannotSee(rec, []ResolvedImage{{Base64Data: "aGk="}}, "auto") {
		t.Fatalf("COULD NOT CHECK: the gate allowed the request this test is about")
	}
	detail := rec.Body.String()
	if !strings.Contains(detail, "Settings") {
		t.Errorf("the refusal names no in-app destination, so the user is told what is wrong and "+
			"nothing about what to do: %s", detail)
	}
	for _, homework := range []string{"http://", "https://", "ollama pull", "ollama run", "terminal", "command line"} {
		if strings.Contains(strings.ToLower(detail), strings.ToLower(homework)) {
			t.Errorf("the refusal sends the user outside the app (%q): %s", homework, detail)
		}
	}
}

// ---------------------------------------------------------------------------
// The compromise, gated against what it assumes (the P3-361 shape).
//
// Resolving inside the gate is only correct while the gate resolves a virtual
// name to the SAME thing the execution paths do. All four sites call
// GetDefaultModel() on the local backend today. The day one of them starts
// resolving differently -- a per-conversation default, a policy pick, a
// capability-aware chooser -- this gate silently begins answering about a model
// that is not the one that runs, which is the defect the row was filed for,
// re-entering through the fix.
//
// So it is pinned by reading the other sites' source. An extractor that cannot
// read its subject exits "could not check", never clean (WAVES.md, three exit
// codes).
// ---------------------------------------------------------------------------

func TestP0321EveryPathResolvesAVirtualNameTheSameWay(t *testing.T) {
	sites := []struct {
		file   string
		anchor string // the line that begins the resolution
		what   string
	}{
		{"server.go", "case isVirtualModelName(resolvedModel):", "non-streaming chat"},
		{"server.go", "case isVirtualModelName(streamResolvedModel):", "streaming chat"},
		{"agentic_handlers.go", "case isVirtualModelName(model):", "agentic tool stream"},
		{"vision_policy.go", "func (s *Server) resolveVirtualModel() string {", "the gate itself"},
	}

	for _, site := range sites {
		src, err := os.ReadFile(site.file)
		if err != nil {
			t.Fatalf("COULD NOT CHECK: cannot read %s: %v", site.file, err)
		}
		idx := strings.Index(string(src), site.anchor)
		if idx < 0 {
			t.Fatalf("COULD NOT CHECK: %s (%s) no longer contains %q. The extractor cannot see its "+
				"subject; do not read this as a pass.", site.file, site.what, site.anchor)
		}
		window := string(src)[idx:min(idx+400, len(src))]
		if !strings.Contains(window, "GetDefaultModel()") {
			t.Errorf("%s (%s) resolves a virtual model name WITHOUT GetDefaultModel().\n"+
				"refuseImagesModelCannotSee decides whether a user's image is dropped by resolving the "+
				"hint with GetDefaultModel(); a path that resolves it differently makes that verdict "+
				"about a model that does not run.\nwindow:\n%s", site.file, site.what, window)
		}
	}
}

// TestP0321StreamingGateRunsBeforeTheHeaders is the refutation of the row's
// "impossible on streaming" clause, stated as a measurement rather than a
// claim. If the call ever moves below WriteHeaders, the fix silently stops
// being able to refuse and starts being able only to log.
func TestP0321StreamingGateRunsBeforeTheHeaders(t *testing.T) {
	src, err := os.ReadFile("server.go")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: cannot read server.go: %v", err)
	}
	lines := strings.Split(string(src), "\n")
	gate, headers := -1, -1
	for i, l := range lines {
		if gate < 0 && strings.Contains(l, "STREAM_IMAGE_RESOLVE") {
			gate = i
		}
		if gate >= 0 && headers < 0 && strings.Contains(l, "sw.WriteHeaders()") {
			headers = i
		}
	}
	if gate < 0 || headers < 0 {
		t.Fatalf("COULD NOT CHECK: could not locate the streaming image gate (%d) and sw.WriteHeaders (%d)", gate, headers)
	}
	if headers <= gate {
		t.Fatalf("sw.WriteHeaders() (line %d) is at or above the streaming image gate (line %d): "+
			"the refusal can no longer be written and the row's premise has become true", headers+1, gate+1)
	}
	t.Logf("MEASURED: streaming image gate at line %d, sw.WriteHeaders() at line %d — %d lines of headroom. "+
		"The row's 'headers are already sent' does not hold at the point the gate runs.",
		gate+1, headers+1, headers-gate)
}

// ---------------------------------------------------------------------------
// The row's second half: agentic never took the vision route at all.
// ---------------------------------------------------------------------------

// onePixelPNGBase64 is a valid 1x1 RGBA PNG.
const onePixelPNGBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

// TestP0321AgenticTakesTheVisionRoute drives the real POST /v1/chat/completions
// with tools_enabled and an attached PNG, against a server with a vision
// backend configured. Before the fix the log showed the main default carrying
// the image; after it, AGENTIC_VISION_ROUTE names the vision model.
func TestP0321AgenticTakesTheVisionRoute(t *testing.T) {
	// injectAttachedFiles DECODES the file before it will treat it as an
	// image, so a plausible-looking header is not enough: a truncated one
	// produces "failed to decode image" and the request silently proceeds as a
	// text turn, which is a passing-looking test measuring nothing.
	png, decErr := base64.StdEncoding.DecodeString(onePixelPNGBase64)
	if decErr != nil {
		t.Fatalf("COULD NOT CHECK: fixture PNG does not decode: %v", decErr)
	}
	srv := newServerWithSeededFile(t, "shot.png", "image/png", string(png))
	srv.backend = newRecordingBackend("main", "qwen3:8b")
	srv.visionBackend = newRecordingBackend("vision", "gemma3:4b")
	srv.visionModel = "gemma3:4b"

	registry := tools.NewRegistry()
	srv.toolRegistry = registry
	srv.toolExecutor = tools.NewExecutor(registry)

	logs := captureServerLog(t)

	body := map[string]any{
		"model":         "auto",
		"stream":        true,
		"tools_enabled": true,
		"file_ids":      []string{"file_seeded"},
		"messages": []map[string]string{
			{"role": "user", "content": "what is in this picture"},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)

	out := logs.String()
	if !strings.Contains(out, "AGENTIC_IMAGE_RESOLVE") {
		t.Fatalf("COULD NOT CHECK: the attachment never reached the agentic path as an image.\n"+
			"status=%d\nlog:\n%s", w.Code, out)
	}
	if !strings.Contains(out, "AGENTIC_VISION_ROUTE") {
		t.Fatalf("the agentic path did not take the vision route: the image went to the MAIN backend.\n"+
			"status=%d\nlog:\n%s", w.Code, out)
	}
	if !strings.Contains(out, "AGENTIC_VISION_ROUTE | images=1 model=gemma3:4b") {
		t.Errorf("the vision route did not carry the vision MODEL NAME (P0-300: a backend and a name "+
			"together or neither)\nlog:\n%s", out)
	}
	// And the model the rest of the turn uses is the vision model, not the
	// main backend's default. This is the assertion that fails when the route
	// block is reverted: AGENTIC_TOOLS then reports model=qwen3:8b.
	if !strings.Contains(out, "model=gemma3:4b") || strings.Contains(out, "AGENTIC_TOOLS | count=0 tools=[] model=qwen3:8b") {
		t.Errorf("the turn continued under the main default rather than the vision model\nlog:\n%s", out)
	}
}

// TestP0321ImagesPinTheModelOnTheStreamingPath is the one genuinely
// post-header part of the row, and the only place a second check was needed.
//
// The gate approves a model before a byte is written. MODEL_UPGRADE,
// SGLANG_ROUTE and speculative drafting all run AFTER sw.WriteHeaders(), all
// key off isAutoModel, and none of them knows anything about vision -- so any
// of them can replace the approved model with a text-only one at a point where
// the refusal is no longer writable. A request carrying images therefore stops
// being an "auto" request once its name has been resolved.
func TestP0321ImagesPinTheModelOnTheStreamingPath(t *testing.T) {
	png, decErr := base64.StdEncoding.DecodeString(onePixelPNGBase64)
	if decErr != nil {
		t.Fatalf("COULD NOT CHECK: fixture PNG does not decode: %v", decErr)
	}
	srv := newServerWithSeededFile(t, "shot.png", "image/png", string(png))
	// gemma3:4b so the gate ALLOWS the turn -- the pin is about what happens
	// after an allowed turn, not about a refused one.
	srv.backend = newRecordingBackend("main", "gemma3:4b")

	logs := captureServerLog(t)

	body := map[string]any{
		"model":    "auto",
		"stream":   true,
		"file_ids": []string{"file_seeded"},
		"messages": []map[string]string{
			{"role": "user", "content": "what is in this picture"},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)

	out := logs.String()
	if !strings.Contains(out, "STREAM_IMAGE_RESOLVE") {
		t.Fatalf("COULD NOT CHECK: the attachment never reached the streaming path as an image. status=%d log:\n%s", w.Code, out)
	}
	if !strings.Contains(out, "IMAGE_MODEL_PINNED") {
		t.Fatalf("an image turn resolved from a routing hint was left as an auto request, so "+
			"MODEL_UPGRADE, SGLang and speculative drafting may still swap the model the vision gate "+
			"approved -- after the headers, where no refusal can be written. status=%d log:\n%s", w.Code, out)
	}
	if !strings.Contains(out, "IMAGE_MODEL_PINNED | model=gemma3:4b images=1") {
		t.Errorf("the pin did not name the resolved model and the image count. log:\n%s", out)
	}
}
