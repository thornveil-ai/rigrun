// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
)

// FINISH.md P0-234 — "The desktop shows a U.S. Government consent banner and
// records nothing."

// newConsentTestServer builds a server with routes registered. HOME is already
// redirected for this whole package (internal/testhome), so config.Save and the
// audit writer land in an isolated tree rather than in the developer's real
// ~/.rigrun -- WAVES.md: "Never mutate the real ~/.rigrun."
func newConsentTestServer(t *testing.T) *Server {
	t.Helper()
	return NewServer(0)
}

// TestConsentRoute_ExistsAtAll is the row, reduced to its load-bearing claim:
// "There is no consent route in internal/server."
//
// REVERT CHECK: remove the two s.route("...\/v1/system/consent") lines from
// server.go and this fails with "GET /v1/system/consent -> 404".
func TestConsentRoute_ExistsAtAll(t *testing.T) {
	srv := newConsentTestServer(t)

	for _, method := range []string{http.MethodGet, http.MethodPost} {
		req := httptest.NewRequest(method, "/v1/system/consent", nil)
		rec := httptest.NewRecorder()
		srv.router.ServeHTTP(rec, req)
		if rec.Code == http.StatusNotFound {
			t.Errorf("%s /v1/system/consent -> 404; the shipped path still cannot record an acceptance", method)
		}
	}
}

// TestConsentAccept_RefusesAnUnattributedAcceptance.
//
// An AC-8 record that cannot name who accepted is the same defect as the
// banner with no retention, one field down.
//
// REVERT CHECK: delete the `httputil.UserID(r)` guard from handleConsentAccept
// and this fails with "status 200 for a request with no identity".
func TestConsentAccept_RefusesAnUnattributedAcceptance(t *testing.T) {
	srv := newConsentTestServer(t)

	req := httptest.NewRequest(http.MethodPost, "/v1/system/consent", nil)
	rec := httptest.NewRecorder()
	srv.handleConsentAccept(rec, req)

	if rec.Code == http.StatusOK {
		t.Fatalf("status 200 for a request with no identity; body %s", rec.Body.String())
	}
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status %d, want 401", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "name who accepted") {
		t.Errorf("the refusal does not say why: %s", rec.Body.String())
	}
}

// TestConsentAccept_WritesASignedAuditedRecordAttributedToTheCaller is the
// retention half of AC-8, end to end through the HTTP handler.
//
// REVERT CHECK: make RecordConsentAcceptanceBy return early without calling
// config.Save and this fails with "accepted_by is empty" / "no config written".
func TestConsentAccept_WritesASignedAuditedRecordAttributedToTheCaller(t *testing.T) {
	srv := newConsentTestServer(t)

	const subject = "11111111-2222-3333-4444-555555555555"
	req := httptest.NewRequest(http.MethodPost, "/v1/system/consent", nil)
	req = req.WithContext(httputil.WithClaims(req.Context(), &auth.RigRunClaims{
		Role: "user",
	}))
	// Subject lives on the embedded RegisteredClaims.
	claims := httputil.ClaimsFromContext(req.Context())
	claims.Subject = subject

	rec := httptest.NewRecorder()
	srv.handleConsentAccept(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}

	var body map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if body["accepted"] != true {
		t.Errorf("accepted = %v, want true", body["accepted"])
	}
	if got, _ := body["accepted_by"].(string); got != subject {
		t.Errorf("accepted_by = %q, want the AUTHENTICATED subject %q -- recording the service "+
			"account would name somebody who never saw the banner", got, subject)
	}
	if body["accepted_at"] == nil {
		t.Error("accepted_at is null after a successful acceptance")
	}
	if v, _ := body["banner_version"].(string); v == "" {
		t.Error("banner_version is empty; the record cannot say WHICH notice was accepted")
	}

	// AU-9: the persisted record carries an HMAC, and the status route
	// verifies it. A record the product cannot vouch for is not retention.
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("UserHomeDir: %v", err)
	}
	found := false
	for _, name := range []string{"config.toml", "rigrun.toml", "config.json"} {
		data, rerr := os.ReadFile(filepath.Join(home, ".rigrun", name))
		if rerr != nil {
			continue
		}
		found = true
		if !strings.Contains(string(data), "hmac_signature") {
			t.Errorf("%s carries no hmac_signature for the consent record (AU-9)", name)
		}
		if !strings.Contains(string(data), subject) {
			t.Errorf("%s does not name the acceptor", name)
		}
	}
	if !found {
		t.Error("no config file was written; the acceptance was reported but not retained")
	}

	// And the status route reads it back as valid.
	statusRec := httptest.NewRecorder()
	srv.handleConsentStatus(statusRec, httptest.NewRequest(http.MethodGet, "/v1/system/consent", nil))
	var st map[string]interface{}
	if err := json.Unmarshal(statusRec.Body.Bytes(), &st); err != nil {
		t.Fatalf("status decode: %v", err)
	}
	if st["accepted"] != true {
		t.Errorf("the status route does not see the acceptance it just recorded: %s", statusRec.Body.String())
	}
	if by, _ := st["accepted_by"].(string); by != subject {
		t.Errorf("status accepted_by = %q, want %q", by, subject)
	}
}

// TestConsentStatus_ZeroTimeIsNullNotYearOne.
//
// A never-accepted record must not render an accepted_at of "0001-01-01",
// which reads as a real timestamp in a compliance artefact.
func TestConsentStatus_ZeroTimeIsNullNotYearOne(t *testing.T) {
	srv := newConsentTestServer(t)

	rec := httptest.NewRecorder()
	srv.handleConsentStatus(rec, httptest.NewRequest(http.MethodGet, "/v1/system/consent", nil))

	var body map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if v, ok := body["accepted_at"].(string); ok && strings.HasPrefix(v, "0001-") {
		t.Errorf("accepted_at = %q on a fresh install; want null", v)
	}
}
