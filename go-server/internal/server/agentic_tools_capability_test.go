// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

func TestAgenticRefusesAModelTheEngineSaysCannotCallTools(t *testing.T) {
	main := newRecordingBackend("main", "gemma3:4b")
	main.GetModelFunc = func(_ context.Context, name string) (*llm.ShowModelResponse, error) {
		return &llm.ShowModelResponse{
			Capabilities: []string{"completion", "vision"},
		}, nil
	}
	main.ListModelsFunc = func(_ context.Context) ([]llm.ModelInfo, error) {
		return []llm.ModelInfo{{Name: "gemma3:4b"}, {Name: "qwen2.5:7b"}}, nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:    NoAuthConfig(),
		Backend: main,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	rec := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", map[string]any{
		"model":         "gemma3:4b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "hi"},
		},
	})

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected HTTP 400 when explicit model cannot call tools, got %d: %s", rec.Code, rec.Body.String())
	}
	var problem map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
		t.Fatalf("unmarshal problem body: %v\nbody: %s", err, rec.Body.String())
	}
	if got := problem["type"]; got != "urn:rigrun:error:tools:model_cannot_call_tools" {
		t.Fatalf("problem type = %v, want urn:rigrun:error:tools:model_cannot_call_tools", got)
	}
}

func TestAgenticAutoUsesAnInstalledToolsModel(t *testing.T) {
	main := newRecordingBackend("main", "gemma3:4b")
	main.ListModelsFunc = func(_ context.Context) ([]llm.ModelInfo, error) {
		return []llm.ModelInfo{
			{Name: "gemma3:4b"},
			{Name: "qwen2.5:7b"},
		}, nil
	}
	main.GetModelFunc = func(_ context.Context, name string) (*llm.ShowModelResponse, error) {
		switch name {
		case "qwen2.5:7b":
			return &llm.ShowModelResponse{
				Capabilities: []string{"completion", "tools"},
			}, nil
		default:
			return &llm.ShowModelResponse{
				Capabilities: []string{"completion", "vision"},
			}, nil
		}
	}

	var streamedModel string
	main.ChatStreamWithToolsFunc = func(_ context.Context, model string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		streamedModel = model
		cb(llm.StreamChunk{Content: "hello", Done: true})
		return nil
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:    NoAuthConfig(),
		Backend: main,
	})
	if srv.rateLimiter != nil {
		t.Cleanup(srv.rateLimiter.Stop)
	}

	rec := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", map[string]any{
		"model":         "auto",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "hi"},
		},
	})

	if rec.Code != http.StatusOK {
		t.Fatalf("expected HTTP 200 on auto switch to installed tool-capable model, got %d: %s", rec.Code, rec.Body.String())
	}
	if streamedModel != "qwen2.5:7b" {
		t.Fatalf("ChatStreamWithTools called with %q, want %q", streamedModel, "qwen2.5:7b")
	}
}
