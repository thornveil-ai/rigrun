// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandboxapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// FINISH.md P0-2083 -- A REFUSAL DOCUMENT WRITTEN FOR ONE CAUSE LEFT
// err.Error() STANDING FOR ALL THE OTHERS.
//
// P0-1631 closed the ErrImageAbsent case with a written document and the row
// was marked done. Every other create failure still ended at
// `Detail: err.Error()`, and `CreateSandbox` wrapped the engine's raw stderr
// into that error -- so a user could be handed
//
//	pull access denied ... Run 'docker run --help' for more information
//
// inside an HTTP 500: a third party's diagnostics, an internal named-pipe path,
// and a terminal instruction, which is the homework P0-1624 forbids arriving
// through somebody else's error text.
//
// TWO ARMS, because the behavioural one cannot run everywhere:
//
//  1. a SOURCE arm, which holds on every machine: the create-failure branch
//     must not hand `err.Error()` to a caller outside the two first-party
//     classes, and the engine classes must be recognised by sentinel rather
//     than by matching the words "docker run failed".
//  2. a BEHAVIOURAL arm, which drives the real route against a real manager
//     pointed at an engine that is not there, and reads the body.
//
// Arm 2 is skipped when the engine IS reachable -- there is no degradation to
// observe then -- and that is exactly the shape WAVES.md warns about (a test
// that skips when its subject becomes testable), so arm 1 exists to hold the
// contract in the skipped case rather than leaving it unmeasured.

// engineWords are strings that can only come from the container engine or from
// the host it runs on. None of them is a word this repository would write into
// a refusal.
var engineWords = []string{
	"docker run --help",
	"docker: ",
	"pull access denied",
	"repository does not exist",
	"docker login",
	"error during connect",
	"//./pipe/",
	"/var/run/docker.sock",
	"exit status",
	"stderr:",
}

func assertNoEngineWords(t *testing.T, where, body string) {
	t.Helper()
	lower := strings.ToLower(body)
	for _, w := range engineWords {
		if strings.Contains(lower, strings.ToLower(w)) {
			t.Errorf("%s leaks engine output: found %q in\n%s\n\n"+
				"P0-2083: the engine's stderr goes to the log, never to the user. "+
				"internal/sandbox/manager.go says so in its own comment; the code used "+
				"to say otherwise.", where, w, body)
		}
	}
}

// TestP0_2083_TheCreateFailureBranchDoesNotForwardTheEngineError is the source
// arm. It proves a SHAPE, which is the honest claim for a source read: that the
// handler branches on sentinels and that the unenumerated arm writes a sentence
// of this repository's own rather than an error string it did not author.
func TestP0_2083_TheCreateFailureBranchDoesNotForwardTheEngineError(t *testing.T) {
	src, err := os.ReadFile("service.go")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: sandboxapi/service.go is unreadable (%v)", err)
	}
	text := strings.ReplaceAll(string(src), "\r\n", "\n")

	start := strings.Index(text, "func (svc *Service) handleCreateSandbox")
	if start < 0 {
		t.Fatalf("COULD NOT CHECK: handleCreateSandbox not found; this measured nothing")
	}
	end := strings.Index(text[start:], "\n}\n")
	if end < 0 {
		t.Fatalf("COULD NOT CHECK: could not find the end of handleCreateSandbox")
	}
	body := text[start : start+end]

	for _, want := range []string{
		"errors.Is(err, sandbox.ErrEngineNoAnswer)",
		"errors.Is(err, sandbox.ErrEngineRefused)",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("handleCreateSandbox does not branch on %s.\n"+
				"Without it the engine classes fall through to the default arm and the "+
				"only way to tell them apart is matching the engine's own words, which "+
				"is what P0-2083 removed.", want)
		}
	}

	// Count the Detail: err.Error() forwards. Two are deliberate and named in
	// the code: the classification and limit classes, whose text this
	// repository writes. A third is the defect returning.
	forwards := 0
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") {
			continue
		}
		if regexp.MustCompile(`Detail:\s*err\.Error\(\)`).MatchString(trimmed) {
			forwards++
		}
	}
	if forwards > 2 {
		t.Errorf("handleCreateSandbox forwards err.Error() to the caller %d times, want at most 2 "+
			"(the classification and limit classes, whose text is first-party).\n"+
			"Every other create failure can carry the container engine's stderr.", forwards)
	}
}

