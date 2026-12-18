// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// FINISH.md P0-442 / P0-354 — "NOT CONFIGURED" AND "YOU SPELLED IT WRONG" WERE
// THE SAME ANSWER.
//
// `cmd/serve` registers whole route namespaces behind an `if`. When the
// condition is false the routes are simply absent, so Go's default mux answers
//
//	HTTP/1.1 404 Not Found
//	Content-Type: text/plain; charset=utf-8
//
//	404 page not found
//
// That is byte-identical to what a MISSPELLED route returns. A renderer
// receiving it cannot tell "image generation is not set up on this machine"
// from "that URL does not exist", so it cannot offer a control for either, and
// the person looking at the screen gets whichever guess the client made.
//
// Every OTHER absent capability in this product answers with a URN by now.
// This test is the contract for the ones that are absent by WIRING rather than
// by runtime state.

func mustProblem(t *testing.T, body string) ProblemDetails {
	t.Helper()
	var p ProblemDetails
	if err := json.Unmarshal([]byte(body), &p); err != nil {
		t.Fatalf("the answer is not a problem document at all (%v): %q", err, body)
	}
	return p
}

// TestAnUnregisteredNamespaceAnswersATypedProblem is the whole row, driven
// through a real ServeMux rather than by calling the constructor.
func TestAnUnregisteredNamespaceAnswersATypedProblem(t *testing.T) {
	mux := http.NewServeMux()
	RegisterUnavailable(mux, "Image generation",
		"Chat, documents and code all work normally.",
		"/v1/imagegen/", "/api/v1/imagegen/")

	// Every route the real service would have registered, plus one nobody
	// registers, because a subtree claim has to cover the whole subtree.
	paths := []string{
		"/v1/imagegen/generate",
		"/v1/imagegen/models",
		"/v1/imagegen/providers",
		"/v1/imagegen/config",
		"/api/v1/imagegen/generate",
		"/v1/imagegen/",
		"/v1/imagegen",
		"/v1/imagegen/something-nobody-registered",
	}

	for _, path := range paths {
		t.Run(path, func(t *testing.T) {
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, httptest.NewRequest("POST", path, nil))

			body := w.Body.String()

			// THE DEFECT, named directly: the old answer, verbatim.
			if strings.TrimSpace(body) == "404 page not found" {
				t.Fatalf("%s still answers the bare mux 404 — indistinguishable from a typo", path)
			}
			if w.Code == http.StatusNotFound {
				t.Errorf("%s answers 404, which says the URL is wrong. It is not: the route is "+
					"right and the capability behind it is absent.", path)
			}
			if got := w.Header().Get("Content-Type"); !strings.Contains(got, "problem+json") {
				t.Errorf("%s answered Content-Type %q; a client cannot branch on text/plain", path, got)
			}

			p := mustProblem(t, body)
			if p.Type != CapabilityUnavailableType {
				t.Errorf("%s: type = %q, want %q", path, p.Type, CapabilityUnavailableType)
			}
			if p.Status != http.StatusNotImplemented {
				t.Errorf("%s: status = %d, want 501", path, p.Status)
			}
			if !strings.Contains(p.Detail, "Image generation") {
				t.Errorf("%s: the detail does not name the capability: %q", path, p.Detail)
			}
			if p.Instance != path {
				t.Errorf("%s: instance = %q, so the answer does not say which path it is about",
					path, p.Instance)
			}
		})
	}
}

// TestTheRefusalNamesWhatStillWorks.
//
// The half that makes "state the limit" a legitimate answer rather than a
// cop-out. A refusal that only says no is a dead end; the report export sets
// the bar — "PDF unavailable — Download HTML" — by naming the thing that DOES
// work before the button is pressed.
func TestTheRefusalNamesWhatStillWorks(t *testing.T) {
	p := ProblemCapabilityUnavailable("Image generation", "Chat and documents work normally.", "/v1/imagegen/generate")
	if !strings.Contains(p.Detail, "Chat and documents work normally.") {
		t.Errorf("the caller's statement of what still works was dropped: %q", p.Detail)
	}

	// And an empty one is not padded with an invented consolation.
	bare := ProblemCapabilityUnavailable("Image generation", "", "/x")
	if strings.Contains(bare.Detail, "work") {
		t.Errorf("a capability with nothing to fall back on had a fallback invented for it: %q", bare.Detail)
	}
}

