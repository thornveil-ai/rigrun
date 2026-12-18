// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/storage"
)

// FINISH.md P3-3380 -- DELETE HID IT FROM THE OWNER AND KEPT SERVING IT TO
// EVERYONE ELSE.
//
// Found while measuring [[P3-222]]'s question (2): what a purge should do to
// the shares that reference a conversation. Before that question can be
// answered, a narrower fact had to be checked, and it was worse than the
// question.
//
// Every delete route in the product reaches chat.Service.DeleteConversation,
// which sets `DeletedAt` and rewrites the file. `ListConversations` hides such
// a row, which is why the owner sees the conversation go. The PUBLIC share
// path calls `chatStore.LoadConversation` directly -- deliberately, to bypass
// user scoping -- and that function decodes the file and checks nothing.
// `DeletedAt` appeared ZERO times in share_handlers.go.
//
// So a user pressed Delete, watched the conversation disappear, and a stranger
// holding the link went on reading it, with no surface anywhere that would
// have shown the owner it was still up.
//
// The fix is a branch the handler already had: the "no longer exists" 404 it
// serves when the conversation file is gone. This is the same fact arriving by
// a different route.
//
// WHAT THIS DOES NOT DECIDE, and it is [[P3-222]]'s, not this row's: whether a
// PURGE should revoke the share RECORD, or refuse while a share exists. This
// only stops the content being served. The share row still exists and still
// resolves -- to a 404.
func TestADeletedConversationIsNotServedThroughItsShareLink(t *testing.T) {
	t.Parallel()

	s, shareStore, chatStore, convID := setupShareTestServer(t)

	share := &storage.Share{ConversationID: convID, UserID: "user1"}
	if err := shareStore.Create(share, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	// THE CONTROL ARM FIRST. A test that only checked the 404 would pass
	// against a build where the share path was broken outright.
	req := httptest.NewRequest(http.MethodGet, "/share/"+share.ID, nil)
	req.SetPathValue("shareId", share.ID)
	w := httptest.NewRecorder()
	s.handlePublicShareView(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("precondition: a LIVE conversation was not served: %d %s", w.Code, w.Body.String())
	}
	var live PublicShareResponse
	if err := json.Unmarshal(w.Body.Bytes(), &live); err != nil {
		t.Fatalf("unmarshal live response: %v", err)
	}
	if len(live.Conversation.Messages) == 0 {
		t.Fatal("precondition: the live share carried no messages, so nothing was being protected")
	}

	// The delete, written the way Service.DeleteConversation writes it.
	conv, messages, err := chatStore.LoadConversation(convID)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	now := time.Now()
	conv.DeletedAt = &now
	conv.UpdatedAt = now
	if err := chatStore.SaveConversation(conv, messages); err != nil {
		t.Fatalf("save the soft delete: %v", err)
	}

	req2 := httptest.NewRequest(http.MethodGet, "/share/"+share.ID, nil)
	req2.SetPathValue("shareId", share.ID)
	w2 := httptest.NewRecorder()
	s.handlePublicShareView(w2, req2)

	if w2.Code != http.StatusNotFound {
		t.Fatalf("a deleted conversation is still served through its share link: %d\nbody: %s",
			w2.Code, w2.Body.String())
	}

	// And the body must not carry the content it just refused to serve.
	if body := w2.Body.String(); len(body) > 0 {
		var leaked PublicShareResponse
		if json.Unmarshal([]byte(body), &leaked) == nil && len(leaked.Conversation.Messages) > 0 {
			t.Errorf("the refusal carried %d message(s) of the deleted conversation",
				len(leaked.Conversation.Messages))
		}
	}
}

// TestALiveSharedConversationIsServed is the same precondition the refusal
// test above checks first, given its own name so the instrument can count it.
//
// `check-positive-controls` reports this file as "1 refusal test, 0 controls",
// and it is not wrong about what it can see: its own header says a positive
// control "routinely lives INSIDE a refusal-named test", which is where 71F
// put this one. Grandfathering the file would spend the gate on a file that
// already does the right thing, so the control is named instead.
//
// The arm inside the refusal test STAYS. Removing it would make that test
// depend on this one having run first, which Go does not guarantee and
// t.Parallel() actively breaks.
func TestALiveSharedConversationIsServed(t *testing.T) {
	t.Parallel()

	s, shareStore, _, convID := setupShareTestServer(t)

	share := &storage.Share{ConversationID: convID, UserID: "user1"}
	if err := shareStore.Create(share, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/share/"+share.ID, nil)
	req.SetPathValue("shareId", share.ID)
	w := httptest.NewRecorder()
	s.handlePublicShareView(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("a LIVE shared conversation is not served through its share link: "+
			"%d\nbody: %s\nWhile this fails, the refusal in this file proves nothing: "+
			"a build that broke sharing outright would satisfy it.", w.Code, w.Body.String())
	}

	var got PublicShareResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("share response is not a PublicShareResponse: %v\nbody: %s",
			err, w.Body.String())
	}
	if len(got.Conversation.Messages) == 0 {
		t.Error("the live share carried zero messages, so \"served\" and \"refused\" " +
			"are the same observation and nothing is being protected")
	}
}
