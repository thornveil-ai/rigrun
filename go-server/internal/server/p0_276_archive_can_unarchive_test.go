// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/storage"
)

// FINISH.md P0-276, P0-289 and their accepts-and-drops family.
//
// Every assertion here is a route driven through the REAL mux (srv.router), not
// a handler called directly, because three of the four defects below were
// invisible to a direct handler call: two were wildcard-name and prefix-alias
// faults that only exist in the mux, and one was a store mismatch that a test
// seeding through the handler's own store could never see.

// p0276Do drives one request through the real router.
func p0276Do(t *testing.T, s *Server, method, path, body string) (int, string) {
	t.Helper()
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(method, path, nil)
	} else {
		r = httptest.NewRequest(method, path, bytes.NewBufferString(body))
		r.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	s.router.ServeHTTP(rec, r)
	return rec.Code, rec.Body.String()
}

// archivedOf reads the `archived` field out of a ConversationResponse body.
// The field is `omitempty`, so false is ABSENT rather than `false` -- which is
// itself why the original defect was easy to miss by eye.
func archivedOf(t *testing.T, body string) bool {
	t.Helper()
	var got struct {
		Archived bool `json:"archived"`
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("response is not a conversation: %v\nbody: %s", err, body)
	}
	return got.Archived
}

// TestArchiveRouteCanUnarchive is P0-276.
//
// Before the fix, handleArchiveConversation read NO body and wrote
// `"archived": true` unconditionally, while openapi.yaml documented a
// `{ "archived": boolean }` body on an operation whose summary said "Archive or
// unarchive". A generated client sending {"archived": false} to unarchive got
// the conversation ARCHIVED, with a 200 and `archived: true` saying so.
//
// Reverting the fix -- deleting the body read so `archived` is always true --
// fails this test on the `{"archived": false}` case with:
//
//	archive route cannot unarchive: POST .../archive {"archived":false} left archived=true
func TestArchiveRouteCanUnarchive(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)
	id := seedConversation(t, store, "archive probe", "gemma3:4b")

	// An absent body still archives. Every caller that exists today sends no
	// body, and a route that started refusing them would break working callers
	// to fix a bug they never hit.
	code, body := p0276Do(t, srv, "POST", "/v1/conversations/"+id+"/archive", "")
	if code != http.StatusOK {
		t.Fatalf("bodiless archive: status %d, body %s", code, body)
	}
	if !archivedOf(t, body) {
		t.Errorf("bodiless POST .../archive did not archive: %s", body)
	}

	// THE ROW: an explicit false unarchives, and says so.
	code, body = p0276Do(t, srv, "POST", "/v1/conversations/"+id+"/archive", `{"archived":false}`)
	if code != http.StatusOK {
		t.Fatalf("unarchive: status %d, body %s", code, body)
	}
	if archivedOf(t, body) {
		t.Errorf("archive route cannot unarchive: POST .../archive {\"archived\":false} left archived=true\nbody: %s", body)
	}

	// And it is persisted, not merely reported. A response literal that agrees
	// with the request while the store disagrees is P3-193's shape.
	conv, err := store.Load(id)
	if err != nil {
		t.Fatalf("load after unarchive: %v", err)
	}
	if conv.Archived {
		t.Errorf("unarchive was reported but not stored: store still has archived=true")
	}

	// An explicit true still archives.
	code, body = p0276Do(t, srv, "POST", "/v1/conversations/"+id+"/archive", `{"archived":true}`)
	if code != http.StatusOK {
		t.Fatalf("re-archive: status %d, body %s", code, body)
	}
	if !archivedOf(t, body) {
		t.Errorf("explicit {\"archived\":true} did not archive: %s", body)
	}

	// A body that is not JSON is a 400, not a silent fall-through to `true`.
	// Falling through is exactly how the original defect would return wearing a
	// decoder error.
	code, body = p0276Do(t, srv, "POST", "/v1/conversations/"+id+"/archive", `not json`)
	if code != http.StatusBadRequest {
		t.Errorf("malformed archive body: status %d (want 400), body %s", code, body)
	}
}

