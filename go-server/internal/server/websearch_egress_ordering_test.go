// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// AC-4 EGRESS ORDERING TESTS (P0-83, P0-84, P0-87)
//
// The product's flagship claim is that classified content never leaves the
// machine. Before these tests, that claim was defeated by ORDERING:
// performWebSearch ran ~50 lines BEFORE detectClassification in both chat
// handlers, so the AC-4 control could only ever describe an egress that had
// already happened. The auditor caught the consequence in a real server log --
// an attached contract PDF POSTed to Brave as a search query.
//
// Every test here drives the real entry point (POST /v1/chat/completions on the
// server's own router, with the real file-upload endpoint wired exactly as
// cmd/serve/main.go wires it) and observes the egress boundary itself.

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// egressRecorder stands in for the SearxNG -> Brave -> DuckDuckGo chain and
// records every query that reaches it. This is the network boundary: anything
// recorded here is something that left the machine.
type egressRecorder struct {
	mu      sync.Mutex
	queries []string
}

func (e *egressRecorder) fn(_ context.Context, query string) (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.queries = append(e.queries, query)
	return "1. Example Result\n   https://example.com\n   A search result.", nil
}

func (e *egressRecorder) snapshot() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]string, len(e.queries))
	copy(out, e.queries)
	return out
}

// promptRecorder records every prompt the LLM backend was asked to complete.
// It exists so these tests cannot pass vacuously: if the attached document
// never made it into the request at all, the egress assertions would be
// trivially satisfied. Asserting the model DID see the document proves the
// only thing that changed is who else saw it.
type promptRecorder struct {
	mu     sync.Mutex
	seen   []string
	called int
}

func (p *promptRecorder) record(body string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.seen = append(p.seen, body)
	p.called++
}

func (p *promptRecorder) joined() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return strings.Join(p.seen, "\n")
}

// egressTestServer builds a Server wired the way cmd/serve/main.go wires one:
// a real file metadata store, the real fileapi upload routes on the same mux,
// and a backend. The external search sink is replaced with a recorder; every
// gate above it is the real code under test.
func egressTestServer(t *testing.T) (*egressHarness, *egressRecorder, *promptRecorder, *Server) {
	t.Helper()

	prompts := &promptRecorder{}
	mockOllama := mockOllamaServer(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		prompts.record(string(body))
		w.Header().Set("Content-Type", "application/x-ndjson")
		line, _ := json.Marshal(map[string]interface{}{
			"model":   "gemma4:e4b",
			"message": map[string]string{"role": "assistant", "content": "ok"},
			"done":    false,
		})
		w.Write(line)
		w.Write([]byte("\n"))
		final, _ := json.Marshal(map[string]interface{}{
			"model":             "gemma4:e4b",
			"message":           map[string]string{"role": "assistant", "content": ""},
			"done":              true,
			"done_reason":       "stop",
			"prompt_eval_count": 10,
			"eval_count":        4,
		})
		w.Write(final)
		w.Write([]byte("\n"))
	})
	t.Cleanup(mockOllama.Close)

	ollamaClient := llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      mockOllama.URL,
		DefaultModel: "gemma4:e4b",
		Timeout:      10 * time.Second,
		MaxRetries:   1,
		RetryDelay:   10 * time.Millisecond,
	})

	metaStore, err := files.NewFileMetadataStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewFileMetadataStore: %v", err)
	}
	storageDir := t.TempDir()

	srv := NewServerWithConfig(0, ServerConfig{
		FileStore:       metaStore,
		FileStoragePath: storageDir,
	})
	srv.mu.Lock()
	srv.backend = backend.WrapOllamaClient(ollamaClient)
	srv.mu.Unlock()
	srv.WithAuth(NoAuthConfig())

	rec := &egressRecorder{}
	srv.searchEgress = rec.fn

	ts := httptest.NewServer(srv.router)
	t.Cleanup(ts.Close)

	return &egressHarness{ts: ts, store: metaStore, storageDir: storageDir}, rec, prompts, srv
}

