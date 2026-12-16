// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"os"
	"regexp"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/router"
)

// FINISH.md P0-104 — a user must be able to tell where their data went, and
// still be able to tell after a reload.
//
// The backend has always emitted the answer: every stream opens with a
// routing_info event carrying tier, reason and override, and the desktop parses
// it. What was missing was the last step. The assistant message was persisted
// with role, content, parent_id and metadata and NOTHING ELSE -- so model,
// tier, tokens and cost, all four of which chat.Message has declared since the
// chat engine was written, were dropped on the floor. Reload a conversation and
// you could not tell which model wrote any answer in your own history.
//
// AddMessageRequest had no fields for them, so the client could not have sent
// them even if it tried. That is the half fixed here, and it is the durable
// half: making the server able to record provenance is what makes the client
// sending it mean anything (same ordering 31B used for X-Classification in
// P3-164).
//
// Every assertion below goes through the REAL routes the desktop calls:
// POST /api/v1/conversations/{id}/messages, then GET the conversation back.
func TestAssistantMessageKeepsItsProvenanceAcrossReload(t *testing.T) {
	srv, _ := newTestServerWithConvStore(t)

	cw := doRequest(t, srv, http.MethodPost, "/api/v1/conversations", map[string]string{
		"title": "where did it go", "model": "auto", "classification": "unclassified",
	})
	conv := decodeJSON[chat.Conversation](t, cw)

	mw := doRequest(t, srv, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", map[string]any{
		"role":          "assistant",
		"content":       map[string]string{"type": "text", "text": "42."},
		"model":         "gemma4:e4b",
		"tier":          "Local",
		"tokens_output": 393,
		"cost":          0.0,
	})
	if mw.Code != http.StatusCreated && mw.Code != http.StatusOK {
		t.Fatalf("POST message returned %d, want 201\nbody: %s", mw.Code, mw.Body.String())
	}

	saved := decodeJSON[chat.Message](t, mw)
	if saved.Model == nil || *saved.Model != "gemma4:e4b" {
		t.Fatalf("POST response model = %v, want \"gemma4:e4b\"", derefStr(saved.Model))
	}

	// THE reload. This is the step the row is about: the model name used to be
	// stream-only state and this GET is where it vanished.
	gw := doRequest(t, srv, http.MethodGet, "/api/v1/conversations/"+conv.ID, nil)
	if gw.Code != http.StatusOK {
		t.Fatalf("GET conversation returned %d\nbody: %s", gw.Code, gw.Body.String())
	}
	loaded := decodeJSON[struct {
		Messages []chat.Message `json:"messages"`
	}](t, gw)

	var assistant *chat.Message
	for i := range loaded.Messages {
		if loaded.Messages[i].Role == chat.RoleAssistant {
			assistant = &loaded.Messages[i]
		}
	}
	if assistant == nil {
		t.Fatalf("no assistant message after reload; got %d messages", len(loaded.Messages))
	}

	if assistant.Model == nil || *assistant.Model != "gemma4:e4b" {
		t.Errorf("after reload model = %v, want \"gemma4:e4b\"\n"+
			"this is the defect verbatim: the model that wrote the answer is unrecoverable from your own history",
			derefStr(assistant.Model))
	}
	if assistant.Tier == nil || *assistant.Tier != "Local" {
		t.Errorf("after reload tier = %v, want \"Local\"", derefStr(assistant.Tier))
	}
	if assistant.TokensOutput == nil || *assistant.TokensOutput != 393 {
		t.Errorf("after reload tokens_output = %v, want 393", assistant.TokensOutput)
	}
}

// Omitted is not zero. A turn cancelled before the first token has no model and
// no tier; recording it as model "" would put a message on screen claiming to
// have been written by a model named nothing.
func TestMessageProvenanceOmittedStaysAbsent(t *testing.T) {
	srv, _ := newTestServerWithConvStore(t)
	cw := doRequest(t, srv, http.MethodPost, "/api/v1/conversations", map[string]string{
		"title": "cancelled turn", "model": "auto", "classification": "unclassified",
	})
	conv := decodeJSON[chat.Conversation](t, cw)

	mw := doRequest(t, srv, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", map[string]any{
		"role":    "assistant",
		"content": map[string]string{"type": "text", "text": ""},
	})
	if mw.Code != http.StatusCreated && mw.Code != http.StatusOK {
		t.Fatalf("POST message returned %d\nbody: %s", mw.Code, mw.Body.String())
	}
	saved := decodeJSON[chat.Message](t, mw)
	if saved.Model != nil {
		t.Errorf("model = %q for a message that reported none; want absent", *saved.Model)
	}
	if saved.Tier != nil {
		t.Errorf("tier = %q for a message that reported none; want absent", *saved.Tier)
	}
}

