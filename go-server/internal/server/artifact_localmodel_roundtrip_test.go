// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// LIVE LOCAL-MODEL ARTIFACT ROUND TRIP (P0-190)
//
// 40A proved the client half of the artifact path with stubbed data: given a
// well-formed emission, the renderer shows it. This proves the half that had
// never been proved -- that a real local model, handed the real system prompt,
// produces something the real parser accepts and the real persistence layer
// stores as a usable artifact.
//
// Nothing here is stubbed except the HTTP recorder standing in for the SSE
// socket. The prompt comes from buildArtifactSystemPrompt, the tags come from
// a model on the user's own machine, and the parse and persist run through
// processArtifactBlocks -- the production entry point.
//
// Opt-in for the same reason as the measurement harness: it needs a live
// Ollama. It is a PASS/FAIL test, not a measurement: once the contract is one
// a local model can satisfy, a local model failing it repeatedly is a defect.

// roundTripAttempts is how many turns the model gets. It is greater than one
// because emission is probabilistic -- a model may reasonably answer a given
// request in prose. It is small because a contract that needs many attempts is
// not a contract a local model can satisfy, and this test exists to say so.
const roundTripAttempts = 3

func TestLocalModelArtifactRoundTrip(t *testing.T) {
	if os.Getenv("RIGRUN_ARTIFACT_MEASURE") != "1" {
		t.Skip("SKIPPED LOUDLY: set RIGRUN_ARTIFACT_MEASURE=1 (plus a live Ollama at RIGRUN_OLLAMA_HOST, default http://127.0.0.1:11434) to run the live local-model artifact round trip.")
	}
	host := os.Getenv("RIGRUN_OLLAMA_HOST")
	if host == "" {
		host = "http://127.0.0.1:11434"
	}
	model := os.Getenv("RIGRUN_ARTIFACT_ROUNDTRIP_MODEL")
	if model == "" {
		model = "gemma4:12b"
	}

	const userText = "Write a small Python script that prints the first 20 prime numbers. Save it as primes.py."

	s, convID := setupArtifactVersionServer(t)

	var lastResponse string
	for attempt := 1; attempt <= roundTripAttempts; attempt++ {
		// A fresh nonce per turn, exactly as server.go mints one per request.
		nonce := generateArtifactNonce()
		msgs := buildMeasureMessages(model, userText, nonce)

		content, _, err := ollamaChat(host, model, msgs, 1200)
		if err != nil {
			t.Fatalf("attempt %d: local model %s at %s did not answer: %v -- the round trip cannot be judged without a response",
				attempt, model, host, err)
		}
		lastResponse = content

		// The REAL parse-and-persist path, with the REAL nonce.
		w := streamTurn(t, s, convID, nonce, content)

		arts, err := s.chatService.GetConversationArtifacts(testArtifactUser, convID)
		if err != nil {
			t.Fatalf("attempt %d: reading back artifacts failed: %v", attempt, err)
		}
		if len(arts) == 0 {
			t.Logf("attempt %d/%d: %s answered without an artifact the parser accepted; retrying", attempt, roundTripAttempts, model)
			continue
		}

		assertLiveArtifactUsable(t, model, arts[0], w.Body.String(), content, nonce)
		t.Logf("ROUND TRIP OK on attempt %d/%d with %s: artifact %q path=%q lang=%q %d bytes of content",
			attempt, roundTripAttempts, model, arts[0].ID, arts[0].Path,
			latestVersionLanguage(arts[0]), len(latestVersionContent(arts[0])))
		return
	}

	t.Fatalf("%s produced no parser-accepted artifact in %d attempts -- the artifact contract is not one this local model can satisfy. Last response began: %s",
		model, roundTripAttempts, firstLine(lastResponse))
}

// assertLiveArtifactUsable checks the things that decide whether the user sees
// a working artifact panel rather than a blank one or a panel full of markup.
func assertLiveArtifactUsable(t *testing.T, model string, art *chat.Artifact, sse, raw, nonce string) {
	t.Helper()

	body := latestVersionContent(art)
	if strings.TrimSpace(body) == "" {
		t.Errorf("%s: artifact %s persisted with EMPTY content -- the panel would open blank, which is the failure this row exists to end", model, art.ID)
	}
	if strings.Contains(body, "<artifact") || strings.Contains(body, "</artifact") {
		t.Errorf("%s: artifact %s content still contains marker markup, so the tag leaked into the rendered body:\n%s", model, art.ID, firstLine(body))
	}
	if strings.Contains(body, nonce) {
		t.Errorf("%s: artifact %s content contains the per-request nonce -- a server secret reached the artifact body", model, art.ID)
	}
	if !isValidArtifactID(art.ID) {
		t.Errorf("%s: persisted artifact id %q does not satisfy isValidArtifactID, so every later /v1/.../artifacts/{aid} call for it is rejected", model, art.ID)
	}

	// The renderer is driven by these SSE events, not by the store. All three
	// must be present or the panel never opens, never fills, or never closes.
	for _, ev := range []string{"artifact_start", "artifact_delta", "artifact_stop"} {
		if !strings.Contains(sse, ev) {
			t.Errorf("%s: SSE stream carries no %s event, so the renderer would never %s the panel. Stream: %s",
				model, ev, map[string]string{"artifact_start": "open", "artifact_delta": "fill", "artifact_stop": "close"}[ev], firstLine(sse))
		}
	}

	// The tag the model emitted must have been consumed, not echoed. A raw
	// response whose tag count exceeds the artifacts produced means the
	// loud-failure path fired, which is the blank-screen class.
	if strings.Count(raw, "<artifact v=") > 1 && len(latestVersionContent(art)) == 0 {
		t.Errorf("%s: model emitted multiple open tags but nothing was captured", model)
	}
}

func latestVersionContent(a *chat.Artifact) string {
	if a == nil || len(a.Versions) == 0 {
		return ""
	}
	return a.Versions[len(a.Versions)-1].Content
}

func latestVersionLanguage(a *chat.Artifact) string {
	if a == nil || len(a.Versions) == 0 {
		return ""
	}
	return a.Versions[len(a.Versions)-1].Language
}

// TestRoundTripAttemptsIsHonest guards the one way this test could lie: a
// generous retry budget turns "the model almost never complies" into a green
// tick. Three attempts is the documented ceiling.
func TestRoundTripAttemptsIsHonest(t *testing.T) {
	t.Parallel()
	if roundTripAttempts > 3 {
		t.Fatalf("roundTripAttempts = %d; a contract needing more than 3 tries on a local model is not a contract that works, and raising this constant hides that rather than fixing it (see "+strconv.Itoa(roundTripAttempts)+")", roundTripAttempts)
	}
}
