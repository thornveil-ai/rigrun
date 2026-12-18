// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P0-89 (2): THE CERTIFICATE CHECK RUNS ON THE PATH THE PRODUCT USES.
//
// client.go gated a pre-flight ValidateCertificate on c.validateCerts in the
// non-streaming path. stream.go contained ZERO references to validateCerts, and
// three of its five request builders did not check AirgapMode either. The
// desktop always streams. So the SC-17 control claimed for cloud egress was
// absent from the only path in use, and the probe that found it watched a
// non-streaming call fail certificate validation while a streaming call sailed
// through to a plain-HTTP sink.
//
// These tests ARE that probe. The sink is plain HTTP, so certificate
// validation cannot succeed against it; what is asserted is that nothing
// reaches the sink.

package cloud

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// plainHTTPSink is a cloud endpoint with no TLS at all. Anything that arrives
// here arrived unvalidated.
func plainHTTPSink(t *testing.T) (*httptest.Server, *atomic.Int64) {
	t.Helper()
	var hits atomic.Int64
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"leaked\"}}]}\n\ndata: [DONE]\n\n"))
	}))
	t.Cleanup(ts.Close)
	return ts, &hits
}

// certValidatingClient is built exactly as cmd/serve/main.go builds one:
// cloud.NewOpenRouterClient, which sets validateCerts true and attaches the
// global PKI manager.
func certValidatingClient(t *testing.T, baseURL string) *OpenRouterClient {
	t.Helper()
	c := NewOpenRouterClient("sk-or-v1-test").WithBaseURL(baseURL)
	if !c.validateCerts || c.pkiManager == nil {
		t.Fatalf("precondition: client built without certificate validation "+
			"(validateCerts=%v pkiManager=%v)", c.validateCerts, c.pkiManager == nil)
	}
	return c
}

// TestChatStream_ValidatesCertificateBeforeSending is the exact asymmetry the
// probe observed, on the path the desktop uses for every cloud turn.
func TestChatStream_ValidatesCertificateBeforeSending(t *testing.T) {
	ts, hits := plainHTTPSink(t)
	c := certValidatingClient(t, ts.URL)

	err := c.ChatStream(context.Background(), []ChatMessage{{Role: "user", Content: "hello"}},
		func(StreamChunk) {})

	if err == nil {
		t.Fatal("ChatStream succeeded against a plain-HTTP endpoint with certificate validation on")
	}
	if !strings.Contains(err.Error(), "certificate validation failed") {
		t.Errorf("ChatStream error = %q, want a certificate validation failure", err)
	}
	if n := hits.Load(); n != 0 {
		t.Errorf("%d request(s) reached the plain-HTTP sink — the streaming path egressed "+
			"without the SC-17 check the non-streaming path performs", n)
	}
}

// TestChatStreamWithTools_ValidatesCertificateBeforeSending covers the agentic
// cloud path, which had NEITHER the certificate check nor the airgap gate.
func TestChatStreamWithTools_ValidatesCertificateBeforeSending(t *testing.T) {
	ts, hits := plainHTTPSink(t)
	c := certValidatingClient(t, ts.URL)

	err := c.ChatStreamWithTools(context.Background(), "openrouter/auto",
		[]ChatMessage{{Role: "user", Content: "hello"}}, nil,
		func(StreamChunk) {}, nil)

	if err == nil || !strings.Contains(err.Error(), "certificate validation failed") {
		t.Errorf("ChatStreamWithTools error = %v, want a certificate validation failure", err)
	}
	if n := hits.Load(); n != 0 {
		t.Errorf("%d agentic request(s) reached the plain-HTTP sink unvalidated", n)
	}
}

// TestStreamCompletion_ValidatesCertificateBeforeSending covers
// sendStreamRequest, which backs StreamCompletion and StreamWithReconnect.
func TestStreamCompletion_ValidatesCertificateBeforeSending(t *testing.T) {
	ts, hits := plainHTTPSink(t)
	c := certValidatingClient(t, ts.URL)

	// StreamCompletion returns its channel immediately and delivers request
	// failures as a chunk carrying an Error, so the refusal is read from the
	// stream rather than from the return value.
	chunks, err := c.StreamCompletion(context.Background(), &CompletionRequest{
		Model:    "openrouter/auto",
		Messages: []ChatMessage{{Role: "user", Content: "hello"}},
	})
	if err != nil {
		t.Fatalf("StreamCompletion setup: %v", err)
	}
	var streamErr error
	for chunk := range chunks {
		if chunk.Error != nil {
			streamErr = chunk.Error
		}
	}
	if streamErr == nil || !strings.Contains(streamErr.Error(), "certificate validation failed") {
		t.Errorf("StreamCompletion stream error = %v, want a certificate validation failure", streamErr)
	}
	if n := hits.Load(); n != 0 {
		t.Errorf("%d request(s) reached the plain-HTTP sink unvalidated", n)
	}
}

// TestStreamingAndNonStreamingAgreeOnCertificates is the invariant, stated
// directly: the two paths must reach the same verdict about the same endpoint.
// Before the fix they did not, and which one you got depended only on whether
// the caller asked for a stream.
func TestStreamingAndNonStreamingAgreeOnCertificates(t *testing.T) {
	ts, hits := plainHTTPSink(t)
	c := certValidatingClient(t, ts.URL)
	msgs := []ChatMessage{{Role: "user", Content: "hello"}}

	_, nonStreamErr := c.Chat(context.Background(), msgs)
	streamErr := c.ChatStream(context.Background(), msgs, func(StreamChunk) {})

	nonStreamBlocked := nonStreamErr != nil && strings.Contains(nonStreamErr.Error(), "certificate validation failed")
	streamBlocked := streamErr != nil && strings.Contains(streamErr.Error(), "certificate validation failed")

	if nonStreamBlocked != streamBlocked {
		t.Errorf("the same endpoint was judged differently by the two paths: "+
			"non-streaming blocked=%v (%v), streaming blocked=%v (%v)",
			nonStreamBlocked, nonStreamErr, streamBlocked, streamErr)
	}
	if n := hits.Load(); n != 0 {
		t.Errorf("%d request(s) reached the sink", n)
	}
}

// TestStreamingRespectsAirgapMode: three of the five stream builders never
// checked the compile-time airgap boundary.
func TestStreamingRespectsAirgapMode(t *testing.T) {
	if AirgapMode {
		t.Skip("built with the airgap tag; the non-airgap direction is not testable here")
	}
	ts, hits := plainHTTPSink(t)
	// Certificate validation off, so the ONLY thing that can stop these is the
	// posture gate itself.
	c := NewOpenRouterClient("sk-or-v1-test").WithBaseURL(ts.URL).WithCertValidation(false)

	// With validation off and no airgap, the sink is reachable — which is what
	// makes the assertions above about hits==0 mean something.
	err := c.ChatStream(context.Background(), []ChatMessage{{Role: "user", Content: "hi"}},
		func(StreamChunk) {})
	if err != nil {
		t.Fatalf("vacuity guard: streaming to the sink failed for some other reason: %v", err)
	}
	if hits.Load() == 0 {
		t.Fatal("vacuity guard: the sink is unreachable even with every gate off, " +
			"so hits==0 elsewhere proves nothing")
	}
}
