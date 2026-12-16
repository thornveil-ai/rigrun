// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

// FINISH.md P0-2704 / P0-2981.
//
// GET /v1/admin/updates handed the caller a raw Go transport error, the full
// upstream URL and the repository path, measured verbatim:
//
//	"update check failed: failed to check for update: fetching release:
//	 Get \"https://api.github.com/repos/thornveil-ai/rigrun/releases/latest\":
//	 proxyconnect tcp: dial tcp 127.0.0.1:59997: connectex: No connection
//	 could be made because the target machine actively refused it."
//
// Three separate things travel in that sentence: a transport diagnostic aimed
// at a developer, a numbered socket refusal, and the name of the repository
// releases are fetched from -- which is a deployment detail, not the user's
// business, and which P0-2421 already records as the one thing about this
// feed that keeps changing.
//
// The fix is NOT to delete the error. P1-19 exists because this endpoint used
// to "degrade gracefully" into reporting "up to date" whenever the check
// broke; update_check_wiring_test.go gates that and must stay green. A failed
// check still answers 502 with status "error" and a non-empty message. What
// changes is that the message is a STATED LIMIT rather than the transport
// talking to a developer.
//
// WHAT THIS TEST CANNOT SEE: it drives the handler, not a packaged app, and
// it says nothing about the server's own logs -- the operator SHOULD still be
// able to see the transport detail, and this asserts only about the HTTP
// response body a client receives.

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// deadLoopbackURL returns a loopback URL with nothing listening on it, so the
// update check fails at the transport layer exactly as P0-2704 measured.
func deadLoopbackURL(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("COULD NOT CHECK: cannot bind a loopback port: %v", err)
	}
	addr := l.Addr().String()
	if err := l.Close(); err != nil {
		t.Fatalf("COULD NOT CHECK: cannot release the probe port: %v", err)
	}
	return fmt.Sprintf("http://%s/repos/thornveil-ai/rigrun/releases/latest", addr)
}

func TestUpdateCheckFailureDoesNotLeakTransportDetailOrRepository(t *testing.T) {
	upstream := deadLoopbackURL(t)

	resetUpdateCache(t)
	t.Setenv("RIGRUN_UPDATE_URL", upstream)
	t.Setenv("RIGRUN_UPDATE_ENABLED", "1")

	s := &Server{}
	rec := httptest.NewRecorder()
	s.handleCheckUpdates(rec, httptest.NewRequest(http.MethodGet, "/v1/admin/updates", nil))

	body := rec.Body.String()

	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502 (body %s)", rec.Code, body)
	}

	// The repository path and the upstream URL are deployment detail.
	for _, forbidden := range []string{
		upstream,
		"thornveil-ai/rigrun",
		"api.github.com",
	} {
		if strings.Contains(body, forbidden) {
			t.Errorf("the response names %q:\n%s", forbidden, body)
		}
	}

	// Transport diagnostics aimed at a developer.
	for _, forbidden := range []string{
		"dial tcp",
		"connectex",
		"proxyconnect",
		"fetching release",
		"failed to check for update",
		`Get "`,
		"actively refused",
	} {
		if strings.Contains(body, forbidden) {
			t.Errorf("the response carries the raw transport error fragment %q:\n%s", forbidden, body)
		}
	}

	// ...and it still reports failure as failure. P1-19 must not regress into
	// a quieter version of the lie it removed.
	var got UpdateCheckResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decoding %q: %v", body, err)
	}
	if got.Status != updateStatusError {
		t.Errorf("status = %q, want %q", got.Status, updateStatusError)
	}
	if strings.TrimSpace(got.Error) == "" {
		t.Error("error field is empty -- a failed check must say that it failed")
	}
	if got.UpdateAvailable {
		t.Error("update_available = true after a failed check")
	}
	if got.LatestVersion != "" && got.LatestVersion == got.CurrentVersion {
		t.Errorf("failed check reported latest_version == current_version (%q)", got.LatestVersion)
	}
}

// An upstream that answers, but with a status, is the other shape of failure.
// It must be just as plain, and it must not become a different lie: a 403 from
// a rate limiter is not "you are up to date".
func TestUpdateCheckUpstreamStatusFailureIsPlainEnglish(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"message":"API rate limit exceeded for 203.0.113.7"}`, http.StatusForbidden)
	}))
	defer upstream.Close()

	resetUpdateCache(t)
	t.Setenv("RIGRUN_UPDATE_URL", upstream.URL)
	t.Setenv("RIGRUN_UPDATE_ENABLED", "1")

	s := &Server{}
	rec := httptest.NewRecorder()
	s.handleCheckUpdates(rec, httptest.NewRequest(http.MethodGet, "/v1/admin/updates", nil))

	body := rec.Body.String()
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502 (body %s)", rec.Code, body)
	}
	for _, forbidden := range []string{
		"203.0.113.7",
		upstream.URL,
		"failed to check for update",
		"GitHub API returned status",
	} {
		if strings.Contains(body, forbidden) {
			t.Errorf("the response carries upstream detail %q:\n%s", forbidden, body)
		}
	}

	var got UpdateCheckResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decoding %q: %v", body, err)
	}
	if got.Status != updateStatusError {
		t.Errorf("status = %q, want %q", got.Status, updateStatusError)
	}
	if strings.TrimSpace(got.Error) == "" {
		t.Error("error field is empty")
	}
}

// The message must not send the reader somewhere else to do homework. WAVES.md
// records this as an owner principle: an error that diagnoses correctly and
// then hands over an assignment is not done.
func TestUpdateCheckFailureSendsNobodyElsewhere(t *testing.T) {
	upstream := deadLoopbackURL(t)
	resetUpdateCache(t)
	t.Setenv("RIGRUN_UPDATE_URL", upstream)
	t.Setenv("RIGRUN_UPDATE_ENABLED", "1")

	s := &Server{}
	rec := httptest.NewRecorder()
	s.handleCheckUpdates(rec, httptest.NewRequest(http.MethodGet, "/v1/admin/updates", nil))

	var got UpdateCheckResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decoding %q: %v", rec.Body.String(), err)
	}
	lowered := strings.ToLower(got.Error)
	for _, homework := range []string{"http://", "https://", "visit ", "go to ", "run `", "open a terminal"} {
		if strings.Contains(lowered, homework) {
			t.Errorf("the failure message hands the reader an errand (%q): %q", homework, got.Error)
		}
	}
}