// TestEditMessageDoesNotDiscardTheDesktopsContent is P0-276's family in the
// handler the desktop actually calls.
//
// handleChatEditMessage decoded straight into chat.MessageContent (`.text`
// under `.type == "text"`). The desktop sends {"content": "..."}, which decodes
// into a ZERO MessageContent without error, so the edit was stored empty and
// answered 200. Reverting the fix fails this test with:
//
//	the desktop's own edit body stored EMPTY content: {"type":""}
func TestEditMessageDoesNotDiscardTheDesktopsContent(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)
	id := seedConversation(t, store, "edit probe", "gemma3:4b",
		storage.StoredMessage{ID: "msg_edit_1", Role: "user", Content: "original"})

	readContent := func(body string) (string, string) {
		t.Helper()
		var got struct {
			Content struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		}
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("response is not a message: %v\nbody: %s", err, body)
		}
		return got.Content.Type, got.Content.Text
	}

	// The desktop's spelling: conversationStore.ts updateMessageContent sends
	// JSON.stringify({ content }) with content a bare string.
	code, body := p0276Do(t, srv, "PUT", "/api/v1/conversations/"+id+"/messages/msg_edit_1",
		`{"content":"edited by the desktop"}`)
	if code != http.StatusOK {
		t.Fatalf("desktop-shape edit: status %d, body %s", code, body)
	}
	typ, text := readContent(body)
	if text != "edited by the desktop" {
		t.Errorf("the desktop's own edit body stored EMPTY content: {\"type\":%q,\"text\":%q}\nbody: %s", typ, text, body)
	}

	// The documented spelling still works.
	code, body = p0276Do(t, srv, "PUT", "/v1/conversations/"+id+"/messages/msg_edit_1",
		`{"type":"text","text":"edited by the spec"}`)
	if code != http.StatusOK {
		t.Fatalf("spec-shape edit: status %d, body %s", code, body)
	}
	if _, text := readContent(body); text != "edited by the spec" {
		t.Errorf("documented edit body was dropped: %s", body)
	}

	// An empty edit is refused rather than stored. This is the shape P0-127 and
	// P3-193 were both filed for: a 200 for a change that did not happen.
	for _, empty := range []string{`{"content":""}`, `{"type":"text","text":""}`, `{}`} {
		code, body = p0276Do(t, srv, "PUT", "/api/v1/conversations/"+id+"/messages/msg_edit_1", empty)
		if code != http.StatusBadRequest {
			t.Errorf("empty edit %s: status %d (want 400), body %s", empty, code, body)
		}
	}
}

// TestMessageRoutesAgreeAcrossBothSpellings is P0-289.
//
// Three endpoints had TWO implementations at two URLs, over two DIFFERENT
// on-disk stores: /v1/... read internal/storage (~/.rigrun/conversations) while
// /api/v1/... read the chat store (~/.rigrun/chat) that every other route on
// this prefix uses. Measured before the fix, with BOTH stores wired exactly as
// cmd/serve wires them:
//
//	PROBE get-conv-apiv1        status=200 message_count=3
//	PROBE list-messages-apiv1   status=404 detail="Conversation not found"
//	PROBE get-message-v1        status=404 detail="Conversation not found"
//	PROBE get-message-apiv1     status=200
//	PROBE regenerate-v1         status=404 detail="Message with id '' not found."
//	PROBE regenerate-apiv1      status=201
//
// The list route is the one the desktop's scroll-back pagination calls, so it
// 404'd for every conversation in the product.
//
// This test wires the legacy store too, so a revert that re-points any of these
// handlers at it fails rather than hitting a nil-store 503 that looks like a
// harness problem.
func TestMessageRoutesAgreeAcrossBothSpellings(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)
	legacy, err := storage.NewConversationStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("legacy store: %v", err)
	}
	srv.conversationStore = legacy

	id := seedConversation(t, store, "spelling probe", "gemma3:4b",
		storage.StoredMessage{ID: "msg_spell_1", Role: "user", Content: "hello"})

	for _, tc := range []struct {
		name       string
		method     string
		suffix     string
		wantStatus int
	}{
		{"list", "GET", "/messages", http.StatusOK},
		{"get", "GET", "/messages/msg_spell_1", http.StatusOK},
		{"regenerate", "POST", "/messages/msg_spell_1/regenerate", http.StatusCreated},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v1Code, v1Body := p0276Do(t, srv, tc.method, "/v1/conversations/"+id+tc.suffix, "")
			apiCode, apiBody := p0276Do(t, srv, tc.method, "/api/v1/conversations/"+id+tc.suffix, "")

			if v1Code != tc.wantStatus {
				t.Errorf("/v1 %s: status %d (want %d), body %s", tc.suffix, v1Code, tc.wantStatus, v1Body)
			}
			if apiCode != tc.wantStatus {
				t.Errorf("/api/v1 %s: status %d (want %d), body %s", tc.suffix, apiCode, tc.wantStatus, apiBody)
			}
			if v1Code != apiCode {
				t.Errorf("the two spellings of %s disagree: /v1 gave %d, /api/v1 gave %d\n  /v1:     %s\n  /api/v1: %s",
					tc.suffix, v1Code, apiCode, v1Body, apiBody)
			}
		})
	}

	// DELETE is checked separately because it is not idempotent across both
	// spellings: the first removes the message and the second must then 404,
	// which is agreement, not disagreement.
	code, body := p0276Do(t, srv, "DELETE", "/v1/conversations/"+id+"/messages/msg_spell_1", "")
	if code != http.StatusNoContent {
		t.Errorf("/v1 DELETE message: status %d (want 204), body %s", code, body)
	}
}

