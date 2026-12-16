// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-182 — a machine whose model server appeared after launch routed
// every query with keyword matching until it was restarted.
//
// WHAT HAPPENED
// -------------
// main() builds the LLM query classifier once, from the model list it holds at
// that instant:
//
//	classifierModel := findClassifierModel(models)   // models is empty
//	...
//	log.Printf("LLM classifier: using keyword fallback (...not found)")
//
// That line was HONEST when it was printed. P0-174's own comment above `models`
// says so on purpose: "at this instant no model server has been proved to
// exist, so the LLM query classifier below genuinely has no model to use and
// says so in its own log line rather than pretending."
//
// The other half of P0-174 is what makes it stop being true. A background sweep
// keeps looking, and when a model server appears it retargets chat at it
// without a restart — which is the normal fresh-install order: launch RigRun,
// then start Ollama. From then on the server chats fine, through a model it
// found by itself, and routes every single query with `router.KeywordFallback`
// for the life of the process. Nothing reports it. An honest statement that is
// never revisited becomes a false one.
//
// The transition already exists and is already published: 39C's /health
// `chat_backend` reports `adopted`. This wires the classifier to it.
//
// SAFETY: httptest on ephemeral loopback ports and a deliberately-closed one.
// Nothing here touches :8787, :11434, or any real model server.
// ---------------------------------------------------------------------------

package main

import (
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/router"
	"github.com/thornveil-ai/rigrun/internal/server"
)

// ---------------------------------------------------------------------------
// The hook exists and carries what a classifier is chosen from
// ---------------------------------------------------------------------------

func TestAdoptionHandsTheAdoptedModelListToItsCaller(t *testing.T) {
	prev := chatBackendRetryInterval
	chatBackendRetryInterval = 20 * time.Millisecond
	t.Cleanup(func() { chatBackendRetryInterval = prev })

	appearsLate := answeringStub(t)
	cfg := backend.Config{Type: backend.BackendVLLM, BaseURL: deadAddress(t), DefaultModel: "configured"}
	b, err := backend.New(cfg)
	if err != nil {
		t.Fatalf("backend.New: %v", err)
	}
	status := server.NewChatBackendStatus(cfg.BaseURL, cfg.DefaultModel)
	status.Searching("looking")

	var mu sync.Mutex
	var seen []llm.ModelInfo
	calls := 0
	done := make(chan struct{})

	go adoptChatBackend(b, status,
		func() (string, string, string) { return appearsLate.URL, "stub-model", "appeared after startup" },
		func(models []llm.ModelInfo) {
			mu.Lock()
			calls++
			seen = models
			mu.Unlock()
			close(done)
		})

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("a model server was adopted and nothing was told about it — before P0-182 the " +
			"model list was listed, logged and thrown away")
	}

	mu.Lock()
	defer mu.Unlock()
	if calls != 1 {
		t.Fatalf("the adoption hook fired %d times, want exactly 1", calls)
	}
	if len(seen) == 0 {
		t.Fatal("the hook was handed an empty model list; a classifier cannot be chosen from nothing, " +
			"so the re-initialisation would be a no-op that looked like a fix")
	}
	if seen[0].Name != "stub-model" {
		t.Fatalf("the hook was handed %q, want the model the ADOPTED server advertises", seen[0].Name)
	}
}

// ---------------------------------------------------------------------------
// The slot: what the Server reads, and what the sweep writes
// ---------------------------------------------------------------------------

func TestClassifierSlotIsFilledByAdoptionAndNotOverwrittenByIt(t *testing.T) {
	slot := server.NewClassifierSlot(nil)

	// The boot state this item is about: no model server answered, so no
	// classifier, so keywords.
	if slot.Get() != nil {
		t.Fatal("a slot built with nil reports a classifier")
	}

	late := router.NewLLMClassifier(nil, router.DefaultClassifierConfig())
	if !slot.SetIfEmpty(late) {
		t.Fatal("an empty slot refused the classifier the adoption built")
	}
	if slot.Get() != late {
		t.Fatal("the slot did not install the classifier it reported installing")
	}

	// Re-initialisation fills an absence; it does not second-guess a working
	// classifier. A dedicated RIGRUN_CLASSIFIER_URL one has nothing to do with
	// which chat backend was adopted.
	other := router.NewLLMClassifier(nil, router.DefaultClassifierConfig())
	if slot.SetIfEmpty(other) {
		t.Fatal("adoption replaced a classifier that was already running")
	}
	if slot.Get() != late {
		t.Fatal("a refused SetIfEmpty still changed the slot")
	}

	// Nil installs nothing and says so: "adopted a server and still could not
	// build a classifier" is a real outcome, and reporting true for it would
	// make the caller log a change that did not happen.
	empty := server.NewClassifierSlot(nil)
	if empty.SetIfEmpty(nil) {
		t.Fatal("SetIfEmpty(nil) reported that it installed a classifier")
	}
	if empty.Get() != nil {
		t.Fatal("SetIfEmpty(nil) installed something")
	}
}

