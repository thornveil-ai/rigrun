// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

func TestSetDefaultModelChangesTheRunningDefault(t *testing.T) {
	srv := NewServer(0)
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ListModelsFunc = func(ctx context.Context) ([]llm.ModelInfo, error) {
		return []llm.ModelInfo{
			{Name: "qwen2.5:7b"},
			{Name: "gemma3:4b"},
		}, nil
	}
	srv.mu.Lock()
	srv.backend = mock
	srv.mu.Unlock()

	doPut := func(path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPut, path, bytes.NewBufferString(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		srv.router.ServeHTTP(w, req)
		return w
	}

	res := doPut("/v1/models/default", `{"model":"gemma3:4b"}`)
	if res.Code != http.StatusOK {
		t.Fatalf("PUT /v1/models/default status = %d, want 200; body=%s", res.Code, res.Body.String())
	}
	var payload struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if payload.Model != "gemma3:4b" {
		t.Errorf("response model = %q, want %q", payload.Model, "gemma3:4b")
	}
	if got := srv.backend.GetDefaultModel(); got != "gemma3:4b" {
		t.Fatalf("srv.backend.GetDefaultModel() = %q, want %q", got, "gemma3:4b")
	}

	// Uninstalled tag answers 404 and leaves the running default unchanged.
	resMissing := doPut("/v1/models/default", `{"model":"nonexistent:99b"}`)
	if resMissing.Code != http.StatusNotFound {
		t.Fatalf("PUT /v1/models/default with missing tag status = %d, want 404; body=%s", resMissing.Code, resMissing.Body.String())
	}
	if got := srv.backend.GetDefaultModel(); got != "gemma3:4b" {
		t.Fatalf("default model changed after 404 to %q, want %q", got, "gemma3:4b")
	}

	// Empty tag answers 400.
	resEmpty := doPut("/api/v1/models/default", `{"model":"  "}`)
	if resEmpty.Code != http.StatusBadRequest {
		t.Fatalf("PUT /api/v1/models/default with empty tag status = %d, want 400", resEmpty.Code)
	}
}
