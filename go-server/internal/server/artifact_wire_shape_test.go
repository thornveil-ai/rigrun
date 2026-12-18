// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// FINISH.md P3-68.
//
// GET /v1/conversations/{id}/artifacts writes chat.Artifact straight to the
// wire, so the response is snake_case. apps/desktop/src/stores/artifactStore.ts
// declared a camelCase interface and stored the wire object with NO field
// mapping, so every artifact restored from disk arrived with conversationId,
// currentVersion, createdAt and updatedAt undefined -- the panel rendered
// "vundefined", the project file count returned 0, save-project returned early
// with no message, and the conversation filter never matched.
//
// It survived because the client's OWN tests supplied camelCase: the object
// under test was one the product never receives. Meanwhile
// src/app/artifacts/page.tsx declared the same endpoint family in snake_case
// and was correct. Two client files disagreed and nothing compared either of
// them to this handler.
//
// This test compares. It drives the real route and asserts the emitted JSON
// has exactly the keys in shared-test-fixtures/api/conversation-artifacts.json
// -- the same file the desktop store's tests feed to the real loadArtifacts().
// A json tag renamed here fails this test; the fixture is then updated, and
// the desktop test fails until the mapper is updated too.
//
// Keys, not values: ids and timestamps vary per run, and the field names are
// what the two ends disagreed about.

// jsonKeyShape reduces a decoded JSON value to its key structure. Arrays
// collapse to the shape of their first element, since a list response's
// contract is per-element.
func jsonKeyShape(v any) any {
	switch t := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out := map[string]any{"__keys": keys}
		for _, k := range keys {
			if sub := jsonKeyShape(t[k]); sub != nil {
				out[k] = sub
			}
		}
		return out
	case []any:
		if len(t) == 0 {
			return []any{}
		}
		return []any{jsonKeyShape(t[0])}
	default:
		return nil
	}
}

func loadArtifactFixture(t *testing.T) map[string]any {
	t.Helper()
	path := filepath.Join("..", "..", "..", "shared-test-fixtures", "api", "conversation-artifacts.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read shared fixture: %v", err)
	}
	var fixture map[string]any
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse shared fixture: %v", err)
	}
	delete(fixture, "_comment")
	return fixture
}

// TestConversationArtifactsWireShapeMatchesTheSharedFixture drives the real
// route, with artifacts created through the real POST and PATCH routes.
func TestConversationArtifactsWireShapeMatchesTheSharedFixture(t *testing.T) {
	t.Parallel()

	srv, store := newTestServerWithConvStore(t)
	convID := seedConversation(t, store, "artifact wire shape", "test-model")

	// A code artifact with a path and two versions, then a pathless document —
	// the fixture's two rows, built the way the product builds them.
	w := doRequest(t, srv, "POST", "/v1/conversations/"+convID+"/artifacts", map[string]any{
		"type":       "code",
		"title":      "server.go",
		"content":    "package main\n\nfunc main() {}\n",
		"language":   "go",
		"message_id": "msg_a1",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("POST artifact = %d: %s", w.Code, w.Body.String())
	}
	var created map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created: %v", err)
	}
	artID, _ := created["id"].(string)
	if artID == "" {
		t.Fatalf("created artifact has no id: %s", w.Body.String())
	}

	// Second version, so `versions` is not a one-element list by accident and
	// current_version is something other than 1.
	w = doRequest(t, srv, "PATCH", "/v1/conversations/"+convID+"/artifacts/"+artID, map[string]any{
		"content":    "package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println(\"hi\") }\n",
		"language":   "go",
		"title":      "server.go",
		"message_id": "msg_a2",
	})
	if w.Code != http.StatusOK && w.Code != http.StatusCreated {
		t.Fatalf("PATCH artifact = %d: %s", w.Code, w.Body.String())
	}

	// A file path, which is what makes a set of artifacts a project tree rather
	// than a pile of snippets (export-project reads it).
	//
	// Set through the service rather than over HTTP because CreateArtifactRequest
	// has no path field -- only the streaming artifact detector can set one, and
	// it does so through this same SaveArtifact call. Reported as an
	// out-of-scope finding: the REST create route cannot produce an artifact
	// that export-project will write.
	art, err := srv.chatService.GetArtifact(testConvUser, convID, artID)
	if err != nil {
		t.Fatalf("GetArtifact: %v", err)
	}
	art.Path = "cmd/server/main.go"
	if err := srv.chatService.SaveArtifact(testConvUser, convID, art); err != nil {
		t.Fatalf("SaveArtifact: %v", err)
	}

	w = doRequest(t, srv, "POST", "/v1/conversations/"+convID+"/artifacts", map[string]any{
		"type":       "document",
		"title":      "Design notes",
		"content":    "# Design notes\n",
		"message_id": "msg_b1",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("POST second artifact = %d: %s", w.Code, w.Body.String())
	}

	// The route the desktop's loadArtifacts() calls.
	w = doRequest(t, srv, "GET", "/v1/conversations/"+convID+"/artifacts", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET artifacts = %d: %s", w.Code, w.Body.String())
	}

	var got map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode list: %v", err)
	}

	gotShape, err := json.Marshal(jsonKeyShape(got))
	if err != nil {
		t.Fatal(err)
	}
	wantShape, err := json.Marshal(jsonKeyShape(loadArtifactFixture(t)))
	if err != nil {
		t.Fatal(err)
	}

	if string(gotShape) != string(wantShape) {
		t.Errorf("GET /v1/conversations/{id}/artifacts no longer matches "+
			"shared-test-fixtures/api/conversation-artifacts.json.\n\n"+
			"handler: %s\n\nfixture: %s\n\n"+
			"Update the fixture, then update the mapper in "+
			"apps/desktop/src/stores/artifactStore.ts — its tests read this same file.",
			gotShape, wantShape)
	}
}

// TestArtifactWireShapeIsSnakeCase states the disagreement as a fact.
//
// The camelCase spellings artifactStore.ts assumed are not merely absent; they
// must never appear, or the "which spelling is right" question reopens.
func TestArtifactWireShapeIsSnakeCase(t *testing.T) {
	t.Parallel()

	srv, store := newTestServerWithConvStore(t)
	convID := seedConversation(t, store, "artifact casing", "test-model")

	w := doRequest(t, srv, "POST", "/v1/conversations/"+convID+"/artifacts", map[string]any{
		"type":       "code",
		"title":      "x.go",
		"content":    "package x\n",
		"message_id": "m1",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("POST artifact = %d: %s", w.Code, w.Body.String())
	}

	w = doRequest(t, srv, "GET", "/v1/conversations/"+convID+"/artifacts", nil)
	body := w.Body.String()

	for _, camel := range []string{
		`"conversationId"`, `"currentVersion"`, `"createdAt"`, `"updatedAt"`, `"messageId"`,
	} {
		if strings.Contains(body, camel) {
			t.Errorf("response contains %s; this endpoint is snake_case and "+
				"artifactStore.ts maps from snake_case", camel)
		}
	}
	for _, snake := range []string{
		`"conversation_id"`, `"current_version"`, `"created_at"`, `"updated_at"`, `"message_id"`,
	} {
		if !strings.Contains(body, snake) {
			t.Errorf("response is missing %s, which the desktop mapper reads", snake)
		}
	}
}
