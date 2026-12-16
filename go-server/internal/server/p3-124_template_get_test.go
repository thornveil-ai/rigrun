// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// FINISH.md P3-124: "`GET /v1/templates/{id}` is **not registered** (405, plain
// text, not RFC 7807)."
//
// PUT and DELETE were registered on that pattern and GET was not, so Go's
// ServeMux answered the one verb a client tries first with its own 405 and a
// text/plain body -- bypassing writeProblem and the problem-document shape the
// rest of this API uses. A client parsing the error got a JSON decode failure
// rather than a status it could act on.
//
// These drive the REAL route.

func TestGetTemplateV1IsRegistered(t *testing.T) {
	srv, _, _ := setupTemplateV1TestServer(t)

	c := doRequest(t, srv, http.MethodPost, "/v1/templates", map[string]any{
		"title":         "Loading Plan",
		"system_prompt": "You are a loading officer.",
	})
	if c.Code != http.StatusCreated {
		t.Fatalf("create template: status = %d, want 201\nBody: %s", c.Code, c.Body.String())
	}
	created := decodeJSON[TemplateV1Response](t, c)

	g := doRequest(t, srv, http.MethodGet, "/v1/templates/"+created.ID, nil)
	if g.Code != http.StatusOK {
		t.Fatalf("GET /v1/templates/{id}: status = %d, want 200.\n"+
			"P3-124: the route was never registered, so this fell through to ServeMux's 405 for a pattern that had "+
			"only PUT and DELETE.\nBody: %s", g.Code, g.Body.String())
	}

	got := decodeJSON[TemplateV1Response](t, g)
	if got.ID != created.ID || got.Title != "Loading Plan" {
		t.Errorf("GET returned %+v, want the template just created (%s / %q)", got, created.ID, "Loading Plan")
	}
	if got.SystemPrompt != "You are a loading officer." {
		t.Errorf("system_prompt = %q, want the stored prompt", got.SystemPrompt)
	}
}

// TestGetMissingTemplateIsAProblemDocument is the half the row actually names:
// not merely "GET works" but that the failure is RFC 7807 rather than plain
// text from the mux.
func TestGetMissingTemplateIsAProblemDocument(t *testing.T) {
	srv, _, _ := setupTemplateV1TestServer(t)

	g := doRequest(t, srv, http.MethodGet, "/v1/templates/tmpl_does_not_exist", nil)

	if g.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404 (an unregistered route answered 405)", g.Code)
	}
	if ct := g.Header().Get("Content-Type"); !strings.Contains(ct, "json") {
		t.Errorf("Content-Type = %q, want a JSON problem document.\n"+
			"P3-124: ServeMux's own 405 is text/plain, which a client parsing the error body cannot decode.", ct)
	}
	var problem ProblemDetails
	if err := json.Unmarshal(g.Body.Bytes(), &problem); err != nil {
		t.Fatalf("body is not a problem document: %v\nBody: %s", err, g.Body.String())
	}
	if problem.Status != http.StatusNotFound {
		t.Errorf("problem.status = %d, want 404", problem.Status)
	}
}
