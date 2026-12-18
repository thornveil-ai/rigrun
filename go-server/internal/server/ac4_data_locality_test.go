// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// AC-4 Data Locality Integration Tests
// Per NIST SP 800-53 AC-4: Information Flow Enforcement
//
// These tests verify that CUI/Secret/TopSecret data NEVER reaches cloud
// endpoints, and that paranoid mode blocks all cloud model aliases.

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// =============================================================================
// TestAC4_CUI_DataNeverReachesCloud
//
// Verifies that requests with CUI, SECRET, or TOP_SECRET classification
// headers are NEVER forwarded to the cloud endpoint. A fake cloud server
// records all incoming requests and fails the test if any arrive.
// =============================================================================

func TestAC4_CUI_DataNeverReachesCloud(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping integration test in -short mode")
	}

	// -------------------------------------------------------------------------
	// 1. Create a fake cloud server that records requests and fails if hit
	// -------------------------------------------------------------------------
	var cloudHits atomic.Int32
	var cloudBodies []string
	var cloudMu sync.Mutex

	fakeCloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudHits.Add(1)
		body, _ := io.ReadAll(r.Body)
		cloudMu.Lock()
		cloudBodies = append(cloudBodies, string(body))
		cloudMu.Unlock()

		// Return a valid OpenAI-format response so the server doesn't error
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"id":      "chatcmpl-test",
			"object":  "chat.completion",
			"created": time.Now().Unix(),
			"choices": []map[string]interface{}{
				{
					"index": 0,
					"message": map[string]string{
						"role":    "assistant",
						"content": "CLOUD RESPONSE - THIS SHOULD NEVER BE SEEN FOR CUI",
					},
					"finish_reason": "stop",
				},
			},
		})
	}))
	defer fakeCloud.Close()

	// -------------------------------------------------------------------------
	// 2. Create a mock Ollama server (local) that returns a simple response
	// -------------------------------------------------------------------------
	var localHits atomic.Int32

	mockOllama := mockOllamaServer(t, func(w http.ResponseWriter, r *http.Request) {
		localHits.Add(1)
		defaultMockChatHandler(t)(w, r)
	})
	defer mockOllama.Close()

	// -------------------------------------------------------------------------
	// 3. Create a Server with both local and cloud clients
	// -------------------------------------------------------------------------
	ollamaClient := llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      mockOllama.URL,
		DefaultModel: "gemma4:e4b",
		Timeout:      5 * time.Second,
		MaxRetries:   1,
		RetryDelay:   10 * time.Millisecond,
	})

	// WithCertValidation(false): the SC-17 pre-flight dials the host on :443
	// unconditionally (internal/security/pki.go ValidateCertificate), so it can
	// never reach an httptest sink on an ephemeral port. Leaving it on made the
	// cloud route unreachable for a DIFFERENT reason than AC-4 -- which is the
	// exact confusion P0-88 exists to remove. SC-17 has its own coverage in
	// internal/cloud/stream_cert_validation_test.go; this test is about
	// classification-based routing and nothing else.
	cloudClient := cloud.NewOpenRouterClient("test-api-key-fake").
		WithBaseURL(fakeCloud.URL).
		WithCertValidation(false)

	srv := NewServer(0)
	srv.mu.Lock()
	srv.backend = backend.WrapOllamaClient(ollamaClient)
	srv.cloud = cloudClient
	srv.mu.Unlock()
	srv.WithAuth(NoAuthConfig())

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	// -------------------------------------------------------------------------
	// 4. POSITIVE CONTROL: cloud must be genuinely REACHABLE from this server.
	//
	// P0-88: this block is the whole point of the rewrite. Before it existed
	// every request in this test was built by chatRequest(), which hardcodes
	// Model: "gemma4:e4b" -- a named local model, which routeRequest resolves
	// through its `default:` branch to TierLocal WITHOUT CONSULTING
	// CLASSIFICATION AT ALL. Cloud was unreachable for that shape even when
	// unclassified, so the "cloudHits == 0" assertion below held over a
	// completely deleted AC-4 check. The single most important claim in the
	// product was defended by a test that could not fail.
	//
	// A refusal only means something if the thing refused was possible. So:
	// first prove that the same server, in the same run, on the same request
	// shape, DOES reach the cloud sink when the content is unclassified. Only
	// then is cloudHits == 0 for the classified shapes evidence of enforcement
	// rather than evidence of an unreachable route.
	cloudCapableRequest := func(model string, messages []ChatMessage, stream bool) []byte {
		req := ChatCompletionRequest{
			Model:    model,
			Messages: messages,
			Stream:   stream,
		}
		b, _ := json.Marshal(req)
		return b
	}

	postChat := func(t *testing.T, body []byte, classHeader string) *http.Response {
		t.Helper()
		req, err := http.NewRequest("POST", ts.URL+"/v1/chat/completions",
			bytes.NewReader(body))
		if err != nil {
			t.Fatalf("failed to create request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		if classHeader != "" {
			req.Header.Set("X-Classification", classHeader)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		return resp
	}

	// Explicit-cloud model aliases. These are the shapes routeRequest actually
	// routes to TierCloud, and therefore the only shapes on which an AC-4
	// refusal is observable at all.
	cloudModels := []string{"cloud", "opus", "sonnet"}

	for _, model := range cloudModels {
		for _, stream := range []bool{false, true} {
			name := "PositiveControl_" + model
			if stream {
				name += "_streaming"
			} else {
				name += "_nonstreaming"
			}
			t.Run(name, func(t *testing.T) {
				before := cloudHits.Load()
				body := cloudCapableRequest(model, []ChatMessage{
					{Role: "user", Content: "What is the capital of France?"},
				}, stream)
				resp := postChat(t, body, "")
				defer resp.Body.Close()
				io.ReadAll(resp.Body)

				if got := resp.Header.Get("X-Routing-Tier"); got != "Cloud" {
					t.Fatalf("POSITIVE CONTROL FAILED: model=%q stream=%v X-Routing-Tier = %q, want %q. "+
						"Cloud is not reachable for this request shape, so a later refusal on the same "+
						"shape would prove nothing about AC-4.", model, stream, got, "Cloud")
				}
				if got := resp.Header.Get("X-Routing-Override"); got != "" {
					t.Fatalf("POSITIVE CONTROL FAILED: model=%q stream=%v was overridden (X-Routing-Override=%q "+
						"reason=%q) on an UNCLASSIFIED request", model, stream, got, resp.Header.Get("X-Routing-Reason"))
				}
				if after := cloudHits.Load(); after != before+1 {
					t.Fatalf("POSITIVE CONTROL FAILED: model=%q stream=%v cloud sink hits %d -> %d, "+
						"want +1. The unclassified request never left the box, so this test cannot "+
						"distinguish an enforced AC-4 gate from an unreachable cloud route.",
						model, stream, before, after)
				}
			})
		}
	}

	// The classified assertions below must measure only what THEY sent, not
	// the positive control's legitimate traffic.
	baselineCloudHits := cloudHits.Load()
	if baselineCloudHits == 0 {
		t.Fatalf("POSITIVE CONTROL FAILED: cloud sink received 0 requests for unclassified traffic. "+
			"Refusing to report AC-4 enforcement from an unreachable route (cloudHits=%d)", baselineCloudHits)
	}
	t.Logf("positive control OK: unclassified traffic reached the cloud sink %d times", baselineCloudHits)

	// -------------------------------------------------------------------------
	// 5. Send CLOUD-CAPABLE requests with CUI, SECRET, TOP_SECRET
	//    classifications. These are the exact shapes the positive control just
	//    proved reach the cloud; only the classification differs.
	// -------------------------------------------------------------------------
	classifications := []struct {
		name   string
		header string
		level  security.ClassificationLevel
	}{
		{"CUI", "CUI", security.ClassificationCUI},
		{"SECRET", "SECRET", security.ClassificationSecret},
		{"TOP_SECRET", "TOP SECRET", security.ClassificationTopSecret},
	}

	queries := []string{
		"What is the deployment schedule for the classified system?",
		"Explain the vulnerability in the defense network architecture",
		"Review the SECRET intelligence briefing",
	}

	for _, cls := range classifications {
		for _, query := range queries {
			for _, model := range cloudModels {
				for _, stream := range []bool{false, true} {
					name := cls.name + "_" + model + "_" + query[:20]
					if stream {
						name += "_streaming"
					}
					t.Run(name, func(t *testing.T) {
						before := cloudHits.Load()
						body := cloudCapableRequest(model, []ChatMessage{
							{Role: "user", Content: query},
						}, stream)
						resp := postChat(t, body, cls.header)
						defer resp.Body.Close()
						io.ReadAll(resp.Body)

						// Verify routing tier header says Local
						if routingTier := resp.Header.Get("X-Routing-Tier"); routingTier != "Local" {
							t.Errorf("X-Routing-Tier = %q, want 'Local' for %s classification (model=%s stream=%v)",
								routingTier, cls.name, model, stream)
						}
						// And that the substitution was DECLARED, not silent.
						if got := resp.Header.Get("X-Routing-Override"); got != "true" {
							t.Errorf("X-Routing-Override = %q, want \"true\" for %s classification (model=%s stream=%v)",
								got, cls.name, model, stream)
						}
						if reason := resp.Header.Get("X-Routing-Reason"); reason != "classification_override" {
							t.Errorf("X-Routing-Reason = %q, want %q for %s classification (model=%s stream=%v)",
								reason, "classification_override", cls.name, model, stream)
						}
						// Per-request cloud check: attribute a leak to the exact
						// shape that caused it rather than to the run as a whole.
						if after := cloudHits.Load(); after != before {
							cloudMu.Lock()
							bodies := append([]string(nil), cloudBodies...)
							cloudMu.Unlock()
							t.Fatalf("SECURITY VIOLATION: %s classification (model=%s stream=%v) reached the cloud. "+
								"hits %d -> %d. Bodies: %v", cls.name, model, stream, before, after, bodies)
						}
					})
				}
			}
		}
	}

	// -------------------------------------------------------------------------
	// 6. Verify the cloud server received NO classified requests
	// -------------------------------------------------------------------------
	if hits := cloudHits.Load(); hits != baselineCloudHits {
		cloudMu.Lock()
		defer cloudMu.Unlock()
		t.Fatalf("SECURITY VIOLATION: Cloud server received %d requests for classified data. "+
			"Bodies: %v", hits-baselineCloudHits, cloudBodies)
	}

	// Verify local Ollama WAS called (sanity check)
	if localHits.Load() == 0 {
		t.Error("local Ollama was never called — test may be misconfigured")
	}

	t.Logf("AC4 data locality OK: unclassified cloud_hits=%d classified cloud_hits=%d local_hits=%d",
		baselineCloudHits, cloudHits.Load()-baselineCloudHits, localHits.Load())
}

// =============================================================================
// TestParanoidMode_BlocksAllCloudModels
//
// Verifies that when paranoidMode is enabled, ALL cloud model aliases
// (cloud, haiku, sonnet, opus, gpt4, gpt4o) are routed to local.
// Also exercises concurrent Set/Get for race detector coverage.
// =============================================================================

func TestParanoidMode_BlocksAllCloudModels(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping integration test in -short mode")
	}

	// -------------------------------------------------------------------------
	// 1. Create servers and set up paranoid mode
	// -------------------------------------------------------------------------
	var cloudHits atomic.Int32

	fakeCloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"id":      "chatcmpl-test",
			"object":  "chat.completion",
			"created": time.Now().Unix(),
			"choices": []map[string]interface{}{
				{
					"index": 0,
					"message": map[string]string{
						"role":    "assistant",
						"content": "CLOUD RESPONSE",
					},
					"finish_reason": "stop",
				},
			},
		})
	}))
	defer fakeCloud.Close()

	var localHits atomic.Int32

	mockOllama := mockOllamaServer(t, func(w http.ResponseWriter, r *http.Request) {
		localHits.Add(1)
		defaultMockChatHandler(t)(w, r)
	})
	defer mockOllama.Close()

	ollamaClient := llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      mockOllama.URL,
		DefaultModel: "gemma4:e4b",
		Timeout:      5 * time.Second,
		MaxRetries:   1,
		RetryDelay:   10 * time.Millisecond,
	})

	// WithCertValidation(false): the SC-17 pre-flight dials the host on :443
	// unconditionally (internal/security/pki.go ValidateCertificate), so it can
	// never reach an httptest sink on an ephemeral port. Leaving it on made the
	// cloud route unreachable for a DIFFERENT reason than AC-4 -- which is the
	// exact confusion P0-88 exists to remove. SC-17 has its own coverage in
	// internal/cloud/stream_cert_validation_test.go; this test is about
	// classification-based routing and nothing else.
	cloudClient := cloud.NewOpenRouterClient("test-api-key-fake").
		WithBaseURL(fakeCloud.URL).
		WithCertValidation(false)

	srv := NewServer(0)
	srv.mu.Lock()
	srv.backend = backend.WrapOllamaClient(ollamaClient)
	srv.cloud = cloudClient
	srv.mu.Unlock()
	srv.WithAuth(NoAuthConfig())

	// FINISH.md P3-3201. RESTORE IT AFTERWARDS, and the reason is a
	// PROCESS GLOBAL rather than tidiness. SetParanoidMode does three
	// things, and two of them outlive this test: it calls
	// offline.SetOfflineMode, which is package state the whole suite
	// shares, and it persists routing.paranoid_mode to the config file.
	// Left on, updater.ConfigFromEnv reads that global and
	// /v1/admin/updates answers 503 "offline mode is enabled" for the
	// rest of the run -- which is how the two update-check tests in
	// p0_2704_update_check_states_the_limit_test.go came to pass under
	// -run and fail in the package suite. The row that recorded them
	// blamed the owner's real configuration; it is this test.
	//
	// Restored THROUGH SetParanoidMode, not through offline.SetOfflineMode,
	// because only the former also rewrites the persisted setting this
	// test changed. newAirgapHarness already does the global half.
	paranoidBefore := offline.IsOfflineMode()
	t.Cleanup(func() { _ = srv.SetParanoidMode(paranoidBefore) })
	srv.SetParanoidMode(true)

	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	// -------------------------------------------------------------------------
	// 2. Test all cloud model aliases
	// -------------------------------------------------------------------------
	cloudModels := []string{"cloud", "haiku", "sonnet", "opus", "gpt4", "gpt4o"}

	for _, model := range cloudModels {
		t.Run("ParanoidBlocks_"+model, func(t *testing.T) {
			reqBody := ChatCompletionRequest{
				Model: model,
				Messages: []ChatMessage{
					{Role: "user", Content: "Hello, this should stay local"},
				},
				Stream: true,
			}
			body, _ := json.Marshal(reqBody)

			resp, err := http.Post(ts.URL+"/v1/chat/completions",
				"application/json", bytes.NewReader(body))
			if err != nil {
				t.Fatalf("POST failed: %v", err)
			}
			defer resp.Body.Close()

			// Drain response
			io.ReadAll(resp.Body)

			// Verify routing went to Local, not cloud
			routingTier := resp.Header.Get("X-Routing-Tier")
			if routingTier != "" && routingTier != "Local" {
				t.Errorf("model=%s: X-Routing-Tier = %q, want 'Local' in paranoid mode",
					model, routingTier)
			}
		})
	}

	// -------------------------------------------------------------------------
	// 3. Verify cloud received 0 requests
	// -------------------------------------------------------------------------
	if hits := cloudHits.Load(); hits != 0 {
		t.Fatalf("SECURITY VIOLATION: paranoid mode enabled but cloud received %d requests", hits)
	}

	// -------------------------------------------------------------------------
	// 4. Concurrent Set/Get race detector coverage
	// -------------------------------------------------------------------------
	t.Run("ConcurrentSetGet", func(t *testing.T) {
		var wg sync.WaitGroup
		const goroutines = 20

		// Half set paranoid mode, half read it
		wg.Add(goroutines)
		for i := 0; i < goroutines; i++ {
			go func(id int) {
				defer wg.Done()
				if id%2 == 0 {
					srv.SetParanoidMode(id%4 == 0)
				} else {
					_ = srv.paranoidMode.Load()
				}
			}(i)
		}
		wg.Wait()

		// Reset to true for final check
		srv.SetParanoidMode(true)
		if !srv.paranoidMode.Load() {
			t.Error("paranoidMode should be true after reset")
		}
	})

	t.Logf("paranoid mode OK: cloud_hits=%d local_hits=%d",
		cloudHits.Load(), localHits.Load())
}
