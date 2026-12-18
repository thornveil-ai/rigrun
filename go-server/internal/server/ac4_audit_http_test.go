// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// P0-8. routeRequest built its AC-4 enforcer as
// NewClassificationEnforcer(nil, "route-request"), and the enforcer's block
// path begins `if auditLogger == nil { return }`. So every classification
// block on the HTTP path produced one log.Printf line on stderr and nothing
// else: no entry in the audit log, no signature, nothing VerifyIntegrity or
// the HMAC chain could ever see.
//
// This test drives the real route -- POST /v1/chat/completions over a real
// socket, with a cloud model alias and a CUI classification header -- and then
// looks for the block in the tamper-evident log. Reading the enforcer directly
// would prove nothing, because the enforcer was never broken; its construction
// on this one path was.
// It costs about a second and carries no -short skip on purpose: a control
// test that can be skipped is a control test that will be.
func TestAC4CloudBlockOverHTTPReachesTheTamperEvidentAuditLog(t *testing.T) {
	logger, protector, logPath := installProtectedAuditLogger(t)

	// A local backend so the blocked request completes normally rather than
	// erroring out for an unrelated reason.
	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	srv := NewServer(0)
	srv.mu.Lock()
	srv.backend = backend.WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      mockOllama.URL,
		DefaultModel: "gemma4:e4b",
	}))
	srv.mu.Unlock()
	srv.WithAuth(NoAuthConfig())

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	body, err := json.Marshal(ChatCompletionRequest{
		// A cloud alias is what reaches the AC-4 enforcer; "auto" takes the
		// router's own path and never constructs one.
		Model:    "cloud",
		Messages: []ChatMessage{{Role: "user", Content: "summarise the controlled unclassified rollout plan"}},
	})
	if err != nil {
		t.Fatalf("marshalling the request: %v", err)
	}

	req, err := http.NewRequest("POST", ts.URL+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("building the request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Classification", "CUI")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/chat/completions: %v", err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	// The block itself must still have happened.
	if tier := resp.Header.Get("X-Routing-Tier"); tier != "" && tier != "Local" {
		t.Errorf("X-Routing-Tier = %q for CUI on a cloud model; want Local", tier)
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("reading the audit log at %s: %v", logPath, err)
	}

	var blockLine string
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.Contains(line, "AC4_BLOCK") {
			blockLine = line
			break
		}
	}
	if blockLine == "" {
		t.Fatalf("no AC4_BLOCK record in the audit log at %s after a CUI cloud request over HTTP.\n"+
			"The block happened -- it is on stderr -- but stderr is not the audit log, is not in the HMAC chain, and is not what AC-4 requires.\nLog contents:\n%s",
			logPath, raw)
	}
	// The enforcer's session correlator must be on the record, or the entry
	// cannot be attributed to anything (AU-3).
	if !strings.Contains(blockLine, "route-request") {
		t.Errorf("AC4_BLOCK record carries no session correlator: %q", blockLine)
	}

	// And the classification that caused the block, which is the entire point
	// of an AC-4 record. This assertion could not previously be written:
	// security.AuditEvent carried the classification in Metadata and
	// ToLogLine rendered nine fields, none of them Metadata, so no audit line
	// in this product contained any metadata at all and asserting it here
	// produced a test that could not pass. The record format now carries it
	// (P0-23), so the assertion the earlier agent had to drop is back.
	if !strings.Contains(blockLine, "CUI") {
		t.Errorf("AC4_BLOCK record does not name the classification that caused the block.\n"+
			"A block with no classification on it does not answer the AC-4 question.\nrecord: %s", blockLine)
	}

	// Present as a substring is not enough — it has to be recoverable as a
	// field, from the line, with no other source consulted.
	event, err := security.ParseAuditLogLine(blockLine)
	if err != nil {
		t.Fatalf("the AC4_BLOCK record does not round-trip: %v\nrecord: %s", err, blockLine)
	}
	if got := event.Metadata["classification"]; got != "CUI" {
		t.Errorf("parsed classification = %q, want %q (record: %s)", got, "CUI", blockLine)
	}
	if got := event.Metadata["requested_tier"]; got != "Cloud" {
		t.Errorf("parsed requested_tier = %q, want %q", got, "Cloud")
	}
	if got := event.Metadata["enforced_tier"]; got != "Local" {
		t.Errorf("parsed enforced_tier = %q, want %q", got, "Local")
	}
	if event.SessionID != "route-request" {
		t.Errorf("parsed session = %q, want %q", event.SessionID, "route-request")
	}

	// Present in the file is not enough: the record has to be inside the
	// tamper-evident structures, which is the entire point of the control.
	valid, issues, err := protector.VerifyLogIntegrity()
	if err != nil {
		t.Fatalf("VerifyLogIntegrity: %v", err)
	}
	if !valid {
		t.Errorf("the HMAC chain does not verify after the AC-4 block: %v", issues)
	}

	// And the chain has to verify FROM THE FILE. VerifyLogIntegrity above only
	// checks that audit_chain.json is internally consistent — it would pass
	// just as happily against a chain describing a completely different log.
	// This re-derives every chain-linked record's EventHash from the bytes in
	// audit.log and matches them into the chain in order.
	derived, chainIssues, err := protector.VerifyChainAgainstLog(logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog: %v", err)
	}
	if !derived {
		t.Errorf("the chain cannot be re-derived from %s: %v", logPath, chainIssues)
	}

	signed, lineIssues, err := protector.VerifyLogLineSignatures(logPath)
	if err != nil {
		t.Fatalf("VerifyLogLineSignatures: %v", err)
	}
	if !signed {
		t.Errorf("the AC-4 block record is not covered by a valid line signature: %v", lineIssues)
	}

	// And the gate the compliance endpoint reads.
	if err := logger.VerifyIntegrity(); err != nil {
		t.Errorf("logger.VerifyIntegrity after the AC-4 block: %v", err)
	}
}

