// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FINISH.md P0-280 -- THE REFUSAL ASKS THE MODEL, AND ALL THREE IMAGE PATHS ASK
// THE SAME QUESTION.
//
// Before this, the non-streaming path read
// `router.GetCapabilities(router.TierLocal).SupportsVision` -- a literal tier
// constant against a hardcoded false -- so `!caps.SupportsVision` was a
// compile-time-constant true and EVERY image was refused whenever no separate
// vision backend was configured, whatever model was selected. The streaming and
// agentic paths had no gate at all. So the path the desktop uses always allowed
// and the path API clients use always refused.

func TestVisionRefusalAsksTheSelectedModel(t *testing.T) {
	srv := NewServer(0)
	if srv.visionBackend != nil {
		t.Fatalf("INSTRUMENT BROKEN: this test needs the no-vision-backend case, and one is configured")
	}
	oneImage := []ResolvedImage{{}}

	cases := []struct {
		model      string
		wantRefuse bool
		why        string
	}{
		{"gemma3:4b", false, "the download catalog calls it multimodal; it was refused"},
		{"gemma4:12b", false, "P0-2765 MEASURED it reading a minted nonce; it was in no table at all"},
		{"gemma4:e4b", true, "P0-2765: every table said it sees, and four probes say it is blind"},
		{"llava:13b", false, "the original vision list has always had llava"},
		{"gemma4:e2b", true, "known text-only, and the streaming path forwarded images to it"},
		{"llama3.2:3b", true, "known text-only"},
		{"some-model-nobody-catalogued:7b", false, "UNKNOWN is not a refusal; see the helper's comment"},
		// P0-2765. THESE TWO WERE PASSING FOR THE WRONG REASON.
		//
		// P0-321 stopped exempting virtual names: the hint is RESOLVED and the
		// resolved model is asked. NewServer(0)'s backend default is
		// `gemma4:e4b`, so these two cases have been testing "the default model
		// can see" since P0-321 landed, while their `why` still said "a virtual
		// name is not a model yet". The reason they were green was the wrong
		// entry in the vision table, not the exemption they describe.
		//
		// Corrected, this is the whole product consequence of P0-2765 in one
		// line: attaching a picture in Auto mode on a default install now gets
		// an honest 400 naming BOTH the hint and the model, instead of a 200
		// and an answer about a picture nobody looked at.
		{"auto", true, "P0-321 resolves the hint to the backend default gemma4:e4b, which is measured blind"},
		{"", true, "an empty model is the same resolution as auto"},
	}

	for _, tc := range cases {
		t.Run(tc.model, func(t *testing.T) {
			rec := httptest.NewRecorder()
			got := srv.refuseImagesModelCannotSee(rec, oneImage, tc.model)
			if got != tc.wantRefuse {
				t.Errorf("model %q: refused=%v, want %v (%s)\nbody: %s",
					tc.model, got, tc.wantRefuse, tc.why, rec.Body.String())
			}
			if got {
				// An honest refusal names the model. The old message said "This
				// model does not support image analysis" without saying which,
				// which was unfalsifiable copy for a check that never looked at
				// one.
				if !strings.Contains(rec.Body.String(), tc.model) {
					t.Errorf("the refusal does not name the model it refused: %s", rec.Body.String())
				}
				// RigRun does its own setup: no copy sends the user elsewhere.
				for _, homework := range []string{"terminal", "ollama.com", "ollama pull", "http://", "https://"} {
					if strings.Contains(strings.ToLower(rec.Body.String()), homework) {
						t.Errorf("the refusal hands the user homework (%q): %s", homework, rec.Body.String())
					}
				}
			}
		})
	}

	// No images is never a refusal, whatever the model.
	rec := httptest.NewRecorder()
	if srv.refuseImagesModelCannotSee(rec, nil, "llama3.2:3b") {
		t.Errorf("a request with no images was refused for lacking vision: %s", rec.Body.String())
	}
}

// TestEveryImagePathTakesTheSameVisionDecision is a source-level pin, in the
// shape of P3-361: it reads the other file and fails when the assumption
// expires.
//
// A behavioural test cannot easily reach all three paths -- each needs a
// resolved file attachment and a live backend -- but the defect was never in
// the decision, it was that only ONE of three paths made one. So what is pinned
// is that each path calls the single helper. Adding a fourth image path without
// the gate fails here.
func TestEveryImagePathTakesTheSameVisionDecision(t *testing.T) {
	root := goServerRoot(t)

	type site struct{ file, injectTag string }
	sites := []site{
		{filepath.Join(root, "internal", "server", "server.go"), `injectAttachedFiles(r, &req, "")`},
		{filepath.Join(root, "internal", "server", "server.go"), `injectAttachedFiles(r, &req, "STREAM")`},
		{filepath.Join(root, "internal", "server", "agentic_handlers.go"), `injectAttachedFiles(r, &req, "AGENTIC")`},
	}

	for _, s := range sites {
		src, err := os.ReadFile(s.file)
		if err != nil {
			t.Fatalf("INSTRUMENT BROKEN: cannot read %s: %v", s.file, err)
		}
		text := string(src)
		idx := strings.Index(text, s.injectTag)
		if idx < 0 {
			t.Fatalf("INSTRUMENT BROKEN: %s no longer contains %s; this pin is reading for something that moved",
				filepath.Base(s.file), s.injectTag)
		}
		// The gate must be within the block that resolved the images, not
		// somewhere else in a 7,000-line file.
		window := text[idx:min(idx+900, len(text))]
		if !strings.Contains(window, "refuseImagesModelCannotSee") {
			t.Errorf("%s: the image path at %s does not call refuseImagesModelCannotSee.\n"+
				"P0-280 is one decision taken in one place on all three paths; a path without it\n"+
				"either forwards images to a model that cannot read them or refuses ones it can.",
				filepath.Base(s.file), s.injectTag)
		}
	}

	// And the old tier-based read must not come back anywhere.
	src, err := os.ReadFile(filepath.Join(root, "internal", "server", "server.go"))
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: cannot read server.go: %v", err)
	}
	if strings.Contains(string(src), "router.GetCapabilities(router.TierLocal)") {
		t.Error("server.go asks the capability matrix for the LOCAL TIER's vision support again.\n" +
			"That call is a compile-time constant: it cannot see which model was selected, which is P0-280.")
	}
}