// TestP0_2083_EveryCreateFailureClassWritesADocument is the behavioural arm
// that runs EVERYWHERE, by injecting each failure class through the seam rather
// than waiting for a machine whose engine is broken.
//
// The realistic stderr below is the one measured on this workstation at
// P0-353 and quoted in p0-353_missing_docker_test.go's header. If any of it
// reaches the response body, a user has been handed a third party's
// diagnostics, an internal named-pipe path, and a terminal instruction.
func TestP0_2083_EveryCreateFailureClassWritesADocument(t *testing.T) {
	const engineStderr = `docker: error during connect: Get "http://%2F%2F.%2Fpipe%2F` +
		`dockerDesktopLinuxEngine/v1.51/info": open //./pipe/dockerDesktopLinuxEngine: ` +
		`The system cannot find the file specified.` + "\n\n" +
		`Run 'docker run --help' for more information`

	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantType   string
	}{
		{
			// The class the row is about. The error deliberately CARRIES the
			// engine's words, because the defect was forwarding them -- an
			// injected error with clean text would pass against the old code.
			name:       "engine refused",
			err:        fmt.Errorf("%w (exit: exit status 125) %s", sandbox.ErrEngineRefused, engineStderr),
			wantStatus: http.StatusServiceUnavailable,
			wantType:   "urn:rigrun:error:sandbox:engine_refused",
		},
		{
			name:       "engine did not answer",
			err:        fmt.Errorf("%w: docker run did not complete inside its deadline", sandbox.ErrEngineNoAnswer),
			wantStatus: http.StatusServiceUnavailable,
			wantType:   "urn:rigrun:error:sandbox:engine_no_answer",
		},
		{
			// Unenumerated. This is the arm that used to be `Detail:
			// err.Error()` for everything, and an error nobody anticipated is
			// the one most likely to be a stranger's.
			name:       "unanticipated",
			err:        fmt.Errorf("cannot mint a sandbox id: the system entropy source failed: %s", engineStderr),
			wantStatus: http.StatusInternalServerError,
			wantType:   "urn:rigrun:error:sandbox:create_failed",
		},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			mgr := newFakeManager()
			mgr.createErr = tc.err
			mux := realMux(t, mgr)
			rec := do(mux, tools(), http.MethodPost, "/v1/sandbox",
				`{"conversation_id":"p0-2083","classification":"UNCLASSIFIED"}`)

			body := rec.Body.String()
			if rec.Code != tc.wantStatus {
				t.Errorf("status = %d, want %d\n%s", rec.Code, tc.wantStatus, body)
			}
			assertNoEngineWords(t, "POST /v1/sandbox ("+tc.name+")", body)

			var prob map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &prob); err != nil {
				t.Fatalf("refusal is not a problem document: %v\n%s", err, body)
			}
			if got, _ := prob["type"].(string); got != tc.wantType {
				t.Errorf("type = %q, want %q", got, tc.wantType)
			}
			detail, _ := prob["detail"].(string)
			if len(detail) < 40 {
				t.Errorf("detail is %q -- P0-2083 asks for a written document per "+
					"distinguishable cause, not for silence", detail)
			}
		})
	}

	// The first-party classes must STILL forward their own text, or the fix
	// has traded a leak for a loss: those sentences are written in this
	// repository and are the most useful thing the user can be told.
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
		wantSubstr string
	}{
		{"classification", errors.New("classification policy: SECRET is not permitted in a sandbox"),
			http.StatusForbidden, "SECRET"},
		{"limit", errors.New("sandbox limit reached (5/5)"),
			http.StatusTooManyRequests, "5/5"},
	} {
		tc := tc
		t.Run("first-party/"+tc.name, func(t *testing.T) {
			mgr := newFakeManager()
			mgr.createErr = tc.err
			mux := realMux(t, mgr)
			rec := do(mux, tools(), http.MethodPost, "/v1/sandbox",
				`{"conversation_id":"p0-2083","classification":"UNCLASSIFIED"}`)
			if rec.Code != tc.wantStatus {
				t.Errorf("status = %d, want %d\n%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), tc.wantSubstr) {
				t.Errorf("the first-party explanation was dropped: %q not in\n%s",
					tc.wantSubstr, rec.Body.String())
			}
		})
	}
}

// TestP0_2083_ARefusedCreateCarriesNoEngineOutput is the behavioural arm.
func TestP0_2083_ARefusedCreateCarriesNoEngineOutput(t *testing.T) {
	mgr := dockerIsDown(t)
	if mgr.IsAvailable() {
		t.Skip("the container engine is reachable on this machine; there is no refusal to read. " +
			"TestP0_2083_TheCreateFailureBranchDoesNotForwardTheEngineError holds the " +
			"contract in this case.")
	}

	mux := realMux(t, mgr)
	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox",
		`{"conversation_id":"p0-2083","classification":"UNCLASSIFIED"}`)

	body := rec.Body.String()
	if rec.Code == http.StatusCreated {
		t.Fatalf("a create succeeded against an unavailable engine: %s", body)
	}
	assertNoEngineWords(t, "POST /v1/sandbox", body)

	var prob map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &prob); err != nil {
		t.Fatalf("refusal is not a problem document: %v\n%s", err, body)
	}
	detail, _ := prob["detail"].(string)
	if detail == "" {
		t.Errorf("the refusal has no detail at all; P0-2083 asks for a written document, "+
			"not for silence.\n%s", body)
	}
}
