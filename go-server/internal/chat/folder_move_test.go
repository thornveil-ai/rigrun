// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// FINISH.md P3-46: "Moving a conversation into a folder does nothing."
//
// The whole failure was one absent struct field. folderStore PATCHes
// {"folder_id": "..."} at /api/v1/conversations/{id}, whose handler decodes
// straight into UpdateConversationRequest -- which had no FolderID -- so Go's
// decoder discarded the key, the service updated nothing, and the client
// received 200 and reported success. Drag-to-folder, context-menu Move and bulk
// Move are all the same request, which is why all three died together.
//
// The first test is deliberately written against the JSON WIRE FORM rather than
// by setting the struct field, because a test that constructs the request in Go
// would still have passed with the field present and the decode path broken --
// and the decode path is where the bytes were being dropped.

func TestUpdateConversationMovesIntoFolderFromWire(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	svc := NewService(store)

	conv, err := svc.CreateConversation("user_1", CreateConversationRequest{Title: "a chat", Model: "auto"})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if conv.FolderID != nil {
		t.Fatalf("new conversation has FolderID %v, want nil", *conv.FolderID)
	}

	// Exactly the body folderStore sends.
	var req UpdateConversationRequest
	if err := json.Unmarshal([]byte(`{"folder_id":"folder_work"}`), &req); err != nil {
		t.Fatalf("decoding the client's PATCH body: %v", err)
	}
	if req.FolderID == nil {
		t.Fatal(`{"folder_id":"folder_work"} decoded into an UpdateConversationRequest with FolderID == nil -- the field the client sends has nowhere to land, so the move is discarded and the client is told 200`)
	}

	updated, err := svc.UpdateConversation("user_1", conv.ID, req)
	if err != nil {
		t.Fatalf("UpdateConversation: %v", err)
	}
	if updated.FolderID == nil || *updated.FolderID != "folder_work" {
		t.Fatalf("after the move FolderID = %v, want %q", updated.FolderID, "folder_work")
	}

	// And it PERSISTED -- a move that only exists in the returned struct is the
	// same lie in a different place.
	reloaded, _, err := svc.GetConversation("user_1", conv.ID)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}
	if reloaded.FolderID == nil || *reloaded.FolderID != "folder_work" {
		t.Fatalf("reloaded FolderID = %v, want %q", reloaded.FolderID, "folder_work")
	}
}

func TestUpdateConversationFolderSentinels(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	svc := NewService(store)

	conv, err := svc.CreateConversation("user_1", CreateConversationRequest{Title: "a chat", Model: "auto"})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	folder := "folder_work"
	if _, err := svc.UpdateConversation("user_1", conv.ID, UpdateConversationRequest{FolderID: &folder}); err != nil {
		t.Fatalf("UpdateConversation (move in): %v", err)
	}

	// Omitting the field is NOT "remove from folder". An update that changes
	// the title must not silently evict the conversation to root.
	title := "renamed"
	after, err := svc.UpdateConversation("user_1", conv.ID, UpdateConversationRequest{Title: &title})
	if err != nil {
		t.Fatalf("UpdateConversation (title only): %v", err)
	}
	if after.FolderID == nil || *after.FolderID != folder {
		t.Errorf("a title-only update left FolderID = %v, want %q -- an omitted field means no change", after.FolderID, folder)
	}

	// The empty string IS "remove from folder": it is the only way to express
	// a move back to root, which is why the field is a *string.
	empty := ""
	after, err = svc.UpdateConversation("user_1", conv.ID, UpdateConversationRequest{FolderID: &empty})
	if err != nil {
		t.Fatalf("UpdateConversation (move to root): %v", err)
	}
	if after.FolderID != nil {
		t.Errorf(`after {"folder_id":""} FolderID = %q, want nil (back to sidebar root)`, *after.FolderID)
	}
}