// TestListMessagesReturnsThePagedShapeTheClientReads is P0-262's server half.
//
// conversationStore.ts reads `msgResult.items` and `msgResult.next_cursor` off
// this route in both loadMoreMessages and loadOlderMessages, and the handler
// wrote a bare array while ignoring `limit` and `cursor` entirely.
func TestListMessagesReturnsThePagedShapeTheClientReads(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)

	msgs := make([]storage.StoredMessage, 0, 5)
	for _, id := range []string{"m1", "m2", "m3", "m4", "m5"} {
		msgs = append(msgs, storage.StoredMessage{ID: id, Role: "user", Content: id})
	}
	id := seedConversation(t, store, "paging probe", "gemma3:4b", msgs...)

	type page struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
		NextCursor string `json:"next_cursor"`
		Total      int    `json:"total"`
	}
	get := func(query string) page {
		t.Helper()
		code, body := p0276Do(t, srv, "GET", "/api/v1/conversations/"+id+"/messages"+query, "")
		if code != http.StatusOK {
			t.Fatalf("list%s: status %d, body %s", query, code, body)
		}
		var p page
		if err := json.Unmarshal([]byte(body), &p); err != nil {
			t.Fatalf("list%s is not the paged shape the client reads: %v\nbody: %s", query, err, body)
		}
		return p
	}

	all := get("")
	if len(all.Items) != 5 || all.Total != 5 {
		t.Fatalf("unpaged list: got %d items, total %d (want 5/5)", len(all.Items), all.Total)
	}

	// `limit` is honoured, and the newest page is returned.
	last2 := get("?limit=2")
	if len(last2.Items) != 2 {
		t.Errorf("limit=2 was ignored: got %d items", len(last2.Items))
	}
	if len(last2.Items) == 2 && last2.Items[1].ID != "m5" {
		t.Errorf("limit=2 did not return the NEWEST page: last item is %q, want m5", last2.Items[1].ID)
	}
	if last2.NextCursor != "m4" {
		t.Errorf("next_cursor is %q, want m4 (the oldest message of this page)", last2.NextCursor)
	}

	// `cursor` walks backwards from the oldest message the caller holds.
	older := get("?limit=2&cursor=" + last2.NextCursor)
	if len(older.Items) != 2 {
		t.Fatalf("cursor page: got %d items, want 2", len(older.Items))
	}
	if older.Items[0].ID != "m2" || older.Items[1].ID != "m3" {
		t.Errorf("cursor page is %q,%q; want m2,m3", older.Items[0].ID, older.Items[1].ID)
	}

	// The last page has no next cursor, which is how the client stops.
	first := get("?limit=2&cursor=" + older.NextCursor)
	if first.NextCursor != "" {
		t.Errorf("the oldest page still reports next_cursor=%q; the client would page forever", first.NextCursor)
	}

	// An unknown cursor is a 400, not a silent rewind to the newest page --
	// which would hand a caller scrolling backwards messages it already has.
	code, body := p0276Do(t, srv, "GET", "/api/v1/conversations/"+id+"/messages?cursor=nope", "")
	if code != http.StatusBadRequest {
		t.Errorf("unknown cursor: status %d (want 400), body %s", code, body)
	}
}
