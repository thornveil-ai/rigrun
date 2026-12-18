// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"os"
	"strconv"
	"strings"
	"time"
)

// Config holds configuration for a backend instance.
type Config struct {
	// Type selects the backend implementation (ollama or llamacpp).
	Type BackendType

	// BaseURL is the backend server's HTTP base URL.
	BaseURL string

	// DefaultModel is the model to use when none is specified.
	DefaultModel string

	// Timeout for non-streaming requests.
	Timeout time.Duration

	// StreamTimeout for establishing streaming connections.
	StreamTimeout time.Duration

	// MaxRetries for transient connection failures.
	MaxRetries int

	// RetryDelay between retry attempts.
	RetryDelay time.Duration

	// ModelsDir is the directory containing GGUF models (llama.cpp only).
	ModelsDir string

	// MaxModels is the maximum number of models to load concurrently (llama.cpp only).
	MaxModels int
}

// DefaultConfig returns the default configuration targeting vLLM (OpenAI-compatible).
// The BaseURL is a localhost placeholder; production sets the real (remote) vLLM
// endpoint via RIGRUN_BACKEND_URL — the endpoint is never committed to the repo.
func DefaultConfig() Config {
	return Config{
		Type:         BackendVLLM,
		BaseURL:      "http://127.0.0.1:8000",
		DefaultModel: "gemma-4-31b-abliterated",
		// Non-streaming timeout. 30s was far too aggressive for the local
		// inference this config governs.
		//
		// A reasoning model returns NOTHING until it has finished thinking, so
		// the whole thinking pass has to fit inside this window — and on a hard
		// question that is minutes, not seconds. With MaxRetries=3 the failure
		// presented as a ~92s hang followed by:
		//
		//   REQUEST_ERROR | llamacpp: request failed: context deadline exceeded
		//                   (Client.Timeout exceeded while awaiting headers)
		//
		// three 30s attempts, each killed mid-thought. Worse, retrying makes it
		// strictly worse: the model restarts its reasoning from scratch every
		// time, so the request can never succeed no matter how many attempts
		// it gets.
		//
		// This is a LOCAL backend. There is no meter and no per-token cost —
		// the only thing a short timeout buys is a guaranteed failure on the
		// hard questions that most need the compute. Lower it via
		// RIGRUN_BACKEND_TIMEOUT if fronting something metered.
		//
		// Streaming is unaffected: headers arrive immediately, so StreamTimeout
		// stays tight to catch a genuinely dead upstream.
		// Matches server.DefaultOllamaTimeout (30m). These are two layers of
		// the same bound — the HTTP client deadline and the handler's context
		// deadline — and whichever is smaller wins. Leaving them at 10m and
		// 30m meant the documented 30m ceiling was a fiction; the client cut
		// the generation at 10. Keep them in step, and lower BOTH via
		// RIGRUN_BACKEND_TIMEOUT / RIGRUN_GENERATION_TIMEOUT when fronting
		// something metered.
		Timeout:       30 * time.Minute,
		StreamTimeout: 5 * time.Second,
		MaxRetries:    3,
		RetryDelay:    1 * time.Second,
		MaxModels:     4,
	}
}

// ConfigFromEnv reads configuration from environment variables, falling back
// to DefaultConfig() for any values not set.
//
// Environment variables:
//
//	RIGRUN_MODEL_BACKEND   - "vllm", "llamacpp", or "ollama" (default: "vllm")
//	RIGRUN_BACKEND_URL     - backend server URL
//	RIGRUN_DEFAULT_MODEL   - default model name
//	RIGRUN_BACKEND_TIMEOUT - non-streaming timeout (Go duration string)
//	RIGRUN_STREAM_TIMEOUT  - streaming timeout (Go duration string)
//	RIGRUN_MAX_RETRIES     - max retry count
//	RIGRUN_RETRY_DELAY     - delay between retries (Go duration string)
//	RIGRUN_MODELS_DIR      - GGUF model directory (llama.cpp)
//	RIGRUN_MAX_MODELS      - max concurrent models (llama.cpp)
func ConfigFromEnv() Config {
	cfg := DefaultConfig()

	if v := os.Getenv("RIGRUN_MODEL_BACKEND"); v != "" {
		switch strings.ToLower(v) {
		case "vllm":
			cfg.Type = BackendVLLM
		case "llamacpp", "llama.cpp", "llama-cpp":
			cfg.Type = BackendLlamaCpp
		case "ollama":
			cfg.Type = BackendOllama
		default:
			// Unknown value: keep the DefaultConfig type (vLLM) rather than
			// silently falling back to a local runner.
		}
	}

	if v := os.Getenv("RIGRUN_BACKEND_URL"); v != "" {
		cfg.BaseURL = v
	} else if cfg.Type == BackendLlamaCpp {
		// Default llama.cpp server URL when no explicit URL is provided.
		cfg.BaseURL = "http://127.0.0.1:8080"
	} else if cfg.Type == BackendOllama {
		// Default Ollama URL. Without this, selecting the Ollama backend but
		// omitting RIGRUN_BACKEND_URL leaves the vLLM default (:8000) and the
		// server talks to the wrong (nonexistent) engine.
		cfg.BaseURL = "http://127.0.0.1:11434"
	}

	if v := os.Getenv("RIGRUN_DEFAULT_MODEL"); v != "" {
		cfg.DefaultModel = v
	}

	if v := os.Getenv("RIGRUN_BACKEND_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			cfg.Timeout = d
		}
	}

	if v := os.Getenv("RIGRUN_STREAM_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			cfg.StreamTimeout = d
		}
	}

	if v := os.Getenv("RIGRUN_MAX_RETRIES"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			cfg.MaxRetries = n
		}
	}

	if v := os.Getenv("RIGRUN_RETRY_DELAY"); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			cfg.RetryDelay = d
		}
	}

	if v := os.Getenv("RIGRUN_MODELS_DIR"); v != "" {
		cfg.ModelsDir = v
	}

	if v := os.Getenv("RIGRUN_MAX_MODELS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			cfg.MaxModels = n
		}
	}

	return cfg
}
