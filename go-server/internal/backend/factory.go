// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"fmt"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// New creates a FullBackend from the given configuration.
// For BackendOllama, it creates an llm.Client and wraps it (optional fallback).
// For BackendLlamaCpp and BackendVLLM, it creates a LlamaCppClient — both speak
// the same OpenAI-compatible HTTP API, so vLLM reuses that client unchanged.
func New(cfg Config) (FullBackend, error) {
	switch cfg.Type {
	case BackendOllama:
		ollamaCfg := &llm.ClientConfig{
			BaseURL:       cfg.BaseURL,
			Timeout:       cfg.Timeout,
			StreamTimeout: cfg.StreamTimeout,
			DefaultModel:  cfg.DefaultModel,
			MaxRetries:    cfg.MaxRetries,
			RetryDelay:    cfg.RetryDelay,
		}
		client := llm.NewClientWithConfig(ollamaCfg)
		return WrapOllamaClient(client), nil

	case BackendLlamaCpp, BackendVLLM:
		llamaCfg := LlamaCppConfig{
			BaseURL:       cfg.BaseURL,
			DefaultModel:  cfg.DefaultModel,
			Timeout:       cfg.Timeout,
			StreamTimeout: cfg.StreamTimeout,
			MaxRetries:    cfg.MaxRetries,
			RetryDelay:    cfg.RetryDelay,
			ModelsDir:     cfg.ModelsDir,
			MaxModels:     cfg.MaxModels,
		}
		return NewLlamaCppClient(llamaCfg), nil

	default:
		return nil, fmt.Errorf("unknown backend type: %q", cfg.Type)
	}
}