// TestTheRefusalHandsOutNoHomework.
//
// The same property scripts/homework-gate.mjs enforces over the tree, asserted
// here at the one constructor every unregistered namespace goes through — so
// the next namespace to be wired up inherits it instead of re-deciding it.
//
// "Docker", "ComfyUI" and "pandoc" are checked BY NAME because this is exactly
// the sentence where somebody would helpfully add one.
func TestTheRefusalHandsOutNoHomework(t *testing.T) {
	p := ProblemCapabilityUnavailable("Image generation",
		"Chat, documents and code all work normally; image generation needs a diffusion backend.",
		"/v1/imagegen/generate")

	banned := []string{
		"install", "download", "http://", "https://", ".com", "terminal",
		"config.toml", "docker", "comfyui", "pandoc", "run ",
	}

	// THE PRODUCT NAME IS REMOVED BEFORE THE CHECK, and this line was written
	// because the first run of this test FAILED on its own subject:
	//
	//   "...so RigRun did not start it" contains "run " — inside "RigRun".
	//
	// That is the same collision scripts/homework-gate.mjs hit from the other
	// side, where a bare `rigrun` in its binary list reported
	// "Settings -> Voice can point RigRun at one you already have" as a shell
	// command. `rigrun` is the BINARY and it is also THE PRODUCT'S NAME, so
	// any rule that matches it as a bare substring fires on ordinary English
	// about the product — including, as here, on the corrected text.
	lower := strings.ToLower(p.Detail + " " + p.Title)
	lower = strings.ReplaceAll(lower, "rigrun", "the app")
	for _, b := range banned {
		if strings.Contains(lower, b) {
			t.Errorf("the capability refusal hands out homework (%q): %s", b, p.Detail)
		}
	}
}

// TestAPrefixWithoutASlashIsRefusedAtWiringTime.
//
// net/http treats "/v1/imagegen" and "/v1/imagegen/" as different patterns:
// only the second is a subtree. A prefix without the slash would claim exactly
// one path and leave every real route in the namespace still answering the
// bare 404 — the defect with a smaller blast radius, which is the worst kind
// because it looks fixed.
//
// So it panics at wiring time, which happens on every start, rather than
// answering wrongly once.
func TestAPrefixWithoutASlashIsRefusedAtWiringTime(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("a prefix with no trailing slash was accepted; it would claim one exact path " +
				"and leave the rest of the namespace on the plain 404")
		}
	}()
	RegisterUnavailable(http.NewServeMux(), "Image generation", "", "/v1/imagegen")
}

// TestTheCollectionPathIsClaimedToo.
//
// fileapi registers `GET /v1/files` (list) beside `GET /v1/files/{id}`, so a
// subtree registration alone leaves the LIST endpoint on the bare 404. Found
// by reading the routes rather than assuming the shape — the imagegen
// namespace has no bare form and this one does.
func TestTheCollectionPathIsClaimedToo(t *testing.T) {
	mux := http.NewServeMux()
	RegisterUnavailable(mux, "File storage", "Chat works normally.", "/v1/files/")

	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest("GET", "/v1/files", nil))
	if strings.TrimSpace(w.Body.String()) == "404 page not found" {
		t.Fatal("GET /v1/files — the list endpoint — still answers the bare mux 404")
	}
	if p := mustProblem(t, w.Body.String()); p.Type != CapabilityUnavailableType {
		t.Errorf("the collection path answers %q rather than the capability URN", p.Type)
	}
}

// TestBothNamespacesCanBeUnavailableOnTheSameMux.
//
// net/http PANICS on a duplicate pattern, and `cmd/serve` takes BOTH `else`
// branches on the same mux when a machine has neither an image backend nor a
// writable file store -- which is the commonest first-run state, not an edge.
// A pattern collision there is a crash at startup on the exact machine the
// feature exists to be honest to.
//
// So the two registrations are driven together, in the order main.go performs
// them, against one mux. The test fails by panicking, which is the failure
// mode being guarded.
func TestBothNamespacesCanBeUnavailableOnTheSameMux(t *testing.T) {
	mux := http.NewServeMux()
	RegisterUnavailable(mux, "Image generation", "Chat works normally.",
		"/v1/imagegen/", "/api/v1/imagegen/")
	RegisterUnavailable(mux, "File storage", "Chat works normally.",
		"/v1/files/", "/api/v1/files/")

	for _, path := range []string{
		"/v1/imagegen/generate", "/api/v1/imagegen/models",
		"/v1/files", "/v1/files/abc", "/api/v1/files/abc/thumbnail",
	} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		p := mustProblem(t, w.Body.String())
		if p.Type != CapabilityUnavailableType {
			t.Errorf("%s answered %q", path, p.Type)
		}
	}

	// And each namespace names ITSELF, not the other -- one shared handler
	// would answer "Image generation" for a file request.
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest("GET", "/v1/files/abc", nil))
	if p := mustProblem(t, w.Body.String()); !strings.Contains(p.Detail, "File storage") {
		t.Errorf("a file request was answered in image generation's name: %q", p.Detail)
	}
}
