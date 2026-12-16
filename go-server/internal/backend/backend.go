// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package backend defines tiered interfaces for model inference backends.
// Consumers depend on the narrowest interface they need (InferenceBackend,
// StreamingBackend, or FullBackend) rather than a concrete *llm.Client.
// This enables swapping between Ollama, llama.cpp server, or test mocks
// without modifying consumer code.
package backend

import (
	"context"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// BackendType identifies the inference backend implementation.
type BackendType string

const (
	// BackendOllama targets the Ollama HTTP API. Retained as an optional,
	// disabled-by-default local fallback (e.g. a laptop out of mesh range).
	BackendOllama BackendType = "ollama"

	// BackendLlamaCpp targets a llama.cpp server (OpenAI-compatible API).
	BackendLlamaCpp BackendType = "llamacpp"

	// BackendVLLM targets a vLLM server. vLLM exposes the same OpenAI-compatible
	// HTTP API (/v1/chat/completions, /v1/models, SSE) as llama.cpp, so it reuses
	// the LlamaCpp client unchanged — this constant exists to make the production
	// default explicit. This is the default backend (remote Gemma 4 31B).
	BackendVLLM BackendType = "vllm"
)

// TIER 1: InferenceBackend — minimum interface for chat/generate

// InferenceBackend is the minimum interface required for non-streaming
// inference: chat, generate, embeddings, and basic model queries.
type InferenceBackend interface {
	// Type returns the backend implementation type.
	Type() BackendType

	// HealthCheck verifies the backend server is reachable.
	HealthCheck(ctx context.Context) error

	// Chat sends a non-streaming chat request.
	Chat(ctx context.Context, model string, messages []llm.Message) (*llm.ChatResponse, error)

	// ChatWithOptions sends a non-streaming chat request with custom options.
	ChatWithOptions(ctx context.Context, model string, messages []llm.Message, opts *llm.Options) (*llm.ChatResponse, error)

	// ChatWithFormat sends a non-streaming chat request with custom options and a format constraint.
	ChatWithFormat(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, format string) (*llm.ChatResponse, error)

	// Generate sends a single-prompt generate request (non-streaming).
	Generate(ctx context.Context, req llm.GenerateRequest) (*llm.GenerateResponse, error)

	// GenerateEmbedding creates an embedding vector for the given text.
	GenerateEmbedding(ctx context.Context, model string, text string) ([]float64, error)

	// GetDefaultModel returns the current default model name.
	GetDefaultModel() string

	// SetModel updates the default model.
	SetModel(model string)

	// ModelExists checks if a model is available locally.
	ModelExists(ctx context.Context, model string) bool
}

// TIER 2: StreamingBackend — adds streaming chat

// StreamingBackend extends InferenceBackend with streaming chat methods.
type StreamingBackend interface {
	InferenceBackend

	// ChatStream sends a streaming chat request, calling the callback for each chunk.
	ChatStream(ctx context.Context, model string, messages []llm.Message, callback llm.StreamCallback) error

	// ChatStreamWithOptions sends a streaming chat request with custom options.
	ChatStreamWithOptions(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, callback llm.StreamCallback) error

	// ChatStreamWithThinking sends a streaming chat request with native thinking enabled.
	ChatStreamWithThinking(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, callback llm.StreamCallback) error

	// ChatStreamWithTools sends a streaming chat request with tool definitions.
	ChatStreamWithTools(ctx context.Context, model string, messages []llm.Message, tools []llm.Tool, callback llm.StreamCallback) error

	// ChatStreamChan returns a channel of streaming chunks.
	ChatStreamChan(ctx context.Context, model string, messages []llm.Message) <-chan llm.StreamChunk
}

// TIER 3: ModelManager — model lifecycle

// ModelManager provides model listing, inspection, and lifecycle management.
type ModelManager interface {
	// ListModels retrieves all available models.
	ListModels(ctx context.Context) ([]llm.ModelInfo, error)

	// GetModel retrieves information about a specific model.
	GetModel(ctx context.Context, name string) (*llm.ShowModelResponse, error)

	// ListRunningModels returns models currently loaded in memory.
	ListRunningModels(ctx context.Context) ([]llm.RunningModel, error)

	// IsModelLoaded checks if a specific model is currently loaded in VRAM.
	IsModelLoaded(ctx context.Context, modelName string) (bool, error)

	// FindFastestLoadedModel returns the name of the smallest loaded model.
	FindFastestLoadedModel(ctx context.Context) string

	// UnloadModel forces a model out of VRAM.
	UnloadModel(ctx context.Context, model string) error
}

// OPTIONAL INTERFACES — type-assert to check support

// ModelRegistrar registers new models (e.g., fine-tuned GGUF models).
// Ollama supports this via its /api/create endpoint.
type ModelRegistrar interface {
	// RegisterModel registers a model using a Modelfile definition.
	RegisterModel(ctx context.Context, name string, modelfileContent string) error
}

// ModelPuller downloads and deletes models from a registry.
// This is Ollama-specific; llama.cpp does not support model pulls.
type ModelPuller interface {
	// PullModel downloads a model, calling the callback for progress updates.
	PullModel(ctx context.Context, name string, callback func(llm.PullProgress)) error

	// DeleteModel removes a model from local storage.
	DeleteModel(ctx context.Context, name string) error
}

// ProcessManager provides start/stop lifecycle for the backend server process.
// Ollama supports this; llama.cpp requires external process management.
type ProcessManager interface {
	// EnsureRunning checks if the server is running and starts it if not.
	EnsureRunning(ctx context.Context) error

	// StartServer starts the backend server process.
	StartServer(ctx context.Context) error

	// CheckRunning verifies the server is reachable.
	CheckRunning(ctx context.Context) error
}

// COMPOSITE INTERFACE

// FullBackend combines streaming inference and model management.
// Consumers that need the broadest set of capabilities should use this.
type FullBackend interface {
	StreamingBackend
	ModelManager
}
