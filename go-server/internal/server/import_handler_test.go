// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// Import is verified through the router, never by calling chat.ImportJSON.
//
// P1-9 was not a broken function — ImportJSON and ImportEncrypted were finished
// and correct. It was a function nothing called. A test that invokes the helper
// passes identically whether or not the route exists, which is exactly how five
// finished features in this repo shipped unreachable. Every request below goes
// through srv.router, so deleting the route registration fails these tests.

// newImportTestServer returns a server whose chat endpoints are backed by an
// empty on-disk store in a temp dir.
func newImportTestServer(t *testing.T) *Server {
	t.Helper()
	store, err := chat.NewChatStoreWithDir(filepath.Join(t.TempDir(), "chat"))
	if err != nil {
		t.Fatalf("create chat store: %v", err)
	}
	srv := NewServer(0)
	srv.chatService = chat.NewService(store)
	return srv
}

// seedBranchedConversation builds a conversation with a real branch point so the
// round trip has a tree to lose, not just a list:
//
//	root(system) -> user "what is 2+2" -> assistant "four"      (branch A)
//	                                   -> assistant "the answer is 4" (branch B) -> user "thanks"
//
// classification is a parameter because P0-86 gave the export routes a
// server-side policy: CUI is exportable only as an encrypted archive, so the
// PLAINTEXT round trip has to seed a level a plaintext export is permitted to
// produce. The ENCRYPTED round trip keeps CUI, which is the level that makes
// that test worth running -- and "unclassified" is still a real assertion on
// the plaintext side now that import refuses a file with no marking rather
// than defaulting one in (P0-111).
func seedBranchedConversation(t *testing.T, srv *Server, classification string) string {
	t.Helper()
	svc := srv.chatService

	conv, err := svc.CreateConversation(testConvUser, chat.CreateConversationRequest{
		Title:          "Arithmetic",
		Model:          "test-model",
		SystemPrompt:   "You are terse.",
		Classification: classification,
	})
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}

	add := func(parent *string, role chat.MessageRole, text string) string {
		t.Helper()
		msg, err := svc.AddMessage(testConvUser, conv.ID, chat.AddMessageRequest{
			ParentID: parent,
			Role:     role,
			Content:  chat.MessageContent{Type: "text", Text: text},
		})
		if err != nil {
			t.Fatalf("add message %q: %v", text, err)
		}
		return msg.ID
	}

	root := conv.RootID
	question := add(&root, chat.RoleUser, "what is 2+2")
	add(&question, chat.RoleAssistant, "four")
	verbose := add(&question, chat.RoleAssistant, "the answer is 4")
	add(&verbose, chat.RoleUser, "thanks")

	return conv.ID
}

// exportViaRoute downloads a conversation through the real export endpoint.
func exportViaRoute(t *testing.T, srv *Server, convID string) []byte {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/conversations/"+convID+"/export?format=json", nil)
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("export route: status %d, body %s", w.Code, w.Body.String())
	}
	return w.Body.Bytes()
}

// exportEncryptedViaRoute downloads the AES-256-GCM form through the export endpoint.
func exportEncryptedViaRoute(t *testing.T, srv *Server, convID, passphrase string) []byte {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"encrypted": true, "passphrase": passphrase})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/conversations/"+convID+"/export", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("encrypted export route: status %d, body %s", w.Code, w.Body.String())
	}
	return w.Body.Bytes()
}

// importViaRoute POSTs raw bytes at the import route and returns the recorder.
func importViaRoute(t *testing.T, srv *Server, payload []byte, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/conversations/import", bytes.NewReader(payload))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)
	return w
}

// importedConversation is the 201 body of the import route.
type importedConversation struct {
	chat.Conversation
	SourceID         string `json:"source_id"`
	MessagesImported int    `json:"messages_imported"`
}

