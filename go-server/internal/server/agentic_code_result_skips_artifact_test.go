// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// A turn that asks for a result from running code gets the code tool and no
// artifact protocol; a turn that asks for code to keep gets the reverse.
func TestCodeResultTurnSkipsArtifactProtocol(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())

	mock := backend.NewMockBackend()
	reg := tools.NewRegistry()
	exec := tools.NewExecutor(reg)
	exec.SetWorkDir(t.TempDir())
	srv := NewServerWithConfig(0, ServerConfig{Backend: mock, ToolRegistry: reg, ToolExecutor: exec})

	codeTool := []*tools.Tool{tools.CodeInterpreterTool}
	const dartThrows = "Use Python to simulate 2,000,000 random dart throws at a unit square, estimate pi from the " +
		"fraction that land inside the quarter circle, and report the estimate and its error against math.pi."
	cases := []struct {
		name         string
		query        string
		offered      []*tools.Tool
		wantArtifact bool
		wantTools    bool
	}{
		{
			name:         "result from code, code tool offered",
			query:        dartThrows,
			offered:      codeTool,
			wantArtifact: false,
			wantTools:    true,
		},
		{
			name:         "code to keep",
			query:        "Write a thread-safe LRU cache in Python with O(1) get and put",
			offered:      codeTool,
			wantArtifact: true,
			wantTools:    false,
		},
		{
			name:         "result from code, but no code tool to run it",
			query:        dartThrows,
			offered:      nil,
			wantArtifact: true,
			wantTools:    false,
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := &ChatCompletionRequest{
				ConversationID: "conv_code_result_test",
				Messages:       []ChatMessage{{Role: "user", Content: c.query}},
			}
			r := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
			nonce, kept := srv.prepareAgenticArtifactTurn(r, req, c.query, "gemma4:12b", c.offered, false)
			if got := nonce != ""; got != c.wantArtifact {
				t.Errorf("artifact protocol offered = %v, want %v", got, c.wantArtifact)
			}
			if got := len(kept) > 0; got != c.wantTools {
				t.Errorf("tools kept = %v, want %v", got, c.wantTools)
			}
		})
	}
}
