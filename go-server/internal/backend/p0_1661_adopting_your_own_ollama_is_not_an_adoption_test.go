// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-1661 — THE ADAPTER WRAPPED ITS OWN OLLAMA IN A LLAMA.CPP CLIENT
// AND THEN SPOKE THE WRONG PROTOCOL TO IT.
//
// `searchForChatBackend` (cmd/serve/main.go) sweeps for a model server and hands
// whatever it finds to `OllamaAdapter.RetargetChat`. On the product's single
// most common configuration it finds the LOCAL OLLAMA — the sweep's own source
// string is "found on this machine", at 127.0.0.1:11434 — which is the server
// this adapter already wraps natively.
//
// RetargetChat installed a *LlamaCppClient for it anyway. That is a silent
// protocol downgrade: chat leaves the native Ollama client for an
// OpenAI-compatible one and gives up everything Ollama-specific the server
// still reasons about — the `think:false` handling in streamChatCompletions
// among them, which took a wave to get right and which P0-1580 showed is the
// difference between a plan in 58.8s and 3 of 3 failures.
//
// P0-1636 fixed the VISIBLE consequence at the probe. This is the cause
// underneath it. Self-adoption must keep native Ollama chat and only SetModel.
//
// WHAT THE CASES BELOW ESTABLISH, in the order they matter:
//   1. self-adoption leaves NO delegate, so every call takes the native path;
//   2. it still adopts the MODEL, which is the half that was genuinely useful;
//   3. a genuinely foreign server still gets the delegate — the fix must not be
//      "stop retargeting", which would pass case 1 and break the feature;
//   4. the comparison survives the spellings the sweep actually produces
//      (trailing slash, localhost vs 127.0.0.1), because an equality test that
//      only matches an exact string would leave the defect live on the machines
//      whose sweep spells it the other way.
package backend

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

func adapterAt(t *testing.T, baseURL string) *OllamaAdapter {
	t.Helper()
	cfg := llm.DefaultConfig()
	cfg.BaseURL = baseURL
	cfg.DefaultModel = "gemma4:e4b"
	client := llm.NewClientWithConfig(cfg)
	if client == nil {
		t.Fatal("llm.NewClient returned nil")
	}
	return WrapOllamaClient(client)
}

func TestP0_1661_AdoptingItsOwnOllamaInstallsNoDelegate(t *testing.T) {
	a := adapterAt(t, "http://127.0.0.1:11434")

	// Exactly what cmd/serve does when searchForChatBackend answers
	// "found on this machine".
	a.RetargetChat("http://127.0.0.1:11434", "gemma4:12b")

	a.mu.RLock()
	chat := a.chat
	a.mu.RUnlock()
	if chat != nil {
		t.Fatalf("self-adoption installed a chat delegate (%T). The adapter already speaks "+
			"Ollama natively to that exact address; routing through an OpenAI-compatible "+
			"client discards the Ollama-specific handling the server still reasons about, "+
			"think:false among it.", chat)
	}
}

func TestP0_1661_SelfAdoptionStillTakesTheModel(t *testing.T) {
	// The useful half of the adoption, and the reason the fix is not "ignore
	// the call". The sweep discovered which model that server actually serves.
	a := adapterAt(t, "http://127.0.0.1:11434")
	a.RetargetChat("http://127.0.0.1:11434", "gemma4:26b")
	if got := a.GetDefaultModel(); got != "gemma4:26b" {
		t.Fatalf("self-adoption discarded the model the sweep proved was served: got %q, want %q", got, "gemma4:26b")
	}
}

func TestP0_1661_AForeignServerStillGetsTheDelegate(t *testing.T) {
	// The positive control. A fix that simply stopped retargeting would pass
	// the first case and silently delete the feature.
	a := adapterAt(t, "http://127.0.0.1:11434")
	a.RetargetChat("http://127.0.0.1:8000", "Qwen3.8-27B")

	a.mu.RLock()
	chat := a.chat
	a.mu.RUnlock()
	if _, ok := chat.(*LlamaCppClient); !ok {
		t.Fatalf("a genuinely foreign OpenAI-compatible server did NOT get a LlamaCppClient "+
			"delegate (%T). Retargeting is the feature; only SELF-adoption is the defect.", chat)
	}
	if got := a.ChatTarget(); got != "http://127.0.0.1:8000" {
		t.Fatalf("ChatTarget is %q after a real retarget, want http://127.0.0.1:8000", got)
	}
}

func TestP0_1661_TheSpellingsTheSweepActuallyProduces(t *testing.T) {
	// An exact-string comparison would leave the defect live on every machine
	// whose sweep happens to spell the address the other way. These are the
	// forms searchForChatBackend and stack.json produce in practice.
	for _, tc := range []struct {
		configured string
		discovered string
	}{
		{"http://127.0.0.1:11434", "http://127.0.0.1:11434/"},
		{"http://127.0.0.1:11434/", "http://127.0.0.1:11434"},
		{"http://127.0.0.1:11434", "http://localhost:11434"},
		{"http://localhost:11434", "http://127.0.0.1:11434"},
		{"http://127.0.0.1:11434", "HTTP://127.0.0.1:11434"},
	} {
		a := adapterAt(t, tc.configured)
		a.RetargetChat(tc.discovered, "gemma4:e4b")
		a.mu.RLock()
		chat := a.chat
		a.mu.RUnlock()
		if chat != nil {
			t.Errorf("configured %q, discovered %q: installed a %T. These are the SAME server, "+
				"and the sweep does produce both spellings.", tc.configured, tc.discovered, chat)
		}
	}
}

func TestP0_1661_ADifferentPortOnLoopbackIsNotSelfAdoption(t *testing.T) {
	// The other direction of case 4: normalising too eagerly would swallow a
	// real second server on the same host, which is the llama.cpp / vLLM case
	// this feature exists for.
	a := adapterAt(t, "http://127.0.0.1:11434")
	a.RetargetChat("http://127.0.0.1:11435", "gemma4:e4b")
	a.mu.RLock()
	chat := a.chat
	a.mu.RUnlock()
	if chat == nil {
		t.Fatal("a different PORT on the same host was treated as self-adoption; that is a " +
			"second, genuinely foreign server and it must get the delegate")
	}
}
