// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

type tripTrap struct {
	called bool
}

func (tr *tripTrap) RoundTrip(*http.Request) (*http.Response, error) {
	tr.called = true
	return nil, http.ErrAbortHandler
}

func TestARoleOnAnotherHostIsRefusedWhileTheSwitchIsOn(t *testing.T) {
	prev := offline.IsOfflineMode()
	offline.SetOfflineMode(true)
	t.Cleanup(func() { offline.SetOfflineMode(prev) })

	trap := &tripTrap{}
	remoteClient := &Client{httpClient: &http.Client{Transport: trap}}
	_, err := remoteClient.Complete(
		context.Background(),
		Endpoint{BaseURL: "https://openrouter.ai/api", Model: "anthropic/claude-3.5-sonnet", APIKey: "k"},
		[]Message{{Role: "user", Content: "hi"}},
		CallOptions{},
	)
	if err == nil {
		t.Fatal("expected Complete against openrouter.ai to be refused while Air-gapped")
	}
	if trap.called {
		t.Fatal("HTTP transport was called for openrouter.ai while Air-gapped was on")
	}
}

func TestALoopbackRoleSucceedsWhileTheSwitchIsOn(t *testing.T) {
	prev := offline.IsOfflineMode()
	offline.SetOfflineMode(true)
	t.Cleanup(func() { offline.SetOfflineMode(prev) })

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"local ok"}}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`))
	}))
	defer localSrv.Close()

	localClient := &Client{httpClient: localSrv.Client()}
	res, err := localClient.Complete(
		context.Background(),
		Endpoint{BaseURL: localSrv.URL, Model: "qwen2.5:7b"},
		[]Message{{Role: "user", Content: "hi"}},
		CallOptions{},
	)
	if err != nil {
		t.Fatalf("loopback endpoint was refused while Air-gapped: %v", err)
	}
	if res.Content != "local ok" {
		t.Fatalf("unexpected loopback content %q", res.Content)
	}
}