// A tier the server does not emit must not be written into someone's history
// and rendered back to them as fact.
func TestMessageProvenanceRejectsValuesTheServerNeverEmits(t *testing.T) {
	srv, _ := newTestServerWithConvStore(t)
	cw := doRequest(t, srv, http.MethodPost, "/api/v1/conversations", map[string]string{
		"title": "bad provenance", "model": "auto", "classification": "unclassified",
	})
	conv := decodeJSON[chat.Conversation](t, cw)

	cases := []struct {
		name string
		body map[string]any
	}{
		{"unknown tier", map[string]any{"tier": "Quantum"}},
		{"empty tier", map[string]any{"tier": ""}},
		{"lowercase tier", map[string]any{"tier": "local"}},
		{"empty model", map[string]any{"model": ""}},
		{"whitespace model", map[string]any{"model": "   "}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := map[string]any{
				"role":    "assistant",
				"content": map[string]string{"type": "text", "text": "hi"},
			}
			for k, v := range tc.body {
				body[k] = v
			}
			w := doRequest(t, srv, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", body)
			if w.Code < 400 {
				t.Fatalf("POST with %s returned %d, want a 4xx refusal\nbody: %s", tc.name, w.Code, w.Body.String())
			}
		})
	}
}

// chat.ValidMessageTiers is a hand-copied duplicate of router.Tier's string
// form, because internal/chat sits below internal/router and must not import
// it. This package can see both, so the drift is pinned here rather than
// trusted: a tier added to the router that this map does not know would be
// refused by the message route the moment routing started using it.
func TestMessageTiersMatchRouterTiers(t *testing.T) {
	tiers := []router.Tier{
		router.TierCache, router.TierLocal, router.TierAuto, router.TierCloud,
		router.TierHaiku, router.TierSonnet, router.TierOpus, router.TierGpt4o,
	}
	for _, tier := range tiers {
		name := tier.String()
		if !chat.ValidMessageTiers[name] {
			t.Errorf("router emits tier %q but chat.ValidMessageTiers does not accept it;\n"+
				"a message routed to that tier could not record where it went", name)
		}
	}
	if len(chat.ValidMessageTiers) != len(tiers) {
		t.Errorf("chat.ValidMessageTiers has %d entries, router declares %d tiers",
			len(chat.ValidMessageTiers), len(tiers))
	}
}

// Every tier the server puts on a routing_info event must be a tier the message
// route will accept back.
//
// P0-104 made the two ends of that loop meet for the first time: the desktop
// records the reported tier with the message and POSTs it, and AddMessage
// validates it against chat.ValidMessageTiers. Before this the value fed a
// four-second toast and nothing checked it, which is how research mode came to
// emit the string literal "local" while every other path emitted
// router.Tier.String()'s "Local". A lowercase tier would now be REFUSED, and
// the refusal loses the whole persisted turn, not just its badge.
//
// This scans the source for tier literals on the wire rather than driving each
// handler, because the failure is a spelling one and the handlers that produce
// it (research mode, the agentic legs) need a live backend to reach.
func TestEveryRoutingInfoTierIsAValidMessageTier(t *testing.T) {
	files := []string{
		"server.go",
		"agentic_handlers.go",
		"research_handlers.go",
	}
	// `"tier": <expr>,` inside a routing_info payload.
	tierLine := regexp.MustCompile(`"tier":\s+"([^"]*)"`)

	for _, name := range files {
		src, err := os.ReadFile(name)
		if err != nil {
			t.Fatalf("reading %s: %v", name, err)
		}
		for _, m := range tierLine.FindAllStringSubmatch(string(src), -1) {
			if !chat.ValidMessageTiers[m[1]] {
				t.Errorf("%s emits tier %q on the wire, which chat.ValidMessageTiers does not accept;\n"+
					"the desktop records this value with the message and the message route would refuse it,\n"+
					"losing the turn. Use router.Tier.String() rather than a literal.", name, m[1])
			}
		}
	}
}

func derefStr(s *string) string {
	if s == nil {
		return "<absent>"
	}
	return *s
}
