// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHandleModelCapabilities_ToolCapableModel(t *testing.T) {
	t.Parallel()

	s := &Server{}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/models/{name}/capabilities", s.handleModelCapabilities)

	req := httptest.NewRequest("GET", "/v1/models/gemma4/capabilities", nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var caps ModelCapabilities
	if err := json.Unmarshal(w.Body.Bytes(), &caps); err != nil {
		t.Fatalf("decode response: %v", err)
	}

	// P3-2688: Tools is a *bool. gemma4 IS catalogued, so the answer is a
	// real boolean and this assertion is unchanged in meaning.
	if caps.Tools == nil || !*caps.Tools {
		t.Errorf("expected Tools=true for gemma4, got %v", caps.Tools)
	}
}

func TestHandleModelCapabilities_UncataloguedModel(t *testing.T) {
	t.Parallel()

	s := &Server{}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/models/{name}/capabilities", s.handleModelCapabilities)

	req := httptest.NewRequest("GET", "/v1/models/tinyllama/capabilities", nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var caps ModelCapabilities
	if err := json.Unmarshal(w.Body.Bytes(), &caps); err != nil {
		t.Fatalf("decode response: %v", err)
	}

	// P3-2688 -- THIS ASSERTION USED TO BE THE DEFECT. `tinyllama` is not in
	// toolSupportedModels at all, so the old `Tools=false` was not a finding
	// about tinyllama; it was the zero value of a lookup that had missed, and
	// the endpoint published it with the confidence of a catalogued answer.
	// The honest answer for a model nobody has catalogued is null.
	if caps.Tools != nil {
		t.Errorf("expected Tools=null for the uncatalogued tinyllama, got %v", *caps.Tools)
	}
}

func TestHandleModelCapabilities_MissingName(t *testing.T) {
	t.Parallel()

	s := &Server{}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/models/{name}/capabilities", s.handleModelCapabilities)

	req := httptest.NewRequest("GET", "/v1/models//capabilities", nil)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)

	// Empty path param should get a validation error.
	if w.Code == http.StatusOK {
		t.Error("expected non-200 for missing model name")
	}
}
