// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/tools"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-430 -- THE MODEL LOCK IS THE SECOND RESOLUTION THE VISION GATE
// NEVER SAW, AND IT IS THE ONE STILL OPEN.
// ---------------------------------------------------------------------------
//
// P0-355 said the second resolution was server.go's MODEL_UPGRADE block. It is
// not: P0-321 already pinned an image turn (IMAGE_MODEL_PINNED) so MODEL_UPGRADE,
// SGLANG_ROUTE and speculative drafting cannot fire on it, and
// TestP0355ModelUpgradeCannotFireOnAnImageTurn below measures that rather than
// asserting it.
//
// The re-decision that WAS still open is s.getLockedModel(). Every local
// execution path applies it as the FIRST substitution it makes --
// server.go:3861 (streaming) and server.go:6838 (executeLocalRequest) -- and
// the gate applied it nowhere. POST /v1/test/lock-model is an admin-scoped
// route that is always registered, so this is live, not test-only plumbing.
//
// MEASURED BEFORE THE FIX, with backend default gemma3:4b (vision-capable),
// lock llama3.2:3b (llm.VisionSupport: known, TEXT-ONLY) and model "auto":
//
//	gate  = refuseImagesModelCannotSee(images=1, model="auto")
//	      -> resolveVirtualModel() = "gemma3:4b" -> vision-capable -> ALLOWED
//	run   = executeLocalRequest -> lock wins -> ChatWithOptions("llama3.2:3b", ...)
//	status = 200, image handed to a model that cannot read one.
//
// Which is P0-321's own symptom, reached through a different door.
// ---------------------------------------------------------------------------

// lockRig is the exact configuration the defect needs: a vision-capable
// default (so the gate says yes) and a text-only lock (so a text-only model is
// what actually runs).
func lockRig(t *testing.T, defaultModel, locked string) (*Server, *recordingBackend) {
	t.Helper()
	png, decErr := base64.StdEncoding.DecodeString(onePixelPNGBase64)
	if decErr != nil {
		t.Fatalf("COULD NOT CHECK: fixture PNG does not decode: %v", decErr)
	}
	srv := newServerWithSeededFile(t, "shot.png", "image/png", string(png))
	be := newRecordingBackend("main", defaultModel)
	srv.backend = be
	srv.lockedModel = locked
	return srv, be
}

