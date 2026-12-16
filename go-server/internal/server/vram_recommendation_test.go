// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/detect"
)

// P3-240 / P0-163 — the recommendation endpoints must not answer for a machine
// nobody measured.
//
// GET /v1/models/local/recommended fed the desktop's model picker. It computed
// a VRAM budget, fell through to 0 when nothing had measured one, and handed
// that 0 to detect.RecommendModel — which answers for any integer and returned
// "gemma4:e2b" with a straight face. The desktop then rendered that card beside
// its own "GPU memory unknown, so fit was not checked" caption.

func recommendedBody(t *testing.T) map[string]interface{} {
	t.Helper()
	s := NewServer(0)
	rec := httptest.NewRecorder()
	s.handleRecommendedModel(rec, httptest.NewRequest(http.MethodGet, "/v1/models/local/recommended", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	var body map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal: %v (body %s)", err, rec.Body.String())
	}
	return body
}

// TestRecommendedModel_UnknownVramOffersNoRecommendation.
//
// REVERT CHECK: change the handler back to calling
// `detect.RecommendModel(vramMB)` unconditionally and this fails with
// "recommendation = map[...gemma4:e2b...], want null".
func TestRecommendedModel_UnknownVramOffersNoRecommendation(t *testing.T) {
	// Exactly what the CPU fallback used to return when its probe failed.
	restore := detect.SetGPUCacheForTest(&detect.GpuInfo{
		Name:       "CPU Only",
		VramGB:     4,
		VramSource: detect.VramSourceFallbackGuess,
		Type:       detect.GpuTypeCPU,
	})
	defer restore()

	body := recommendedBody(t)

	if body["recommendation"] != nil {
		t.Errorf("recommendation = %v, want null — nothing measured this machine", body["recommendation"])
	}
	if known, _ := body["recommendation_known"].(bool); known {
		t.Error("recommendation_known = true on an unmeasured machine")
	}

	gpu, ok := body["gpu"].(map[string]interface{})
	if !ok {
		t.Fatalf("gpu block missing: %v", body["gpu"])
	}
	if gpu["vram_gb"] != nil {
		t.Errorf("gpu.vram_gb = %v, want null — a guess must not travel as a number", gpu["vram_gb"])
	}
	if k, _ := gpu["vram_known"].(bool); k {
		t.Error("gpu.vram_known = true for a fallback guess")
	}
	if gpu["vram_source"] != string(detect.VramSourceFallbackGuess) {
		t.Errorf("gpu.vram_source = %v, want %q — the guess is still NAMED",
			gpu["vram_source"], detect.VramSourceFallbackGuess)
	}
}

// TestRecommendedModel_MeasuredVramStillRecommends is the other direction.
// Refusing to answer for an unknown machine must not cost a known machine its
// recommendation.
func TestRecommendedModel_MeasuredVramStillRecommends(t *testing.T) {
	restore := detect.SetGPUCacheForTest(&detect.GpuInfo{
		Name:       "AMD Radeon RX 9070 XT",
		VramGB:     16,
		VramSource: detect.VramSourceWindowsRegistry,
		Type:       detect.GpuTypeAmd,
	})
	defer restore()

	body := recommendedBody(t)

	rec, ok := body["recommendation"].(map[string]interface{})
	if !ok {
		t.Fatalf("recommendation = %v, want a model for a measured 16 GB card", body["recommendation"])
	}
	if rec["model_name"] == "" || rec["model_name"] == nil {
		t.Errorf("recommendation carries no model name: %v", rec)
	}
	if known, _ := body["recommendation_known"].(bool); !known {
		t.Error("recommendation_known = false for a measured machine")
	}

	gpu := body["gpu"].(map[string]interface{})
	if k, _ := gpu["vram_known"].(bool); !k {
		t.Error("gpu.vram_known = false for a registry reading")
	}
	if v, _ := gpu["vram_gb"].(float64); v != 16 {
		t.Errorf("gpu.vram_gb = %v, want 16", gpu["vram_gb"])
	}
}

// TestLocalModelStatus_UnknownVramCarriesNoNumber. The second endpoint
// describing the same GPU. Two endpoints must not disagree about whether the
// machine's size is a fact.
func TestLocalModelStatus_UnknownVramCarriesNoNumber(t *testing.T) {
	restore := detect.SetGPUCacheForTest(&detect.GpuInfo{
		Name:       "CPU Only",
		VramSource: detect.VramSourceProbeFailed,
		Type:       detect.GpuTypeCPU,
	})
	defer restore()

	s := NewServer(0)
	rec := httptest.NewRecorder()
	s.handleLocalModelStatus(rec, httptest.NewRequest(http.MethodGet, "/v1/models/local/status", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	var body map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}

	gpu, ok := body["gpu"].(map[string]interface{})
	if !ok {
		t.Fatalf("gpu block missing: %v", body["gpu"])
	}
	if gpu["vram_gb"] != nil {
		t.Errorf("gpu.vram_gb = %v, want null", gpu["vram_gb"])
	}
	if k, _ := gpu["vram_known"].(bool); k {
		t.Error("gpu.vram_known = true after a failed probe")
	}
}

func TestListLocalModels_IncludesDetectedGPUCapacity(t *testing.T) {
	restore := detect.SetGPUCacheForTest(&detect.GpuInfo{
		Name:       "AMD Radeon RX 9070 XT",
		VramGB:     16,
		VramSource: detect.VramSourceWindowsRegistry,
		Type:       detect.GpuTypeAmd,
	})
	defer restore()

	mock := backend.NewMockBackend()
	s := NewServerWithConfig(0, ServerConfig{Backend: mock})
	rec := httptest.NewRecorder()
	s.handleListLocalModels(rec, httptest.NewRequest(http.MethodGet, "/v1/models/local", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var body map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	gpu, ok := body["gpu"].(map[string]interface{})
	if !ok {
		t.Fatalf("GET /v1/models/local missing gpu block: %v", body)
	}
	if k, _ := gpu["vram_known"].(bool); !k {
		t.Error("gpu.vram_known = false for RX 9070 XT registry reading")
	}
	if v, _ := gpu["vram_gb"].(float64); v != 16 {
		t.Errorf("gpu.vram_gb = %v, want 16", gpu["vram_gb"])
	}
}