// TestUpdateConversationRequestHasAHomeForEveryWireField is the general gate
// behind P3-46, and behind P3-193's observation that "PUT and PATCH disagree
// about which fields exist on the same resource."
//
// Deleting the FolderID field makes the two tests above fail to COMPILE, which
// is a real signal but not the one that matters operationally: the production
// failure was a JSON key with nowhere to land, silently discarded by
// encoding/json and answered 200. That failure is invisible to Go's type
// checker precisely because the field is absent. This test reproduces it at
// RUNTIME by naming the wire keys clients actually send and checking each has a
// home, using reflection over json TAGS rather than the fields themselves -- so
// it still runs, and still fails with a readable message, when a field is
// removed.
func TestUpdateConversationRequestHasAHomeForEveryWireField(t *testing.T) {
	// The keys RigRun's own clients PATCH at /api/v1/conversations/{id}.
	// Sourced from the callers, not from this struct -- a list derived from the
	// struct would agree with it by construction and prove nothing.
	wireKeys := map[string]string{
		"title":          "rename, from the sidebar context menu",
		"model":          "model switcher",
		"system_prompt":  "conversation settings",
		"pinned":         "pin / unpin",
		"archived":       "archive / unarchive",
		"tags":           "tag editor",
		"project_id":     "move to project",
		"classification": "reclassify dialog (P0-102)",
		"folder_id":      "drag-to-folder, context-menu Move, bulk Move (P3-46)",
	}

	have := map[string]bool{}
	typ := reflect.TypeOf(UpdateConversationRequest{})
	for i := 0; i < typ.NumField(); i++ {
		tag := typ.Field(i).Tag.Get("json")
		if tag == "" || tag == "-" {
			continue
		}
		have[strings.Split(tag, ",")[0]] = true
	}

	for key, sentBy := range wireKeys {
		if !have[key] {
			t.Errorf("UpdateConversationRequest has no field tagged %q, but clients send it (%s). "+
				"encoding/json discards an unknown key SILENTLY and the handler answers 200, so the user is told the change was saved when it was not. That is exactly how P3-46 killed drag-to-folder and P0-102 killed reclassify.", key, sentBy)
		}
	}
}

func TestListConversationsCarriesFolderID(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	svc := NewService(store)

	conv, err := svc.CreateConversation("user_1", CreateConversationRequest{Title: "a chat", Model: "auto"})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	var req UpdateConversationRequest
	if err := json.Unmarshal([]byte(`{"folder_id":"folder_work"}`), &req); err != nil {
		t.Fatalf("unmarshal PATCH: %v", err)
	}
	if _, err := svc.UpdateConversation("user_1", conv.ID, req); err != nil {
		t.Fatalf("UpdateConversation: %v", err)
	}

	page, err := svc.ListConversations("user_1", PageCursor{Limit: 20}, false)
	if err != nil {
		t.Fatalf("ListConversations: %v", err)
	}
	if len(page.Items) != 1 {
		t.Fatalf("len(page.Items) = %d, want 1", len(page.Items))
	}
	raw, err := json.Marshal(page.Items[0])
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	if !strings.Contains(string(raw), `"folder_id":"folder_work"`) {
		t.Errorf("ListConversations item missing folder_id: %s", raw)
	}

	searchPage, err := svc.SearchConversations("user_1", "a chat", PageCursor{Limit: 20})
	if err != nil {
		t.Fatalf("SearchConversations: %v", err)
	}
	if len(searchPage.Items) != 1 {
		t.Fatalf("len(searchPage.Items) = %d, want 1", len(searchPage.Items))
	}
	searchRaw, err := json.Marshal(searchPage.Items[0])
	if err != nil {
		t.Fatalf("json.Marshal search item: %v", err)
	}
	if !strings.Contains(string(searchRaw), `"folder_id":"folder_work"`) {
		t.Errorf("SearchConversations item missing folder_id: %s", searchRaw)
	}
}
