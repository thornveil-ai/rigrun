// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNew_Ollama(t *testing.T) {
	t.Parallel()

	cfg := DefaultConfig()
	cfg.Type = BackendOllama

	b, err := New(cfg)
	require.NoError(t, err)
	require.NotNil(t, b)

	assert.Equal(t, BackendOllama, b.Type())

	// Verify concrete type
	adapter, ok := b.(*OllamaAdapter)
	require.True(t, ok, "expected *OllamaAdapter")
	assert.NotNil(t, adapter.Inner())
}

func TestNew_LlamaCpp(t *testing.T) {
	t.Parallel()

	cfg := DefaultConfig()
	cfg.Type = BackendLlamaCpp
	cfg.BaseURL = "http://127.0.0.1:8080"

	b, err := New(cfg)
	require.NoError(t, err)
	require.NotNil(t, b)

	assert.Equal(t, BackendLlamaCpp, b.Type())

	// Verify concrete type
	_, ok := b.(*LlamaCppClient)
	require.True(t, ok, "expected *LlamaCppClient")
}

func TestNew_VLLM(t *testing.T) {
	t.Parallel()

	cfg := DefaultConfig()
	cfg.Type = BackendVLLM
	cfg.BaseURL = "http://127.0.0.1:8000"

	b, err := New(cfg)
	require.NoError(t, err)
	require.NotNil(t, b)

	// vLLM reuses the OpenAI-compatible LlamaCpp client, so the concrete type
	// (and its self-reported Type()) is the shared OpenAI-compat client.
	_, ok := b.(*LlamaCppClient)
	require.True(t, ok, "expected *LlamaCppClient for vLLM")
	assert.Equal(t, BackendLlamaCpp, b.Type())
}

func TestNew_Unknown(t *testing.T) {
	t.Parallel()

	cfg := DefaultConfig()
	cfg.Type = BackendType("bogus-backend")

	b, err := New(cfg)
	assert.Nil(t, b)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown backend type")
	assert.Contains(t, err.Error(), "bogus-backend")
}

func TestNew_EmptyType(t *testing.T) {
	t.Parallel()

	cfg := DefaultConfig()
	cfg.Type = BackendType("")

	b, err := New(cfg)
	assert.Nil(t, b)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown backend type")
}