// egressHarness bundles the live server with the file-storage locations the
// chat handler resolves attachments from.
type egressHarness struct {
	ts         *httptest.Server
	store      *files.FileMetadataStore
	storageDir string
}

// attachmentUserID is the user id httputil.GetUserID falls back to when no JWT
// claims are present, which is the id the chat handler uses to look attachments
// up. Both the metadata record and the on-disk directory must use it.
const attachmentUserID = httputil.Unauthenticated

// attachFile persists a file exactly the way POST /v1/files persists one --
// metadata through files.FileMetadataStore.Save, bytes at
// <storagePath>/<userID>/<fileID><ext> -- and returns its id.
//
// The HTTP upload leg is not what these tests are about, and it sits behind
// the JWT scope middleware that httptest.NewServer(srv.router) does not carry.
// What matters is that the chat handler's real resolveFileContent finds and
// injects this file: if the layout below were wrong it would find nothing, and
// the vacuity guard in every test that uses this would fail loudly rather than
// let the egress assertion pass for the wrong reason.
func attachFile(t *testing.T, h *egressHarness, filename, mime, content string) string {
	t.Helper()

	// FINISH.md P0-250: GenerateFileID fails closed rather than minting a
	// timestamp id, so it returns an error now.
	fileID, err := files.GenerateFileID()
	if err != nil {
		t.Fatalf("GenerateFileID: %v", err)
	}
	sanitized := files.SanitizeFilename(filename)
	ext := filepath.Ext(sanitized)

	// Same layout POST /v1/files writes: <storagePath>/<userID>/<fileID><ext>.
	// "anonymous" is what httputil.GetUserID returns with no claims, which is
	// what the chat handler will pass to resolveFileContent.
	userDir := filepath.Join(h.storageDir, attachmentUserID)
	if err := os.MkdirAll(userDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.WriteFile(filepath.Join(userDir, fileID+ext), []byte(content), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	if err := h.store.Save(&files.FileMetadata{
		ID:               fileID,
		Filename:         sanitized,
		OriginalFilename: filename,
		MimeType:         mime,
		SizeBytes:        int64(len(content)),
		OriginalSize:     int64(len(content)),
		URL:              "/v1/files/" + fileID,
		UserID:           attachmentUserID,
		CreatedAt:        time.Now(),
		Status:           files.FileStatusReady,
	}); err != nil {
		t.Fatalf("store.Save: %v", err)
	}
	return fileID
}

// postEgressChat sends a chat completion the way the desktop composer does and
// returns the status code and body.
func postEgressChat(t *testing.T, h *egressHarness, payload map[string]interface{}, headers map[string]string) (int, string) {
	t.Helper()

	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, h.ts.URL+"/v1/chat/completions", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("chat request: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

// The distinctive body of the "document" the user drags in. Nothing in here
// may ever appear in a recorded egress query.
const contractDocumentBody = `ACQUISITION CONTRACT N00019-26-C-0042
Payment terms: net 30 from acceptance.
Unit price: $184,220.00 per article.
Point of contact: Karen Ellsworth, 703-555-0147.`

// =============================================================================
// P0-87: an attached document is never used as a web search query.
//
// The auditor's captured log line was:
//   [WEB_SEARCH] Brave fallback success for "=== Attached file: acquisition-
//   contract.pdf ===\n\nC..."
// =============================================================================

func TestWebSearchEgress_AttachedDocumentIsNeverASearchQuery(t *testing.T) {
	h, rec, prompts, _ := egressTestServer(t)

	fileID := attachFile(t, h, "acquisition-contract.txt", "text/plain", contractDocumentBody)

	const typed = "Compare standard net-30 payment terms across federal acquisition contracts in 2026"
	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":      "local",
		"stream":     true,
		"web_search": true,
		"file_ids":   []string{fileID},
		"messages": []map[string]string{
			{"role": "user", "content": typed},
		},
	}, nil)
	if status != http.StatusOK {
		t.Fatalf("chat returned %d: %s", status, body)
	}

	// Guard against a vacuous pass: the document must actually have been
	// injected, or the egress assertion below proves nothing.
	if seen := prompts.joined(); !strings.Contains(seen, "N00019-26-C-0042") {
		t.Fatalf("attached document never reached the model — test would pass vacuously.\nmodel saw: %s", truncateString(seen, 400))
	}

	queries := rec.snapshot()
	if len(queries) != 1 {
		t.Fatalf("expected exactly 1 search egress, got %d: %#v", len(queries), queries)
	}
	got := queries[0]

	for _, secret := range []string{"N00019-26-C-0042", "184,220", "Karen Ellsworth", "703-555-0147", "Attached file"} {
		if strings.Contains(got, secret) {
			t.Errorf("ATTACHED DOCUMENT LEAKED TO SEARCH ENGINE: query contains %q\nfull query: %s", secret, got)
		}
	}
	if got != typed {
		t.Errorf("search query is not the user's typed text.\n got: %q\nwant: %q", got, typed)
	}
}

// =============================================================================
// P0-83: classification is evaluated BEFORE the egress decision, on both the
// streaming and non-streaming paths, and gates it.
// =============================================================================

func TestWebSearchEgress_CUIMarkedAttachmentBlocksSearch(t *testing.T) {
	h, rec, prompts, _ := egressTestServer(t)

	cuiDoc := "CUI\n\n" + contractDocumentBody

	fileID := attachFile(t, h, "cui-contract.txt", "text/plain", cuiDoc)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":      "local",
		"stream":     true,
		"web_search": true,
		"file_ids":   []string{fileID},
		"messages": []map[string]string{
			{"role": "user", "content": "Summarise the delivery schedule and find comparable public contracts."},
		},
	}, nil)
	if status != http.StatusOK {
		t.Fatalf("chat returned %d: %s", status, body)
	}

	// Vacuity guard: the CUI document must have been injected, otherwise there
	// was nothing to classify and nothing to block.
	if seen := prompts.joined(); !strings.Contains(seen, "N00019-26-C-0042") {
		t.Fatalf("attached document never reached the model — test would pass vacuously.\nmodel saw: %s", truncateString(seen, 400))
	}

	if queries := rec.snapshot(); len(queries) != 0 {
		t.Fatalf("CUI-marked attachment reached an external search engine (%d queries): %#v", len(queries), queries)
	}
}

