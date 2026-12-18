// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// FINISH.md P0-174. These tests exist because the fix rests on one claim:
// chat can be pointed somewhere else WITHOUT the object changing, so every
// type assertion in internal/server keeps answering the way it did. A claim
// like that is worth proving against the actual call sites rather than
// asserting in a comment.

// openAIStub is a minimal OpenAI-compatible model server that counts hits.
func openAIStub(t *testing.T, modelID string) (*httptest.Server, *int64) {
	t.Helper()
	var hits int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(&hits, 1)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/models":
			_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"` + modelID + `","object":"model"}]}`))
		case "/v1/chat/completions":
			_, _ = w.Write([]byte(`{"id":"x","object":"chat.completion","model":"` + modelID +
				`","choices":[{"index":0,"message":{"role":"assistant","content":"from ` + modelID +
				`"},"finish_reason":"stop"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &hits
}

// ollamaStub is a minimal Ollama-native server that records which of its own
// endpoints were used.
func ollamaStub(t *testing.T) (*httptest.Server, *int64, *int64) {
	t.Helper()
	var chatHits, pullHits int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/chat":
			atomic.AddInt64(&chatHits, 1)
			_, _ = w.Write([]byte(`{"model":"ollama-model","message":{"role":"assistant","content":"from ollama"},"done":true}`))
		case "/api/pull":
			atomic.AddInt64(&pullHits, 1)
			_, _ = w.Write([]byte(`{"status":"success"}` + "\n"))
		case "/api/tags":
			_, _ = w.Write([]byte(`{"models":[{"name":"ollama-model","size":1}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &chatHits, &pullHits
}

// TestLlamaCppClientRetargetChatMovesTraffic is the base case: the client
// points somewhere else and the NEXT request goes there.
func TestLlamaCppClientRetargetChatMovesTraffic(t *testing.T) {
	a, aHits := openAIStub(t, "model-a")
	b, bHits := openAIStub(t, "model-b")

	c := NewLlamaCppClient(LlamaCppConfig{BaseURL: a.URL, DefaultModel: "model-a"})

	if _, err := c.ListModels(context.Background()); err != nil {
		t.Fatalf("ListModels against A: %v", err)
	}
	if atomic.LoadInt64(aHits) != 1 || atomic.LoadInt64(bHits) != 0 {
		t.Fatalf("before retarget: A=%d B=%d, want A=1 B=0", *aHits, *bHits)
	}

	c.RetargetChat(b.URL, "model-b")

	if got := c.ChatTarget(); got != b.URL {
		t.Fatalf("ChatTarget = %q, want %q", got, b.URL)
	}
	if got := c.GetDefaultModel(); got != "model-b" {
		t.Fatalf("GetDefaultModel = %q, want model-b", got)
	}
	if _, err := c.ListModels(context.Background()); err != nil {
		t.Fatalf("ListModels against B: %v", err)
	}
	if atomic.LoadInt64(aHits) != 1 || atomic.LoadInt64(bHits) != 1 {
		t.Fatalf("after retarget: A=%d B=%d, want A=1 B=1", *aHits, *bHits)
	}
}

// TestLlamaCppClientRetargetChatIgnoresEmpty proves a retarget that cannot say
// where to does nothing, rather than blanking the address and turning
// "unreachable" into "unparseable".
func TestLlamaCppClientRetargetChatIgnoresEmpty(t *testing.T) {
	a, _ := openAIStub(t, "model-a")
	c := NewLlamaCppClient(LlamaCppConfig{BaseURL: a.URL, DefaultModel: "model-a"})

	c.RetargetChat("", "model-z")
	if got := c.ChatTarget(); got != a.URL {
		t.Fatalf("ChatTarget = %q after empty retarget, want it unchanged at %q", got, a.URL)
	}
	if got := c.GetDefaultModel(); got != "model-a" {
		t.Fatalf("GetDefaultModel = %q after empty retarget, want model-a", got)
	}
}

// TestOllamaAdapterRetargetMovesChatNotManagement is the case the first scoping
// pass of P0-174 missed. The desktop ALWAYS configures the Ollama backend
// (backend-process.ts sets RIGRUN_MODEL_BACKEND=ollama on every launch), so the
// object that exists when the background search starts is an *OllamaAdapter. If
// only *LlamaCppClient were retargetable the search would adopt nothing at all
// on the desktop.
//
// Chat has to move. Model pull must NOT: it manages the Ollama installed on
// this machine, and pointing chat at a rig does not move the user's model
// library onto it.
func TestOllamaAdapterRetargetMovesChatNotManagement(t *testing.T) {
	ollama, ollamaChatHits, ollamaPullHits := ollamaStub(t)
	remote, remoteHits := openAIStub(t, "remote-model")

	adapter := WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      ollama.URL,
		DefaultModel: "ollama-model",
	}))

	// Before: chat is Ollama's.
	if _, err := adapter.Chat(context.Background(), "ollama-model", []llm.Message{{Role: "user", Content: "hi"}}); err != nil {
		t.Fatalf("chat before retarget: %v", err)
	}
	if atomic.LoadInt64(ollamaChatHits) != 1 {
		t.Fatalf("ollama /api/chat hits = %d, want 1", *ollamaChatHits)
	}

	adapter.RetargetChat(remote.URL, "remote-model")

	// After: chat is the remote's.
	resp, err := adapter.Chat(context.Background(), "remote-model", []llm.Message{{Role: "user", Content: "hi"}})
	if err != nil {
		t.Fatalf("chat after retarget: %v", err)
	}
	if resp.Message.Content != "from remote-model" {
		t.Fatalf("chat answered %q, want it to come from the retargeted server", resp.Message.Content)
	}
	if atomic.LoadInt64(remoteHits) == 0 {
		t.Fatal("the retargeted server was never contacted")
	}
	if got := atomic.LoadInt64(ollamaChatHits); got != 1 {
		t.Fatalf("ollama /api/chat hits = %d after retarget, want it to stay at 1", got)
	}

	// Management stays local. This is the regression the old code shipped:
	// substituting the backend threw the whole OllamaAdapter away, so a desktop
	// that adopted a remote server answered 501 to every model pull afterwards.
	if err := adapter.PullModel(context.Background(), "anything", nil); err != nil {
		t.Fatalf("PullModel after retarget: %v", err)
	}
	if got := atomic.LoadInt64(ollamaPullHits); got != 1 {
		t.Fatalf("ollama /api/pull hits = %d, want 1 — model pull must stay on the local Ollama", got)
	}
	if got := adapter.Inner().GetBaseURL(); got != ollama.URL {
		t.Fatalf("Inner().GetBaseURL() = %q, want the local Ollama %q", got, ollama.URL)
	}
}