// ---------------------------------------------------------------------------
// The two writers cannot race
// ---------------------------------------------------------------------------

func TestBootDecisionIsMadeBeforeTheSearchCanLand(t *testing.T) {
	// The reason startChatBackendResolution hands back a starter instead of
	// launching the goroutine itself. If the sweep began inside that call, an
	// adoption could install a classifier and the boot path's unconditional
	// Set could then wipe it — a race whose losing side is silent.
	cfg := backend.Config{Type: backend.BackendVLLM, BaseURL: deadAddress(t), DefaultModel: "configured"}
	b, err := backend.New(cfg)
	if err != nil {
		t.Fatalf("backend.New: %v", err)
	}
	status := server.NewChatBackendStatus(cfg.BaseURL, cfg.DefaultModel)

	answered, startSearch := startChatBackendResolution(b, cfg, status,
		func() (string, string, string) {
			t.Error("the search ran before its caller started it")
			return "", "", ""
		})
	if answered {
		t.Fatal("a closed address reported as answering")
	}
	if startSearch == nil {
		t.Fatal("no search was offered for an address that did not answer")
	}
	// Nothing has run. The search only exists once the caller asks for it.
	time.Sleep(150 * time.Millisecond)
}

// ---------------------------------------------------------------------------
// buildLLMClassifier: one definition, and nil is an answer
// ---------------------------------------------------------------------------

func TestBuildLLMClassifierReturnsNilWhenThereIsNothingToBuildFrom(t *testing.T) {
	t.Setenv("RIGRUN_CLASSIFIER_URL", "")
	cfg := backend.Config{Type: backend.BackendVLLM, BaseURL: deadAddress(t), DefaultModel: "configured"}
	b, err := backend.New(cfg)
	if err != nil {
		t.Fatalf("backend.New: %v", err)
	}

	// The boot state: nothing answered, so no models.
	if c := buildLLMClassifier(b, nil, 5*time.Second); c != nil {
		t.Fatal("a classifier was built from an empty model list")
	}
}

func TestBuildLLMClassifierPicksAModelOnceOneIsServed(t *testing.T) {
	t.Setenv("RIGRUN_CLASSIFIER_URL", "")
	cfg := backend.Config{Type: backend.BackendVLLM, BaseURL: deadAddress(t), DefaultModel: "big-chat-model"}
	b, err := backend.New(cfg)
	if err != nil {
		t.Fatalf("backend.New: %v", err)
	}

	// What an adopted Ollama advertises: a small model to classify with, and
	// the chat model, which must not be chosen for classification.
	models := []llm.ModelInfo{
		{Name: "big-chat-model", Size: 70 * 1000 * 1000 * 1000},
		{Name: "gemma3:1b", Size: 1 * 1000 * 1000 * 1000},
	}
	c := buildLLMClassifier(b, models, 5*time.Second)
	if c == nil {
		t.Fatal("no classifier was built from a model list that contains a classifier-sized model — " +
			"this is the call the adoption path makes, and a nil here means the fix does nothing")
	}
}

func TestFindClassifierModelSkipsEmbeddingModels(t *testing.T) {
	got := findClassifierModel([]llm.ModelInfo{
		{Name: "nomic-embed-text:latest", Size: 274e6},
		{Name: "gemma3:4b", Size: 3.3e9},
		{Name: "qwen2.5:7b", Size: 4.7e9},
	})
	if got != "gemma3:4b" {
		t.Errorf("findClassifierModel with embedding + chat models = %q, want %q", got, "gemma3:4b")
	}

	onlyEmbed := findClassifierModel([]llm.ModelInfo{
		{Name: "nomic-embed-text:latest", Size: 274e6},
	})
	if onlyEmbed != "" {
		t.Errorf("findClassifierModel with only embedding model = %q, want empty string", onlyEmbed)
	}
}