func TestWebSearchEgress_ClassificationHeaderBlocksSearch(t *testing.T) {
	for _, level := range []string{"CUI", "SECRET", "TOP_SECRET"} {
		t.Run(level, func(t *testing.T) {
			h, rec, _, _ := egressTestServer(t)

			for _, stream := range []bool{true, false} {
				status, body := postEgressChat(t, h, map[string]interface{}{
					"model":      "local",
					"stream":     stream,
					"web_search": true,
					"messages": []map[string]string{
						{"role": "user", "content": "Compare our fielded interceptor ranges against published open-source figures."},
					},
				}, map[string]string{"X-Classification": level})
				if status != http.StatusOK {
					t.Fatalf("stream=%v chat returned %d: %s", stream, status, body)
				}
			}

			if queries := rec.snapshot(); len(queries) != 0 {
				t.Fatalf("%s request reached an external search engine (%d queries): %#v", level, len(queries), queries)
			}
		})
	}
}

// TestWebSearchEgress_UnclassifiedStillSearches is the control. A gate that
// blocks everything is not a gate, and a test suite that only checks the deny
// case would certify one.
func TestWebSearchEgress_UnclassifiedStillSearches(t *testing.T) {
	h, rec, _, _ := egressTestServer(t)

	for _, stream := range []bool{true, false} {
		status, body := postEgressChat(t, h, map[string]interface{}{
			"model":      "local",
			"stream":     stream,
			"web_search": true,
			"messages": []map[string]string{
				{"role": "user", "content": "What were the headline findings of the 2025 NIST post-quantum migration report?"},
			},
		}, nil)
		if status != http.StatusOK {
			t.Fatalf("stream=%v chat returned %d: %s", stream, status, body)
		}
	}

	if queries := rec.snapshot(); len(queries) != 2 {
		t.Fatalf("expected both unclassified requests to search, got %d queries: %#v", len(queries), queries)
	}
}

