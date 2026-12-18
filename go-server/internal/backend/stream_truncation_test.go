package backend

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// A stream cut off before the model declared why it stopped must be reported
// as truncated, not as a clean stop. Reporting "stop" hands the user a
// half-written answer that looks finished — the worst outcome for generated
// code, which appears complete and does not compile.
func TestStreamEndingWithoutFinishReasonIsMarkedTruncated(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintln(w, `data: {"choices":[{"delta":{"content":"half an ans"}}],"model":"m"}`)
		fmt.Fprintln(w, `data: [DONE]`)
	}))
	defer srv.Close()

	c := NewLlamaCppClient(LlamaCppConfig{BaseURL: srv.URL})
	var final llm.StreamChunk
	err := c.ChatStreamWithOptions(context.Background(), "m",
		[]llm.Message{{Role: "user", Content: "hi"}}, nil,
		func(ch llm.StreamChunk) {
			if ch.Done {
				final = ch
			}
		})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if final.DoneReason != DoneReasonTruncated {
		t.Errorf("DoneReason = %q, want %q — a cut-off stream was reported as a clean finish",
			final.DoneReason, DoneReasonTruncated)
	}
}

// A normal stream must still report a clean stop, so this cannot make working
// responses look broken.
func TestNormalStreamIsNotMarkedTruncated(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintln(w, `data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}],"model":"m"}`)
		fmt.Fprintln(w, `data: [DONE]`)
	}))
	defer srv.Close()

	c := NewLlamaCppClient(LlamaCppConfig{BaseURL: srv.URL})
	var reasons []string
	err := c.ChatStreamWithOptions(context.Background(), "m",
		[]llm.Message{{Role: "user", Content: "hi"}}, nil,
		func(ch llm.StreamChunk) {
			if ch.Done {
				reasons = append(reasons, ch.DoneReason)
			}
		})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, r := range reasons {
		if r == DoneReasonTruncated {
			t.Error("a normal stream was reported as truncated")
		}
	}
}

// A gate abort mid-stream must surface as an error, not as a quiet finish.
func TestGateAbortSurfacesAsAnError(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintln(w, `data: {"choices":[{"delta":{"content":"partial"}}],"model":"m"}`)
		fmt.Fprintln(w, `data: {"signet_abort": true, "reason": "cap exceeded", "check": "scope_drift", "stage": "inspection"}`)
		fmt.Fprintln(w, `data: [DONE]`)
	}))
	defer srv.Close()

	c := NewLlamaCppClient(LlamaCppConfig{BaseURL: srv.URL})
	err := c.ChatStreamWithOptions(context.Background(), "m",
		[]llm.Message{{Role: "user", Content: "hi"}}, nil,
		func(llm.StreamChunk) {})

	if err == nil {
		t.Fatal("a gate abort was reported as a successful stream")
	}
	if !contains(err.Error(), "scope_drift") || !contains(err.Error(), "cap exceeded") {
		t.Errorf("abort reason lost from the error: %v", err)
	}
}

func contains(haystack, needle string) bool {
	return len(haystack) >= len(needle) && (func() bool {
		for i := 0; i+len(needle) <= len(haystack); i++ {
			if haystack[i:i+len(needle)] == needle {
				return true
			}
		}
		return false
	})()
}
