// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// P1-19: one update-check implementation, reachable from the app, that tells
// the truth when it fails.
//
// GET /v1/admin/updates used to carry its own inline GitHub query beside the
// unused internal/updater package. That inline copy "degraded gracefully":
// every failure produced HTTP 200 with update_available:false and
// latest_version set to the running version -- indistinguishable from a
// healthy "you are up to date". It also pointed at a retired repository slug
// that 404s, so the endpoint had been silently reporting "up to date" for its
// entire life.
//
// The handler now drives internal/updater and honours RIGRUN_UPDATE_URL, which
// is what lets this test run hermetically with no network.

func resetUpdateCache(t *testing.T) {
	t.Helper()
	globalUpdateCache.mu.Lock()
	globalUpdateCache.response = nil
	globalUpdateCache.fetchedAt = time.Time{}
	globalUpdateCache.mu.Unlock()
}

func callUpdateCheck(t *testing.T, upstreamURL string) (int, UpdateCheckResponse) {
	t.Helper()
	resetUpdateCache(t)
	t.Setenv("RIGRUN_UPDATE_URL", upstreamURL)
	t.Setenv("RIGRUN_UPDATE_ENABLED", "1")

	s := &Server{}
	rec := httptest.NewRecorder()
	s.handleCheckUpdates(rec, httptest.NewRequest(http.MethodGet, "/v1/admin/updates", nil))

	var got UpdateCheckResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decoding response %q: %v", rec.Body.String(), err)
	}
	return rec.Code, got
}

// TestUpdateCheckReportsUpstreamFailureAsFailure is the core of P1-19: a
// broken check must not read as "up to date".
func TestUpdateCheckReportsUpstreamFailureAsFailure(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"message":"Not Found"}`, http.StatusNotFound)
	}))
	defer upstream.Close()

	code, got := callUpdateCheck(t, upstream.URL)

	if code == http.StatusOK {
		t.Errorf("upstream 404 produced HTTP 200; a failed update check must not answer OK")
	}
	if code != http.StatusBadGateway {
		t.Errorf("status code = %d, want %d", code, http.StatusBadGateway)
	}
	if got.Status != updateStatusError {
		t.Errorf("status = %q, want %q", got.Status, updateStatusError)
	}
	if got.Error == "" {
		t.Error("error field is empty; a failed check must say what failed")
	}
	if got.UpdateAvailable {
		t.Error("update_available = true after a failed check")
	}
	// The exact shape of the old lie: latest == current, implying currency.
	if got.LatestVersion != "" && got.LatestVersion == got.CurrentVersion {
		t.Errorf("failed check reported latest_version == current_version (%q) -- "+
			"this is the 'degrade to up-to-date' bug P1-19 removed", got.LatestVersion)
	}
}

// TestUpdateCheckReportsAvailableUpdate proves the kept implementation still
// does the useful thing when the upstream works.
func TestUpdateCheckReportsAvailableUpdate(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"tag_name": "v99.0.0",
			"name": "RigRun 99",
			"body": "release notes here",
			"html_url": "https://example.invalid/releases/v99.0.0",
			"assets": []
		}`))
	}))
	defer upstream.Close()

	code, got := callUpdateCheck(t, upstream.URL)

	if code != http.StatusOK {
		t.Fatalf("status code = %d, want 200 (body %+v)", code, got)
	}
	if got.Status != updateStatusOK {
		t.Errorf("status = %q, want %q", got.Status, updateStatusOK)
	}
	if !got.UpdateAvailable {
		t.Error("update_available = false for release v99.0.0 against a 0.x build")
	}
	if got.LatestVersion != "99.0.0" {
		t.Errorf("latest_version = %q, want %q", got.LatestVersion, "99.0.0")
	}
	if got.ReleaseNotes != "release notes here" {
		t.Errorf("release_notes = %q", got.ReleaseNotes)
	}
	if got.DownloadURL != "https://example.invalid/releases/v99.0.0" {
		t.Errorf("download_url = %q", got.DownloadURL)
	}
}

// TestUpdateCheckHonoursRigrunUpdateURL pins the configurability: if the
// handler ignored RIGRUN_UPDATE_URL it would reach for the real GitHub API,
// and this upstream would never be called.
func TestUpdateCheckHonoursRigrunUpdateURL(t *testing.T) {
	var hits int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"tag_name":"v0.0.1","assets":[]}`))
	}))
	defer upstream.Close()

	callUpdateCheck(t, upstream.URL)

	if hits != 1 {
		t.Errorf("configured upstream received %d requests, want 1 -- "+
			"the handler is not using RIGRUN_UPDATE_URL", hits)
	}
}

// TestUpdateCheckDoesNotCacheFailures: a transient outage must not be frozen
// into an hour of "up to date".
func TestUpdateCheckDoesNotCacheFailures(t *testing.T) {
	var hits int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if hits == 1 {
			http.Error(w, "boom", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"tag_name":"v99.0.0","assets":[]}`))
	}))
	defer upstream.Close()

	resetUpdateCache(t)
	t.Setenv("RIGRUN_UPDATE_URL", upstream.URL)
	t.Setenv("RIGRUN_UPDATE_ENABLED", "1")
	s := &Server{}

	rec1 := httptest.NewRecorder()
	s.handleCheckUpdates(rec1, httptest.NewRequest(http.MethodGet, "/v1/admin/updates", nil))
	if rec1.Code != http.StatusBadGateway {
		t.Fatalf("first call = %d, want 502", rec1.Code)
	}

	rec2 := httptest.NewRecorder()
	s.handleCheckUpdates(rec2, httptest.NewRequest(http.MethodGet, "/v1/admin/updates", nil))
	if rec2.Code != http.StatusOK {
		t.Errorf("second call = %d, want 200 -- the failure was cached", rec2.Code)
	}
	if hits != 2 {
		t.Errorf("upstream hits = %d, want 2 -- the failed check was served from cache", hits)
	}
}

// TestUpdateCheckDisabledSaysSo: turning updates off must not masquerade as
// "you are up to date" either.
func TestUpdateCheckDisabledSaysSo(t *testing.T) {
	resetUpdateCache(t)
	t.Setenv("RIGRUN_UPDATE_ENABLED", "false")

	s := &Server{}
	rec := httptest.NewRecorder()
	s.handleCheckUpdates(rec, httptest.NewRequest(http.MethodGet, "/v1/admin/updates", nil))

	if rec.Code != http.StatusServiceUnavailable {
		t.Errorf("status code = %d, want 503", rec.Code)
	}
	var got UpdateCheckResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Status != updateStatusDisabled {
		t.Errorf("status = %q, want %q", got.Status, updateStatusDisabled)
	}
	if got.UpdateAvailable {
		t.Error("update_available = true while update checking is disabled")
	}
}
