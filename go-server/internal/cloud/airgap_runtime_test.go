// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cloud

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

func TestNoCloudRequestLeavesWhileTheSwitchIsOn(t *testing.T) {
	prev := offline.IsOfflineMode()
	offline.SetOfflineMode(true)
	t.Cleanup(func() { offline.SetOfflineMode(prev) })

	var hits atomic.Int64
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"anthropic/claude-3.5-haiku"}],"choices":[{"message":{"content":"hi"}}]}`))
	}))
	defer ts.Close()

	c := NewOpenRouterClient("sk-or-v1-test").
		WithBaseURL(ts.URL).
		WithCertValidation(false).
		WithMaxRetries(1)
	c.httpClient = ts.Client()

	// Seed cachedModels too so we verify ListModels checks offline BEFORE returning a cached list.
	c.cachedModels = []ModelInfo{{ID: "cached/model", Name: "Cached"}}

	if _, err := c.ListModels(context.Background()); !errors.Is(err, offline.ErrCloudBlocked) {
		t.Errorf("ListModels error = %v, want wrap of offline.ErrCloudBlocked", err)
	}
	if _, err := c.Chat(context.Background(), []ChatMessage{{Role: "user", Content: "hi"}}); !errors.Is(err, offline.ErrCloudBlocked) {
		t.Errorf("Chat error = %v, want wrap of offline.ErrCloudBlocked", err)
	}
	if got := hits.Load(); got != 0 {
		t.Fatalf("cloud server received %d requests while Air-gapped was on, want 0", got)
	}
}