// THE POSITIVE CONTROL for this file (FINISH.md P3-190).
//
// Every other case here is a refusal: CUI is blocked, and construction without
// an audit logger is refused. Both pass just as happily against an enforcer
// that blocks EVERYTHING -- which is exactly the shape P0-88 found in
// ac4_data_locality_test.go, where every request was built with a local model
// alias, so cloud was unreachable and "no cloud hits" was evidence of nothing.
// check-positive-controls.mjs flags this file for precisely that reason.
//
// So: the same server, the same route, the same cloud alias, the same audit
// logger -- with no classification header. It must REACH the cloud sink, and
// the audit log must contain no AC4_BLOCK. If a future change makes cloud
// unreachable for any reason at all, this fails, and the refusal above stops
// being able to masquerade as enforcement.
func TestAC4CloudReachesTheCloudSinkWhenUnclassified(t *testing.T) {
	_, _, logPath := installProtectedAuditLogger(t)

	var cloudHits atomic.Int32
	fakeCloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudHits.Add(1)
		io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{
			"id":     "chatcmpl-positive-control",
			"object": "chat.completion",
			"choices": []map[string]any{{
				"index":         0,
				"finish_reason": "stop",
				"message":       map[string]string{"role": "assistant", "content": "paris"},
			}},
		})
	}))
	defer fakeCloud.Close()

	mockOllama := mockOllamaServer(t, defaultMockChatHandler(t))
	defer mockOllama.Close()

	srv := NewServer(0)
	srv.mu.Lock()
	srv.backend = backend.WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      mockOllama.URL,
		DefaultModel: "gemma4:e4b",
	}))
	// WithCertValidation(false) for the same reason ac4_data_locality_test.go
	// gives: the SC-17 pre-flight dials :443 unconditionally and can never
	// reach an httptest sink, so leaving it on would make cloud unreachable for
	// a reason that has nothing to do with AC-4 -- and an unreachable cloud is
	// the precise confusion this control exists to remove.
	srv.cloud = cloud.NewOpenRouterClient("test-api-key-fake").
		WithBaseURL(fakeCloud.URL).
		WithCertValidation(false)
	srv.mu.Unlock()
	srv.WithAuth(NoAuthConfig())

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	body, err := json.Marshal(ChatCompletionRequest{
		Model:    "cloud",
		Messages: []ChatMessage{{Role: "user", Content: "what is the capital of france"}},
	})
	if err != nil {
		t.Fatalf("marshalling the request: %v", err)
	}
	req, err := http.NewRequest("POST", ts.URL+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("building the request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	// No X-Classification header. That is the whole variable.

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/chat/completions: %v", err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	if got := resp.Header.Get("X-Routing-Tier"); got != "Cloud" {
		t.Fatalf("POSITIVE CONTROL FAILED: X-Routing-Tier = %q, want %q for an UNCLASSIFIED cloud alias. "+
			"Cloud is not reachable from this server, so the CUI refusal above proves nothing about AC-4.", got, "Cloud")
	}
	if n := cloudHits.Load(); n != 1 {
		t.Fatalf("POSITIVE CONTROL FAILED: the cloud sink saw %d requests, want 1. The unclassified "+
			"request never left the box, so this file cannot tell an enforced AC-4 gate from a dead route.", n)
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("reading the audit log at %s: %v", logPath, err)
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.Contains(line, "AC4_BLOCK") {
			t.Fatalf("an AC4_BLOCK record was written for an UNCLASSIFIED request: %s", line)
		}
	}
}

// TestAC4EnforcerRefusesToBuildWithoutAudit pins the fail-closed contract:
// there is no path that hands back an enforcer with no logger, because that is
// precisely the state that turned AC-4 into a print statement.
func TestAC4EnforcerRefusesToBuildWithoutAudit(t *testing.T) {
	installProtectedAuditLogger(t)

	enforcer, err := ac4Enforcer("unit")
	if err != nil {
		t.Fatalf("ac4Enforcer with a healthy logger: %v", err)
	}
	if enforcer == nil {
		t.Fatal("ac4Enforcer returned nil with no error")
	}

	// Disable the installed logger the way a failed audit subsystem would
	// leave it, and assert construction refuses rather than degrading.
	previous := security.GlobalAuditLogger()
	previous.SetEnabled(false)
	t.Cleanup(func() { previous.SetEnabled(true) })

	if _, err := ac4Enforcer("unit"); err == nil {
		t.Fatal("ac4Enforcer returned an enforcer while the audit logger was disabled; AC-4 must fail closed rather than route with no record")
	}
}

// installProtectedAuditLogger installs a process-wide audit logger with an
// HMAC chain over a temp directory, restoring the previous one afterwards.
func installProtectedAuditLogger(t *testing.T) (*security.AuditLogger, *security.AuditProtector, string) {
	t.Helper()

	dir := t.TempDir()
	keyPath := filepath.Join(dir, ".audit_hmac_key")
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	if err := os.WriteFile(keyPath, key, 0600); err != nil {
		t.Fatalf("writing the HMAC key: %v", err)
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

	previous := security.GlobalAuditLogger()
	security.SetGlobalAuditLogger(logger)
	t.Cleanup(func() {
		security.SetGlobalAuditLogger(previous)
		logger.Close()
	})

	return logger, protector, logPath
}