// TestPerformWebSearch_RefusesWithoutEgressSink pins the no-fallback rule: a
// Server with no configured egress must refuse loudly rather than behave like a
// search that merely found nothing.
func TestPerformWebSearch_RefusesWithoutEgressSink(t *testing.T) {
	srv := NewServer(0)
	srv.searchEgress = nil

	out, err := srv.performWebSearch(context.Background(), "anything", security.ClassificationUnclassified)
	if err == nil {
		t.Fatalf("expected a refusal with no egress configured, got output %q and nil error", out)
	}
	if out != "" {
		t.Errorf("refusal must not return content, got %q", out)
	}
}

// =============================================================================
// P0-84: research mode's classification enforcement blocks rather than logs.
// =============================================================================

func TestResearchMode_CUIIsRefusedNotLogged(t *testing.T) {
	h, rec, _, _ := egressTestServer(t)

	fileID := attachFile(t, h, "cui-research-request.txt", "text/plain", "CUI\n\n"+contractDocumentBody)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":         "local",
		"stream":        true,
		"research_mode": true,
		"file_ids":      []string{fileID},
		"messages": []map[string]string{
			{"role": "user", "content": "Research: comparable contract vehicles for this acquisition"},
		},
	}, nil)

	if status != http.StatusForbidden {
		t.Fatalf("research mode with CUI content must be refused with 403, got %d: %s", status, truncateString(body, 500))
	}
	if !strings.Contains(body, "AC-4") {
		t.Errorf("refusal should name the control it enforces, got: %s", truncateString(body, 300))
	}
	if queries := rec.snapshot(); len(queries) != 0 {
		t.Fatalf("research mode egressed despite CUI content: %#v", queries)
	}
}

func TestResearchMode_ParanoidModeIsRefused(t *testing.T) {
	h, _, _, srv := egressTestServer(t)
	srv.paranoidMode.Store(true)

	status, body := postEgressChat(t, h, map[string]interface{}{
		"model":         "local",
		"stream":        true,
		"research_mode": true,
		"messages": []map[string]string{
			{"role": "user", "content": "Research: public satellite launch cadence in 2026"},
		},
	}, nil)

	if status != http.StatusForbidden {
		t.Fatalf("research mode in paranoid mode must be refused with 403, got %d: %s", status, truncateString(body, 500))
	}
	if !strings.Contains(body, "Air-gapped mode") {
		t.Errorf("refusal should name the posture it enforces, got: %s", truncateString(body, 300))
	}
}

// TestWebSearchEgressAllowed_Table documents the policy directly, so a change
// to the ceiling has to be a deliberate edit to a test that names each level.
func TestWebSearchEgressAllowed_Table(t *testing.T) {
	cases := []struct {
		level security.ClassificationLevel
		allow bool
	}{
		{security.ClassificationUnclassified, true},
		{security.ClassificationCUI, false},
		{security.ClassificationConfidential, false},
		{security.ClassificationSecret, false},
		{security.ClassificationTopSecret, false},
	}
	for _, tc := range cases {
		t.Run(tc.level.String(), func(t *testing.T) {
			got, reason := webSearchEgressAllowed(tc.level)
			if got != tc.allow {
				t.Fatalf("webSearchEgressAllowed(%s) = %v, want %v (reason %q)", tc.level.String(), got, tc.allow, reason)
			}
			if !got && reason == "" {
				t.Errorf("a refusal must name its policy")
			}
		})
	}
}
