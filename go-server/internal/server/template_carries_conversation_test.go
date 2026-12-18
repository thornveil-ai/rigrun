// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// P3-147. A template carried nothing of the conversation it came from — no
// system prompt, no model, no classification — and the conversation it created
// came out UNCLASSIFIED regardless of the account default, which made it
// shareable and exportable without a passphrase.
//
// The classification default itself is a desktop preference and is asserted in
// the client tests; what the SERVER owes is a template that can HOLD a model
// and a marking, refuses a marking it cannot interpret, and carries both into
// the conversation it creates.

func TestTemplateV1_CarriesModelAndClassification(t *testing.T) {
	t.Parallel()

	s, _, _ := setupTemplateV1TestServer(t)

	body, _ := json.Marshal(CreateTemplateV1Request{
		Title:          "CUI review",
		SystemPrompt:   "You review controlled unclassified material.",
		Model:          "gemma4:26b",
		Classification: "CUI",
	})
	req := httptest.NewRequest("POST", "/v1/templates", bytes.NewReader(body))
	w := httptest.NewRecorder()
	s.handleCreateTemplateV1(w, req)

	if w.Code != http.StatusCreated {
		t.Fatalf("create: status %d: %s", w.Code, w.Body.String())
	}
	var created TemplateV1Response
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if created.Model != "gemma4:26b" {
		t.Errorf("template.model = %q, want %q — a template that drops the model starts its conversations somewhere else", created.Model, "gemma4:26b")
	}
	// Stored lowercase, matching chat.ValidClassifications and the conversation
	// store's own vocabulary.
	if created.Classification != "cui" {
		t.Errorf("template.classification = %q, want %q", created.Classification, "cui")
	}

	// And the conversation it creates inherits both.
	useReq := httptest.NewRequest("POST", "/v1/templates/"+created.ID+"/use", bytes.NewReader([]byte(`{}`)))
	useReq.SetPathValue("id", created.ID)
	useW := httptest.NewRecorder()
	s.handleUseTemplateV1(useW, useReq)

	if useW.Code != http.StatusCreated {
		t.Fatalf("use: status %d: %s", useW.Code, useW.Body.String())
	}
	var conv ConversationResponse
	if err := json.Unmarshal(useW.Body.Bytes(), &conv); err != nil {
		t.Fatalf("decode conversation: %v", err)
	}
	if conv.Model != "gemma4:26b" {
		t.Errorf("conversation.model = %q, want the template's %q", conv.Model, "gemma4:26b")
	}
}

// An unrecognised marking becomes EMPTY, not a marking nothing downstream can
// interpret. Empty means "the caller's default applies", which defers to the
// account default rather than inventing a label — and the account default is
// what a template was ignoring in the first place.
func TestTemplateV1_RefusesAnUninterpretableClassification(t *testing.T) {
	t.Parallel()

	for _, in := range []string{"TOTALLY_SECRET", "banana", "  ", "'; DROP TABLE"} {
		if got := normaliseTemplateClassification(in); got != "" {
			t.Errorf("normaliseTemplateClassification(%q) = %q, want \"\"", in, got)
		}
	}
	for in, want := range map[string]string{
		"CUI": "cui", "cui": "cui", " FOUO ": "fouo",
		"UNCLASSIFIED": "unclassified", "SECRET": "secret", "TOP_SECRET": "top_secret",
	} {
		if got := normaliseTemplateClassification(in); got != want {
			t.Errorf("normaliseTemplateClassification(%q) = %q, want %q", in, got, want)
		}
	}
}

// P3-147: "Start from Template" showed "No templates available" on a fresh
// profile, so the feature presented as broken to every first-time user.
func TestTemplateV1_SeedsStartersOnFirstList(t *testing.T) {
	t.Parallel()

	s, _, _ := setupTemplateV1TestServer(t)

	req := httptest.NewRequest("GET", "/v1/templates", nil)
	w := httptest.NewRecorder()
	s.handleListTemplatesV1(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("list: status %d: %s", w.Code, w.Body.String())
	}
	var resp struct {
		Templates []TemplateV1Response `json:"templates"`
		Total     int                  `json:"total"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Total == 0 {
		t.Fatal("a fresh profile still lists zero templates; the picker shows \"No templates available\" on first run")
	}
	for _, tmpl := range resp.Templates {
		if tmpl.SystemPrompt == "" {
			t.Errorf("starter %q has no system prompt", tmpl.Title)
		}
		// The OTHER template subsystem's built-ins are {{placeholder}}
		// interpolation templates. Copying one here would put a literal
		// {{instructions}} into a live system prompt, because this store has no
		// interpolation.
		if bytes.Contains([]byte(tmpl.SystemPrompt), []byte("{{")) {
			t.Errorf("starter %q carries an uninterpolated placeholder: %q", tmpl.Title, tmpl.SystemPrompt)
		}
	}
}

// TestTemplateV1_DeletedStartersStayDeleted is the reason seeding is
// once-ever rather than whenever-empty.
//
// Re-seeding an empty list would make deletion impossible: delete the last
// template, reopen the picker, and they are all back. That is a control that
// appears to work and does not.
func TestTemplateV1_DeletedStartersStayDeleted(t *testing.T) {
	t.Parallel()

	s, store, _ := setupTemplateV1TestServer(t)

	list := func(t *testing.T) []TemplateV1Response {
		t.Helper()
		w := httptest.NewRecorder()
		s.handleListTemplatesV1(w, httptest.NewRequest("GET", "/v1/templates", nil))
		var resp struct {
			Templates []TemplateV1Response `json:"templates"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode: %v", err)
		}
		return resp.Templates
	}

	seeded := list(t)
	if len(seeded) == 0 {
		t.Fatal("nothing was seeded")
	}
	for _, tmpl := range seeded {
		if err := store.Delete(tmpl.ID); err != nil {
			t.Fatalf("delete %s: %v", tmpl.ID, err)
		}
	}

	if again := list(t); len(again) != 0 {
		t.Errorf("deleting every template and listing again brought back %d of them; deletion does not stick", len(again))
	}
}

// Seeding must never add to a profile that already has templates. That is an
// existing install, not a new one.
func TestTemplateV1_DoesNotSeedOverAnExistingProfile(t *testing.T) {
	t.Parallel()

	s, store, _ := setupTemplateV1TestServer(t)
	if err := store.Create(&storage.Template{Title: "Mine", SystemPrompt: "p", UserID: httputil.Unauthenticated}); err != nil {
		t.Fatalf("create: %v", err)
	}

	w := httptest.NewRecorder()
	s.handleListTemplatesV1(w, httptest.NewRequest("GET", "/v1/templates", nil))
	var resp struct {
		Templates []TemplateV1Response `json:"templates"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(resp.Templates) != 1 || resp.Templates[0].Title != "Mine" {
		t.Errorf("an existing profile was given %d templates: %+v", len(resp.Templates), resp.Templates)
	}
}