// fetchConversation reads a conversation back through GET /api/v1/conversations/{id},
// so the assertions see what a client would see rather than in-process state.
func fetchConversation(t *testing.T, srv *Server, convID string) (chat.Conversation, []*chat.Message) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/conversations/"+convID, nil)
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("get conversation %s: status %d, body %s", convID, w.Code, w.Body.String())
	}
	var got struct {
		chat.Conversation
		Messages []*chat.Message `json:"messages"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode conversation: %v", err)
	}
	return got.Conversation, got.Messages
}

// treeShape reduces a message list to the parent/role/content facts the tree is
// made of, keyed by message ID. Import keeps message IDs by design, so equality
// of two shapes is equality of two trees.
type treeShape map[string][3]string

func shapeOfMessages(msgs []*chat.Message) treeShape {
	shape := make(treeShape, len(msgs))
	for _, m := range msgs {
		parent := ""
		if m.ParentID != nil {
			parent = *m.ParentID
		}
		shape[m.ID] = [3]string{parent, string(m.Role), m.Content.Text}
	}
	return shape
}

// ROUND TRIP

func TestImportConversationRouteRoundTrip(t *testing.T) {
	t.Parallel()

	source := newImportTestServer(t)
	srcID := seedBranchedConversation(t, source, "unclassified")
	srcConv, srcMessages := fetchConversation(t, source, srcID)
	payload := exportViaRoute(t, source, srcID)

	// A clean store on a different server: nothing here but what the import puts in.
	dest := newImportTestServer(t)

	w := importViaRoute(t, dest, payload, map[string]string{"Content-Type": "application/json"})
	if w.Code != http.StatusCreated {
		t.Fatalf("import route: status %d, body %s", w.Code, w.Body.String())
	}

	var resp importedConversation
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode import response: %v", err)
	}
	if resp.SourceID != srcID {
		t.Errorf("source_id = %q, want %q", resp.SourceID, srcID)
	}
	if resp.ID == srcID {
		t.Errorf("imported conversation kept the file's ID %q; a new one must be minted", resp.ID)
	}
	if !strings.HasPrefix(resp.ID, "conv_") {
		t.Errorf("minted ID %q does not look like a conversation ID", resp.ID)
	}
	if resp.MessagesImported != len(srcMessages) {
		t.Errorf("messages_imported = %d, want %d", resp.MessagesImported, len(srcMessages))
	}

	gotConv, gotMessages := fetchConversation(t, dest, resp.ID)

	if gotConv.Title != srcConv.Title {
		t.Errorf("title = %q, want %q", gotConv.Title, srcConv.Title)
	}
	if gotConv.Model != srcConv.Model {
		t.Errorf("model = %q, want %q", gotConv.Model, srcConv.Model)
	}
	if gotConv.Classification != srcConv.Classification {
		t.Errorf("classification = %q, want %q", gotConv.Classification, srcConv.Classification)
	}
	if !gotConv.CreatedAt.Equal(srcConv.CreatedAt) {
		t.Errorf("created_at = %v, want %v (import must not restamp it)", gotConv.CreatedAt, srcConv.CreatedAt)
	}
	// AC-3: the conversation belongs to whoever POSTed it, not to whatever the file says.
	if gotConv.UserID != testConvUser {
		t.Errorf("user_id = %q, want %q", gotConv.UserID, testConvUser)
	}
	// SystemPrompt is not an envelope field; it survives only because the handler
	// recovers it from the root sentinel message.
	if gotConv.SystemPrompt != srcConv.SystemPrompt {
		t.Errorf("system_prompt = %q, want %q", gotConv.SystemPrompt, srcConv.SystemPrompt)
	}
	if gotConv.RootID != srcConv.RootID {
		t.Errorf("root_id = %q, want %q", gotConv.RootID, srcConv.RootID)
	}

	// The whole tree, not just the active path.
	if len(gotMessages) != len(srcMessages) {
		t.Fatalf("imported %d messages, want %d", len(gotMessages), len(srcMessages))
	}
	if want, got := shapeOfMessages(srcMessages), shapeOfMessages(gotMessages); !reflect.DeepEqual(want, got) {
		t.Errorf("message tree differs after round trip\n want: %v\n  got: %v", want, got)
	}

	// The branch point specifically: a flattened import would silently drop a
	// sibling. Counted from ParentID rather than Message.Children because Children
	// is `json:"-"` — it is recomputed on load and never crosses the wire.
	childCount := map[string]int{}
	for _, m := range gotMessages {
		if m.ParentID != nil {
			childCount[*m.ParentID]++
		}
	}
	branchPoints := 0
	for _, n := range childCount {
		if n > 1 {
			branchPoints++
		}
	}
	if branchPoints != 1 {
		t.Errorf("imported tree has %d branch points, want 1", branchPoints)
	}

	// Every message must be re-stamped with the new conversation ID.
	for _, m := range gotMessages {
		if m.ConversationID != resp.ID {
			t.Errorf("message %s carries conversation_id %q, want %q", m.ID, m.ConversationID, resp.ID)
		}
	}
}

// ENCRYPTED ROUND TRIP

func TestImportConversationRouteEncrypted(t *testing.T) {
	t.Parallel()

	const passphrase = "correct horse battery staple"

	source := newImportTestServer(t)
	srcID := seedBranchedConversation(t, source, "cui")
	_, srcMessages := fetchConversation(t, source, srcID)
	payload := exportEncryptedViaRoute(t, source, srcID, passphrase)

	dest := newImportTestServer(t)

	// No passphrase: the ciphertext is undecryptable, and saying so is the whole point.
	if w := importViaRoute(t, dest, payload, nil); w.Code != http.StatusBadRequest {
		t.Errorf("encrypted import without passphrase: status %d, want 400 (body %s)", w.Code, w.Body.String())
	}

	// Wrong passphrase fails the GCM tag.
	if w := importViaRoute(t, dest, payload, map[string]string{"X-Import-Passphrase": "wrong"}); w.Code != http.StatusBadRequest {
		t.Errorf("encrypted import with wrong passphrase: status %d, want 400 (body %s)", w.Code, w.Body.String())
	}

	w := importViaRoute(t, dest, payload, map[string]string{
		"Content-Type":        "application/octet-stream",
		"X-Import-Passphrase": passphrase,
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("encrypted import: status %d, body %s", w.Code, w.Body.String())
	}

	var resp importedConversation
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode import response: %v", err)
	}

	_, gotMessages := fetchConversation(t, dest, resp.ID)
	if want, got := shapeOfMessages(srcMessages), shapeOfMessages(gotMessages); !reflect.DeepEqual(want, got) {
		t.Errorf("message tree differs after encrypted round trip\n want: %v\n  got: %v", want, got)
	}
}

// COLLISION

// TestImportConversationRouteNeverOverwrites imports a file into the very store it
// came from, twice. The chosen collision behaviour is that a collision cannot
// happen: each import mints a fresh ID, so the conversation already holding the
// file's ID is left byte-for-byte alone.
func TestImportConversationRouteNeverOverwrites(t *testing.T) {
	t.Parallel()

	srv := newImportTestServer(t)
	srcID := seedBranchedConversation(t, srv, "unclassified")
	payload := exportViaRoute(t, srv, srcID)

	// Change the original after exporting: if an import overwrote it, the edit
	// would vanish and the assertion below would catch it.
	newTitle := "Arithmetic (edited after export)"
	if _, err := srv.chatService.UpdateConversation(testConvUser, srcID, chat.UpdateConversationRequest{Title: &newTitle}); err != nil {
		t.Fatalf("update source conversation: %v", err)
	}

	var ids []string
	for i := 0; i < 2; i++ {
		w := importViaRoute(t, srv, payload, map[string]string{"Content-Type": "application/json"})
		if w.Code != http.StatusCreated {
			t.Fatalf("import %d: status %d, body %s", i, w.Code, w.Body.String())
		}
		var resp importedConversation
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode import %d: %v", i, err)
		}
		if resp.ID == srcID {
			t.Fatalf("import %d reused the existing conversation ID %q", i, srcID)
		}
		ids = append(ids, resp.ID)
	}

	if ids[0] == ids[1] {
		t.Errorf("two imports produced the same conversation ID %q; the second overwrote the first", ids[0])
	}

	// The conversation that owns the ID inside the file is untouched.
	orig, origMessages := fetchConversation(t, srv, srcID)
	if orig.Title != newTitle {
		t.Errorf("original conversation title = %q, want %q — the import overwrote it", orig.Title, newTitle)
	}
	if len(origMessages) != 5 {
		t.Errorf("original conversation has %d messages, want 5", len(origMessages))
	}

	// Three conversations now exist: the original and two independent copies.
	for _, id := range ids {
		if _, msgs := fetchConversation(t, srv, id); len(msgs) != 5 {
			t.Errorf("imported conversation %s has %d messages, want 5", id, len(msgs))
		}
	}
}

// REJECTIONS

func TestImportConversationRouteRejectsBadPayloads(t *testing.T) {
	t.Parallel()

	srv := newImportTestServer(t)

	validEnvelope := func(mutate func(m map[string]any)) []byte {
		env := map[string]any{
			"version":     chat.ExportSchemaVersion,
			"exported_at": "2026-01-01T00:00:00Z",
			"conversation": map[string]any{
				"id":             "conv_deadbeefdeadbeef",
				"title":          "T",
				"model":          "m",
				"classification": "unclassified",
				"messages": []any{map[string]any{
					"id":         "msg_1",
					"role":       "system",
					"content":    map[string]any{"type": "text", "text": ""},
					"created_at": "2026-01-01T00:00:00Z",
				}},
			},
		}
		mutate(env)
		b, err := json.Marshal(env)
		if err != nil {
			t.Fatalf("marshal envelope: %v", err)
		}
		return b
	}

	tests := []struct {
		name    string
		payload []byte
		headers map[string]string
		want    int
	}{
		{
			// Over the 1 MB ceiling. The padding sits inside a JSON string so the
			// rejection is about size, not about being unparseable.
			name: "oversized",
			payload: append(append([]byte(`{"version":"1.0","pad":"`),
				bytes.Repeat([]byte("A"), MaxImportBodySize+1)...), []byte(`"}`)...),
			headers: map[string]string{"Content-Type": "application/json"},
			want:    http.StatusRequestEntityTooLarge,
		},
		{
			name:    "truncated json",
			payload: []byte(`{"version":"1.0","conversation":`),
			headers: map[string]string{"Content-Type": "application/json"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "empty body",
			payload: nil,
			headers: map[string]string{"Content-Type": "application/json"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "unsupported schema version",
			payload: validEnvelope(func(m map[string]any) { m["version"] = "9.9" }),
			headers: map[string]string{"Content-Type": "application/json"},
			want:    http.StatusBadRequest,
		},
		{
			name: "no messages",
			payload: validEnvelope(func(m map[string]any) {
				m["conversation"].(map[string]any)["messages"] = []any{}
			}),
			headers: map[string]string{"Content-Type": "application/json"},
			want:    http.StatusBadRequest,
		},
		{
			name: "unknown classification",
			payload: validEnvelope(func(m map[string]any) {
				m["conversation"].(map[string]any)["classification"] = "ultra_secret"
			}),
			headers: map[string]string{"Content-Type": "application/json"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "binary garbage without passphrase",
			payload: []byte{0x01, 0x02, 0x03, 0x04},
			headers: nil,
			want:    http.StatusBadRequest,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			w := importViaRoute(t, srv, tc.payload, tc.headers)
			if w.Code != tc.want {
				t.Errorf("status %d, want %d (body %s)", w.Code, tc.want, w.Body.String())
			}
		})
	}

	// Nothing above may have created a conversation.
	list, err := srv.chatService.ListConversations(testConvUser, chat.PageCursor{Limit: 50}, true)
	if err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	if list.Total != 0 {
		t.Errorf("rejected imports created %d conversations, want 0", list.Total)
	}
}