// TestRetargetedBackendKeepsEveryLiveTypeAssertion is the proof the design
// rests on.
//
// Each assertion below is copied from a real call site. A FullBackend WRAPPER
// -- the obvious alternative design -- fails the first one outright and gets
// the rest exactly backwards.
func TestRetargetedBackendKeepsEveryLiveTypeAssertion(t *testing.T) {
	ollama, _, _ := ollamaStub(t)
	remote, _ := openAIStub(t, "remote-model")

	adapter := WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{BaseURL: ollama.URL}))
	adapter.RetargetChat(remote.URL, "remote-model")

	// The backend is handed around as a FullBackend, exactly as internal/server
	// holds it.
	var b FullBackend = adapter

	// internal/server/research_handlers.go:214
	if _, ok := b.(*OllamaAdapter); !ok {
		t.Error("b.(*backend.OllamaAdapter) failed after retarget — research_handlers would stop " +
			"learning the Ollama URL")
	}
	// internal/server/server.go:7321 and :7381
	if _, ok := b.(ModelPuller); !ok {
		t.Error("b.(backend.ModelPuller) failed after retarget — model pull and delete would 501")
	}
	// internal/training/trainer.go:357
	if _, ok := b.(ModelRegistrar); !ok {
		t.Error("b.(backend.ModelRegistrar) failed after retarget — fine-tune registration would " +
			"silently stop")
	}
	if _, ok := b.(ProcessManager); !ok {
		t.Error("b.(backend.ProcessManager) failed after retarget")
	}

	// And the same for the vLLM/llama.cpp side: it must NOT gain capabilities it
	// does not have. A wrapper that declares ModelPuller to keep the assertion
	// above working would make this one lie.
	var lc FullBackend = NewLlamaCppClient(LlamaCppConfig{BaseURL: remote.URL})
	if _, ok := lc.(ModelPuller); ok {
		t.Error("a llama.cpp/vLLM backend claims to support model pulling; the capability probe " +
			"at server.go:7321 would offer a pull that cannot work")
	}
}

// TestOllamaAdapterTypeFollowsChat guards the branch in research_handlers.go
// that switches on Type(): an adapter still claiming BackendOllama while a vLLM
// server answers would send Ollama-style tags (gemma4:e4b) to a server that has
// never heard of them.
func TestOllamaAdapterTypeFollowsChat(t *testing.T) {
	ollama, _, _ := ollamaStub(t)
	remote, _ := openAIStub(t, "remote-model")

	adapter := WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{BaseURL: ollama.URL}))
	if got := adapter.Type(); got != BackendOllama {
		t.Fatalf("Type() = %q before retarget, want %q", got, BackendOllama)
	}
	adapter.RetargetChat(remote.URL, "remote-model")
	if got := adapter.Type(); got == BackendOllama {
		t.Fatalf("Type() = %q after retarget; research_handlers would treat a vLLM server as Ollama", got)
	}
}

// TestOllamaAdapterRetargetTwiceMovesOneDelegate proves a second adoption moves
// the existing delegate rather than stacking a new one, so ChatTarget stays a
// single answer.
func TestOllamaAdapterRetargetTwiceMovesOneDelegate(t *testing.T) {
	ollama, _, _ := ollamaStub(t)
	first, _ := openAIStub(t, "first")
	second, secondHits := openAIStub(t, "second")

	adapter := WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{BaseURL: ollama.URL}))
	adapter.RetargetChat(first.URL, "first")
	adapter.RetargetChat(second.URL, "second")

	if got := adapter.ChatTarget(); got != second.URL {
		t.Fatalf("ChatTarget = %q, want the most recent target %q", got, second.URL)
	}
	if _, err := adapter.ListModels(context.Background()); err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	if atomic.LoadInt64(secondHits) == 0 {
		t.Fatal("traffic did not follow the second retarget")
	}
}
