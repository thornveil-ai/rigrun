// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"strings"
	"testing"
)

// FINISH.md P0-198 — THE GATE IS WIRED, NOT MERELY WRITTEN
//
// The repository's dominant defect class is a fully-built feature whose halves
// were never joined: `TruncateForContext`, `CodeModeController` and
// `loadArtifacts` each had ZERO callers. A gate with a 31/31 recall corpus and
// no call site would be the same shape — an excellent measurement of code that
// never runs, and the token tax unchanged.
//
// So this drives the REAL route, POST /v1/chat/completions, through the REAL
// handler, and reads the decision off the ARTIFACT_PROMPT audit line the
// injection site writes. The request does not complete — there is no Ollama
// behind a unit-test server — and it does not need to: the injection happens
// near the top of the streaming handler, well before anything that needs a
// model, which is exactly where the file-attachment tests take their evidence
// from for the same reason.

// artifactPromptDecision runs one turn and returns the ARTIFACT_PROMPT line.
func artifactPromptDecision(t *testing.T, convID, userText string) string {
	t.Helper()

	srv := NewServer(0)
	logs := captureServerLog(t)

	body := map[string]any{
		"model":           "gemma4:e4b",
		"stream":          true,
		"conversation_id": convID,
		"messages": []map[string]string{
			{"role": "user", "content": userText},
		},
	}
	doRequest(t, srv, http.MethodPost, "/v1/chat/completions", body)

	for _, line := range strings.Split(logs.String(), "\n") {
		if strings.HasPrefix(line, "ARTIFACT_PROMPT |") {
			return line
		}
	}
	t.Fatalf("no ARTIFACT_PROMPT line for %q. Either the injection site no longer logs its decision, or the turn never reached it.\nlog:\n%s",
		userText, logs.String())
	return ""
}

// TestArtifactGateIsWiredIntoTheRealHandler is the falsification test for the
// narrowing. Reverting the gate at the injection site — restoring the
// unconditional inject — fails the skip case; deleting the call entirely fails
// both, because there is no line to read.
func TestArtifactGateIsWiredIntoTheRealHandler(t *testing.T) {
	// Not parallel: captureServerLog redirects the process-wide logger.

	t.Run("a turn with no artifact signal does not pay the ~1000 tokens", func(t *testing.T) {
		line := artifactPromptDecision(t, "conv_gate_skip", "who won the world cup in 1998")
		if !strings.Contains(line, "injected=false") {
			t.Errorf("the artifact protocol was injected on a general-knowledge question. That is ~1000 prompt tokens, 12%% of gemma4:e4b's window, spent on a turn that cannot produce an artifact.\n  %s", line)
		}
		if !strings.Contains(line, "reason=no_signal") {
			t.Errorf("the skip was not attributed to the lexical gate; a decision whose reason is unreadable cannot be audited against the hit rate it trades against.\n  %s", line)
		}
	})

	t.Run("a turn that asks for a file still gets the protocol", func(t *testing.T) {
		line := artifactPromptDecision(t, "conv_gate_fire",
			"Write a Python function that reverses a string. Just the function.")
		if !strings.Contains(line, "injected=true") {
			t.Errorf("the artifact protocol was withheld from a request for a Python function. This is not a token regression, it is the artifact: the user gets a markdown fence, which is the defect P0-190 closed.\n  %s", line)
		}
	})

	t.Run("the model-size and conversation-id guards are unchanged", func(t *testing.T) {
		// P0-198 narrows WHEN the protocol is sent. It must not widen it: a
		// turn with no conversation id has nowhere to persist an artifact, and
		// a sub-1B model cannot follow the format. Both predate this row and
		// both still gate before the new one is consulted.
		srv := NewServer(0)
		logs := captureServerLog(t)
		doRequest(t, srv, http.MethodPost, "/v1/chat/completions", map[string]any{
			"model":  "gemma4:e4b",
			"stream": true,
			// no conversation_id
			"messages": []map[string]string{
				{"role": "user", "content": "Write a Python function that reverses a string."},
			},
		})
		if strings.Contains(logs.String(), "ARTIFACT_PROMPT |") {
			t.Errorf("a turn with no conversation id reached the artifact gate; that guard is older than this row and must still short-circuit first.\nlog:\n%s", logs.String())
		}
	})
}

// TestArtifactGateSkipAcceptsNoArtifact is the safety half, and it is asserted
// at the BOUNDARY rather than at the parser — which is the correction this test
// made when its first version failed.
//
// A skipped turn mints no nonce. The obvious assertion, "the parser rejects
// everything when its nonce is empty", is FALSE and asserting it failed
// immediately: `NewArtifactParser` documents an empty nonce as "validation
// SKIPPED (tests only)", so the parser accepts any well-formed tag. The guard
// that actually holds is `processArtifactBlocks`, which returns before
// constructing a parser at all when the nonce is empty.
//
// The distinction is the whole safety argument for this row. While skipped
// turns were rare — sub-1B models, no conversation id — a reader could believe
// either story and be right about the outcome. P0-198 makes a skipped turn the
// COMMON case, so which layer refuses stops being a detail: if it were the
// parser's empty-nonce branch, every gated turn would become a window in which
// a marker pasted by the user and echoed back mints a stored,
// classification-inheriting, path-carrying artifact.
func TestArtifactGateSkipAcceptsNoArtifact(t *testing.T) {
	t.Parallel()

	s, convID := setupArtifactVersionServer(t)

	// A perfectly well-formed tag, exactly as a model would emit it, arriving
	// on a turn where the protocol was never sent.
	w := streamTurn(t, s, convID, "", artifactBlock(
		"art_pasted0001", "", "go", "cmd/main.go", "Pasted",
		"package main\n"))

	if strings.Contains(w.Body.String(), "artifact") {
		t.Errorf("a turn with no injected protocol emitted an artifact event anyway:\n%s", w.Body.String())
	}

	arts, err := s.chatService.GetConversationArtifacts(testArtifactUser, convID)
	if err != nil {
		t.Fatalf("reading back the conversation: %v", err)
	}
	if len(arts) != 0 {
		t.Errorf("a turn on which the artifact protocol was NOT injected persisted %d artifact(s). The empty nonce must be refused at the boundary, or the gate's skip is a window in which a pasted marker mints a stored, classification-inheriting, path-carrying artifact.", len(arts))
	}
}
