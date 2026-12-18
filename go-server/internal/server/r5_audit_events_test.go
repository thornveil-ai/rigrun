// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

func installR5AuditLogger(t *testing.T) (*security.AuditLogger, *security.AuditProtector, string) {
	t.Helper()
	dir := t.TempDir()
	keyBytes := make([]byte, 32)
	if _, err := rand.Read(keyBytes); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	keyPath := filepath.Join(dir, "audit_hmac.key")
	if err := os.WriteFile(keyPath, []byte(hex.EncodeToString(keyBytes)), 0o600); err != nil {
		t.Fatalf("write hmac key: %v", err)
	}
	t.Setenv("RIGRUN_AUDIT_HMAC_KEY_FILE", keyPath)

	logPath := filepath.Join(dir, "audit.log")
	logger, err := security.NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	protector, err := security.NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	logger.WithProtector(protector)

	prev := security.GlobalAuditLogger()
	security.SetGlobalAuditLogger(logger)
	t.Cleanup(func() {
		security.SetGlobalAuditLogger(prev)
		_ = logger.Close()
	})
	return logger, protector, logPath
}

func parseAllAuditEvents(t *testing.T, logPath string) []*security.AuditEvent {
	t.Helper()
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read audit.log: %v", err)
	}
	var events []*security.AuditEvent
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		ev, err := security.ParseAuditLogLine(line)
		if err != nil {
			t.Fatalf("ParseAuditLogLine(%q): %v", line, err)
		}
		events = append(events, ev)
	}
	return events
}

func TestR5_AuditLogRecordsApprovalsToolRunsNetworkCallsAndAirGappedToggles(t *testing.T) {
	_, protector, logPath := installR5AuditLogger(t)

	prevOffline := offline.IsOfflineMode()
	t.Cleanup(func() { offline.SetOfflineMode(prevOffline) })
	offline.SetOfflineMode(false)

	// Point HOME / USERPROFILE at temp dir so SetParanoidMode config persistence
	// does not touch the developer's real ~/.rigrun/config.toml.
	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)

	workDir := t.TempDir()
	targetFile := filepath.Join(workDir, "r5_probe.txt")

	step := 0
	mock := backend.NewMockBackend()
	mock.DefaultModel = "qwen2.5:7b"
	mock.ChatStreamWithToolsFunc = func(_ context.Context, _ string, _ []llm.Message, _ []llm.Tool, cb llm.StreamCallback) error {
		step++
		if step == 1 {
			cb(llm.StreamChunk{
				ToolCalls: []llm.ToolCall{{
					Function: llm.ToolFunction{
						Name: tools.WriteTool.Name,
						Arguments: map[string]interface{}{
							"file_path": targetFile,
							"content":   "audit test",
						},
					},
				}},
				Done: true,
			})
			return nil
		}
		cb(llm.StreamChunk{Content: "Done.", Done: true})
		return nil
	}

	// Build server WITHOUT manually calling exec.SetAuditLogger — production
	// servers must audit tool runs out of the box.
	srv := NewServerWithConfig(0, ServerConfig{
		Auth:    NoAuthConfig(),
		Backend: mock,
	})
	srv.toolExecutor.SetWorkDir(workDir)
	srv.searchEgress = func(_ context.Context, query string) (string, error) {
		return "[1] Example\n    URL: https://example.com\n    Snippet\n", nil
	}
	srv.webSearchProbeFn = func(_ context.Context, _ string) tools.WebSearchProbeResult {
		return tools.WebSearchProbeResult{
			OK:           true,
			Provider:     "DuckDuckGo",
			ResultsCount: 3,
			LatencyMs:    42,
		}
	}

	// 1. Air-gapped toggle ON then OFF.
	if err := srv.SetParanoidMode(true); err != nil {
		t.Fatalf("SetParanoidMode(true): %v", err)
	}
	if err := srv.SetParanoidMode(false); err != nil {
		t.Fatalf("SetParanoidMode(false): %v", err)
	}

	// 2. Network calls: Chat web search + Settings web-search provider test.
	if _, err := srv.performWebSearch(context.Background(), "golang latest release", security.ClassificationUnclassified); err != nil {
		t.Fatalf("performWebSearch: %v", err)
	}
	probeRec := doRequest(t, srv, http.MethodPost, "/api/v1/web-search/test", nil)
	if probeRec.Code != http.StatusOK {
		t.Fatalf("web-search/test = %d: %s", probeRec.Code, probeRec.Body.String())
	}

	// 3. Tool approval + Tool execution via agentic stream (approve in background).
	doneApprove := make(chan struct{})
	go func() {
		defer close(doneApprove)
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			srv.toolApprovalRegistry.mu.Lock()
			var callID string
			for id := range srv.toolApprovalRegistry.pending {
				callID = id
				break
			}
			srv.toolApprovalRegistry.mu.Unlock()
			if callID != "" {
				srv.toolApprovalRegistry.Deliver(callID, tools.WriteTool.Name, approvalDecision{Approved: true})
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()

	chatRec := doRequest(t, srv, http.MethodPost, "/v1/chat/completions", map[string]any{
		"model":         "qwen2.5:7b",
		"stream":        true,
		"tools_enabled": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Create r5_probe.txt"},
		},
	})
	<-doneApprove
	if chatRec.Code != http.StatusOK {
		t.Fatalf("agentic chat = %d: %s", chatRec.Code, chatRec.Body.String())
	}

	events := parseAllAuditEvents(t, logPath)
	counts := map[string]int{}
	for _, ev := range events {
		counts[ev.EventType]++
	}

	for _, want := range []string{"AIR_GAPPED_TOGGLE", "NETWORK_CALL", "TOOL_APPROVAL", "TOOL_EXECUTION"} {
		if counts[want] == 0 {
			t.Errorf("audit.log missing %s event (got counts=%v)", want, counts)
		}
	}
	if counts["AIR_GAPPED_TOGGLE"] < 2 {
		t.Errorf("expected at least 2 AIR_GAPPED_TOGGLE events (on + off), got %d", counts["AIR_GAPPED_TOGGLE"])
	}
	if counts["NETWORK_CALL"] < 2 {
		t.Errorf("expected at least 2 NETWORK_CALL events (performWebSearch + web-search/test), got %d", counts["NETWORK_CALL"])
	}

	// Verify the HMAC hash chain is intact across every line written.
	ok, issues, err := protector.VerifyChainAgainstLog(logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog error: %v", err)
	}
	if !ok || len(issues) > 0 {
		t.Fatalf("VerifyChainAgainstLog failed: ok=%v issues=%v", ok, issues)
	}
}
