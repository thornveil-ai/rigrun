// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"testing"
)

// FINISH.md P3-218: "`/v1` reports `message_count: 1` for an empty
// conversation, and fixing it moves two other things."
//
// chat.Service.CreateConversation writes a system-role ROOT SENTINEL as the
// root of the message tree. It anchors the tree and carries the system prompt,
// and it exists before the user has said anything. convToResponse counted it
// with len(conv.Messages); chat.ConversationMeta.MessageCount did not. Two
// counts of one conversation, disagreeing by exactly one, forever.
//
// DIRECTION, stated deliberately because the row required it: the sentinel is
// EXCLUDED. An empty conversation reports 0.
//
// The alternative -- count it everywhere, so empty means 1 -- was rejected on
// evidence, not taste. The desktop's isEmptyConversation orphan-cleanup guard
// reads `message_count === 0`; a product where empty means 1 is a product where
// that guard can never fire, so the ORPHAN-FIX cleanup would be permanently
// dead by definition rather than by accident. It would also report the system
// prompt to the user as a message they sent.
//
// These drive the REAL /v1 routes through the real chat service, which is the
// only way the sentinel exists at all -- it is written by CreateConversation,
// not by the test.

// TestEmptyConversationReportsZeroMessages is the direction pin.
//
// TestCreateResponseIsTheSameConversionAsEveryOtherRead proves the create
// response and the GET AGREE. Agreement alone is also satisfied by both
// answering 1, which is the defect with a second copy. This names the number.
func TestEmptyConversationReportsZeroMessages(t *testing.T) {
	srv, _ := newTestServerWithConvStore(t)

	w := doRequest(t, srv, http.MethodPost, "/v1/conversations", map[string]any{
		"summary": "Pier Sixteen Loading Plan",
		"model":   "local",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("create: status = %d, want 201\nBody: %s", w.Code, w.Body.String())
	}
	created := decodeJSON[ConversationResponse](t, w)

	g := doRequest(t, srv, http.MethodGet, "/v1/conversations/"+created.ID, nil)
	if g.Code != http.StatusOK {
		t.Fatalf("get: status = %d, want 200\nBody: %s", g.Code, g.Body.String())
	}
	fetched := decodeJSON[ConversationResponse](t, g)

	// The GET is the one that used to say 1: it reads the stored conversation,
	// which by then has the sentinel in it.
	if fetched.MessageCount != 0 {
		t.Errorf("GET /v1/conversations/{id} message_count = %d, want 0.\n"+
			"P3-218: nobody has said anything in this conversation. The only record in it is the root sentinel "+
			"chat.CreateConversation writes -- a system-role message carrying the system prompt, which is not a turn. "+
			"Counting it reports a message the user never sent, and makes the desktop's isEmptyConversation guard "+
			"(message_count === 0) unable to ever fire.",
			fetched.MessageCount)
	}
	if created.MessageCount != 0 {
		t.Errorf("POST /v1/conversations message_count = %d, want 0", created.MessageCount)
	}
}

// TestMessageCountCountsTurnsNotRecords is the other side: the count must still
// track real messages, so that "exclude the sentinel" cannot be satisfied by
// something that just always answers 0.
func TestMessageCountCountsTurnsNotRecords(t *testing.T) {
	srv, _ := newTestServerWithConvStore(t)

	w := doRequest(t, srv, http.MethodPost, "/v1/conversations", map[string]any{
		"summary": "Pier Sixteen Loading Plan",
		"model":   "local",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("create: status = %d, want 201\nBody: %s", w.Code, w.Body.String())
	}
	id := decodeJSON[ConversationResponse](t, w).ID

	for i, text := range []string{"first", "second"} {
		a := doRequest(t, srv, http.MethodPost, "/v1/conversations/"+id+"/messages", map[string]any{
			"role":    "user",
			"content": map[string]any{"type": "text", "text": text},
		})
		if a.Code != http.StatusCreated && a.Code != http.StatusOK {
			t.Fatalf("add message %d: status = %d\nBody: %s", i, a.Code, a.Body.String())
		}
	}

	g := doRequest(t, srv, http.MethodGet, "/v1/conversations/"+id, nil)
	if g.Code != http.StatusOK {
		t.Fatalf("get: status = %d, want 200\nBody: %s", g.Code, g.Body.String())
	}
	got := decodeJSON[ConversationResponse](t, g).MessageCount
	if got != 2 {
		t.Errorf("message_count after two user turns = %d, want 2.\n"+
			"P3-218: the sentinel is excluded, the turns are not. A count that answered 3 is counting the sentinel; "+
			"a count that answered 0 is not counting messages at all.", got)
	}
}
