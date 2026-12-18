// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// P0-134: the desktop maintained its own GPU detector because it had no way to
// ask the backend — and the backend's own log, on the same machine in the same
// five seconds, had the right answer. These pin the route that closes that gap.

func TestSystemHardware_AnswersWithoutACredential(t *testing.T) {
	// Onboarding's model step runs before the user has configured auth, in the
	// same pre-credential window that already reaches /health. If this route
	// needed a token, the desktop would be pushed straight back into detecting
	// hardware for itself, which is the defect.
	for _, path := range []string{"/v1/system/hardware", "/api/v1/system/hardware"} {
		if !isPublicPath(path) {
			t.Errorf("isPublicPath(%q) = false — onboarding cannot reach it before sign-in", path)
		}
	}
}

func TestSystemHardware_ReportsTheBackendsOwnDetection(t *testing.T) {
	s := &Server{}
	req := httptest.NewRequest(http.MethodGet, "/v1/system/hardware", nil)
	rec := httptest.NewRecorder()

	s.handleSystemHardware(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200. Detection failure is a described state in the body, not a status code. Body: %s", rec.Code, rec.Body.String())
	}

	var got struct {
		DetectedAt string `json:"detected_at"`
		Platform   string `json:"platform"`
		GPU        struct {
			Present    bool    `json:"present"`
			Name       string  `json:"name"`
			Type       string  `json:"type"`
			VramGB     *uint32 `json:"vram_gb"`
			VramKnown  bool    `json:"vram_known"`
			VramSource string  `json:"vram_source"`
		} `json:"gpu"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("body is not the documented shape: %v. Body: %s", err, rec.Body.String())
	}

	// Machine-independent invariants — this runs on CI boxes with no GPU too.
	if got.Platform == "" {
		t.Error("platform is empty")
	}
	if got.DetectedAt == "" {
		t.Error("detected_at is empty — a hardware answer must carry when it was taken")
	}
	if got.GPU.Type == "" {
		t.Error("gpu.type is empty; want one of nvidia|amd|apple|intel|cpu|unknown")
	}
	// THE invariant: a number and "we don't know" can never both be true.
	if !got.GPU.VramKnown && got.GPU.VramGB != nil {
		t.Errorf("vram_known=false but vram_gb=%d — a guess must not travel as a number", *got.GPU.VramGB)
	}
	if got.GPU.VramKnown && got.GPU.VramGB == nil {
		t.Error("vram_known=true but vram_gb is null")
	}
}