// TestP0430TheGateChecksTheLockedModel is the row, driven through the real
// route rather than the helper.
func TestP0430TheGateChecksTheLockedModel(t *testing.T) {
	srv, be := lockRig(t, "gemma3:4b", "llama3.2:3b")

	body := map[string]any{
		"model":    "auto",
		"stream":   false,
		"file_ids": []string{"file_seeded"},
		"messages": []map[string]string{
			{"role": "user", "content": "what is in this picture"},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("the vision gate allowed an image turn that runs on a LOCKED text-only model.\n"+
			"status = %d, want 400\n"+
			"models the backend was actually asked for: %v\n"+
			"The gate resolved \"auto\" through GetDefaultModel() and approved gemma3:4b; "+
			"executeLocalRequest applied s.getLockedModel() afterwards and ran llama3.2:3b. "+
			"The picture was dropped and the model answered about nothing.\nbody: %s",
			w.Code, be.calls(), w.Body.String())
	}

	var pd struct {
		Type   string `json:"type"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &pd); err != nil {
		t.Fatalf("COULD NOT CHECK: refusal body is not a problem document: %v\nbody: %s", err, w.Body.String())
	}
	if pd.Type != "urn:rigrun:error:vision:model_cannot_see" {
		t.Errorf("refusal URN = %q, want urn:rigrun:error:vision:model_cannot_see", pd.Type)
	}
	// The refusal has to name the model that WOULD have run. Naming gemma3:4b
	// -- the default the lock overrode -- would be a refusal about a model this
	// request was never going to reach.
	if !strings.Contains(pd.Detail, "llama3.2:3b") {
		t.Errorf("the refusal does not name the locked model that would actually have run.\ndetail: %s", pd.Detail)
	}
	if strings.Contains(pd.Detail, "gemma3:4b") {
		t.Errorf("the refusal names gemma3:4b, which the lock overrode and which was never going to "+
			"answer this request.\ndetail: %s", pd.Detail)
	}
	// And nothing reached the backend.
	if got := be.calls(); len(got) != 0 {
		t.Errorf("the request was refused and the backend was still called with %v", got)
	}
}

// TestP0430ALockedVisionModelIsStillAllowed is the other direction: the lock is
// not a refusal, it is a substitution. A locked model that CAN see is allowed,
// and the backend is asked for the locked name.
func TestP0430ALockedVisionModelIsStillAllowed(t *testing.T) {
	srv, be := lockRig(t, "llama3.2:3b", "gemma3:4b")

	body := map[string]any{
		"model":    "auto",
		"stream":   false,
		"file_ids": []string{"file_seeded"},
		"messages": []map[string]string{
			{"role": "user", "content": "what is in this picture"},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)

	if w.Code != http.StatusOK {
		t.Fatalf("a locked VISION-capable model was refused. status=%d body=%s\n"+
			"The gate must resolve the lock, not treat its presence as a hazard.", w.Code, w.Body.String())
	}
	got := be.calls()
	if len(got) != 1 || got[0] != "gemma3:4b" {
		t.Fatalf("the backend was asked for %v, want [gemma3:4b] -- the locked model", got)
	}
}

// TestP0430NoLockIsUnchanged pins that adding the lock step did not change the
// answer for the overwhelmingly common case where no lock is set. Without this
// the fix above could have been "refuse more", which is not what the row wants.
func TestP0430NoLockIsUnchanged(t *testing.T) {
	for _, tc := range []struct {
		name         string
		defaultModel string
		wantStatus   int
	}{
		{"vision-capable default is allowed", "gemma3:4b", http.StatusOK},
		{"text-only default is refused", "llama3.2:3b", http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, _ := lockRig(t, tc.defaultModel, "")
			body := map[string]any{
				"model":    "auto",
				"stream":   false,
				"file_ids": []string{"file_seeded"},
				"messages": []map[string]string{
					{"role": "user", "content": "what is in this picture"},
				},
			}
			w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)
			if w.Code != tc.wantStatus {
				t.Fatalf("status=%d want=%d body=%s", w.Code, tc.wantStatus, w.Body.String())
			}
		})
	}
}

// ---------------------------------------------------------------------------
// The refutation half of P0-355.
// ---------------------------------------------------------------------------

// TestP0355ModelUpgradeCannotFireOnAnImageTurn measures the row's stated cause
// rather than accepting it.
//
// P0-355: "server.go:3882 runs a SECOND model resolution (MODEL_UPGRADE) after
// the gate, with no vision argument -- so a model chosen after the check is
// never checked."
//
// The resolution at that line IS the gate's own expression
// (ollamaClient.GetDefaultModel()), and the MODEL_UPGRADE block below it is
// guarded by isAutoModel, which P0-321's IMAGE_MODEL_PINNED forces to false for
// every turn carrying an image. So the upgrade cannot fire on the only kind of
// turn the vision gate is about. This test asserts the ABSENCE, which is the
// part TestP0321ImagesPinTheModelOnTheStreamingPath does not cover: that one
// checks the pin was logged, not that the three re-decisions stayed silent.
func TestP0355ModelUpgradeCannotFireOnAnImageTurn(t *testing.T) {
	png, decErr := base64.StdEncoding.DecodeString(onePixelPNGBase64)
	if decErr != nil {
		t.Fatalf("COULD NOT CHECK: fixture PNG does not decode: %v", decErr)
	}
	srv := newServerWithSeededFile(t, "shot.png", "image/png", string(png))
	srv.backend = newRecordingBackend("main", "gemma3:4b")

	logs := captureServerLog(t)

	body := map[string]any{
		"model":    "auto",
		"stream":   true,
		"file_ids": []string{"file_seeded"},
		"messages": []map[string]string{
			// A long, deliberately complex prompt: the classifier has to reach
			// at least ComplexityModerate or the upgrade branch is skipped for
			// a reason that has nothing to do with images, and the test would
			// pass while measuring nothing.
			{"role": "user", "content": "Explain in depth, step by step, the architectural trade-offs " +
				"between a write-ahead log and a copy-on-write B-tree for a durable embedded database, " +
				"and analyse how each interacts with the picture attached to this message."},
		},
	}
	w := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)

	out := logs.String()
	if !strings.Contains(out, "STREAM_IMAGE_RESOLVE") {
		t.Fatalf("COULD NOT CHECK: the attachment never reached the streaming path as an image. "+
			"status=%d log:\n%s", w.Code, out)
	}
	if !strings.Contains(out, "IMAGE_MODEL_PINNED") {
		t.Fatalf("COULD NOT CHECK: the pin did not run, so this test is not measuring what it claims. "+
			"status=%d log:\n%s", w.Code, out)
	}
	for _, redecision := range []string{"MODEL_UPGRADE", "SGLANG_ROUTE"} {
		if strings.Contains(out, redecision) {
			t.Errorf("%s fired on a turn carrying images, after the vision gate approved a model and "+
				"after the headers were written. P0-355's premise would then be correct and the pin "+
				"has regressed.\nlog:\n%s", redecision, out)
		}
	}
	t.Logf("MEASURED: an image turn logs IMAGE_MODEL_PINNED and neither MODEL_UPGRADE nor SGLANG_ROUTE. " +
		"P0-355's 'server.go:3882 is a second unchecked resolution' does not hold for image turns.")
}

// ---------------------------------------------------------------------------
// The compromise, gated against what it assumes (the P3-361 shape, same as
// TestP0321EveryPathResolvesAVirtualNameTheSameWay).
//
// The gate is only right while it makes the SAME substitutions, in the SAME
// order, as the paths that run the request. The lock is substitution one. This
// reads the other sites' source and fails the day one of them stops applying it
// through the shared helper -- at which point the gate would again be answering
// about a model that is not the one that runs.
// ---------------------------------------------------------------------------

func TestP0430EveryPathAppliesTheModelLockTheSameWay(t *testing.T) {
	sites := []struct {
		file   string
		anchor string
		what   string
	}{
		{"server.go", "requestedModel := s.lockedOrRequested(req.Model)", "streaming chat"},
		{"server.go", "requestedModel := s.lockedOrRequested(req.Model)", "executeLocalRequest"},
		{"agentic_handlers.go", "model := s.lockedOrRequested(req.Model)", "agentic tool stream"},
		{"vision_policy.go", "model = s.lockedOrRequested(model)", "the gate itself"},
	}

	for _, site := range sites {
		src, err := os.ReadFile(site.file)
		if err != nil {
			t.Fatalf("COULD NOT CHECK: cannot read %s: %v", site.file, err)
		}
		if !strings.Contains(string(src), site.anchor) {
			t.Errorf("%s (%s) no longer applies the model lock through lockedOrRequested (%q).\n"+
				"The vision gate decides whether a user's image is dropped by asking about "+
				"lockedOrRequested(req.Model); a path that applies the lock differently, or not at "+
				"all, makes that verdict about a model that does not run.",
				site.file, site.what, site.anchor)
		}
	}

	// The lock must be applied BEFORE visionRouteFor in the gate, because that
	// is the order the execution paths use: server.go takes the lock at the top
	// and only then asks visionRouteFor(requestedModel). A gate that asked
	// visionRouteFor about the pre-lock name would short-circuit on a route the
	// request is not going to take.
	src, err := os.ReadFile("vision_policy.go")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: cannot read vision_policy.go: %v", err)
	}
	lock := strings.Index(string(src), "model = s.lockedOrRequested(model)")
	route := strings.Index(string(src), "if _, _, routed := s.visionRouteFor(model); routed {")
	if lock < 0 || route < 0 {
		t.Fatalf("COULD NOT CHECK: could not locate the lock step (%d) and the vision route (%d) in "+
			"vision_policy.go", lock, route)
	}
	if lock > route {
		t.Errorf("the gate asks visionRouteFor BEFORE applying the model lock. The execution paths "+
			"apply the lock first, so the gate would be short-circuiting on a route the request will "+
			"not take (lock at %d, visionRouteFor at %d).", lock, route)
	}
}

// TestP0430AgenticHonoursTheModelLock drives the real tools_enabled route and
// measures the model the turn actually continued under.
//
// This is the site the lock had never reached. POST /v1/test/lock-model's own
// response says `{"locked":true,...}` and its handler logs TEST_MODEL_LOCK,
// but the agentic path read req.Model directly — so a locked server answered
// the same question with two different models depending on whether tools were
// enabled, and once the vision gate started applying the lock this would have
// been the one runner that disagreed with the gate.
func TestP0430AgenticHonoursTheModelLock(t *testing.T) {
	png, decErr := base64.StdEncoding.DecodeString(onePixelPNGBase64)
	if decErr != nil {
		t.Fatalf("COULD NOT CHECK: fixture PNG does not decode: %v", decErr)
	}
	srv := newServerWithSeededFile(t, "shot.png", "image/png", string(png))
	// Default is text-only; the lock names a vision-capable model. If the lock
	// is ignored the gate refuses (because the default cannot see) and the
	// turn never reaches AGENTIC_TOOLS at all.
	srv.backend = newRecordingBackend("main", "llama3.2:3b")
	srv.lockedModel = "gemma3:4b"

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
		t.Fatalf("COULD NOT CHECK: the attachment never reached the agentic path as an image. "+
			"status=%d log:\n%s", w.Code, out)
	}
	if !strings.Contains(out, "model=gemma3:4b") {
		t.Fatalf("the agentic turn did not run under the LOCKED model. status=%d\n"+
			"Without the lock the path resolves \"auto\" to the backend default llama3.2:3b, which "+
			"cannot read images — so the vision gate refuses a turn the lock had made legal.\nlog:\n%s",
			w.Code, out)
	}
	if strings.Contains(out, "AGENTIC_TOOLS | count=0 tools=[] model=llama3.2:3b") {
		t.Errorf("the agentic turn continued under the unlocked backend default\nlog:\n%s", out)
	}
}
