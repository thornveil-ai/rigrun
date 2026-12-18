// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package llm defines RigRun's backend-neutral LLM message vocabulary
// (Message, Options, ChatRequest/Response, StreamChunk, ModelInfo, …) plus an
// Ollama HTTP client retained as an optional local fallback.
//
// The primary backend is now vLLM (OpenAI-compatible), served via the
// internal/backend LlamaCpp client; these types are the shared format every
// backend produces and consumes. The Ollama client below is kept for the
// disabled-by-default local fallback path (e.g. a laptop out of mesh range).
//
// # Key Types
//
//   - Client: HTTP client for the Ollama fallback API
//   - Message: Chat message with role, content, and optional tool calls
//   - ChatRequest: Request structure for chat completions
//   - ChatResponse: Response structure with message and metrics
//   - StreamReader: Streaming response reader with pooled resources
//
// # Usage
//
// Create a client and send a chat request:
//
//	client := ollama.NewClient("http://localhost:11434")
//	resp, err := client.Chat(ctx, ollama.ChatRequest{
//	    Model:    "gemma4:e4b",
//	    Messages: []ollama.Message{{Role: "user", Content: "Hello"}},
//	})
//
// For streaming responses:
//
//	reader, err := client.ChatStream(ctx, request)
//	for {
//	    chunk, err := reader.Next()
//	    if err == io.EOF {
//	        break
//	    }
//	    fmt.Print(chunk.Message.Content)
//	}
//
// # Performance
//
// The package includes optimized streaming with pooled StreamReader
// instances to reduce allocations in the hot path.
package llm
