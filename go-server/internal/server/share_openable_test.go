// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-108, P3-123, P0-113 — share does the thing it promises.
//
// Every test here fails on the code as it was. The three defects share one
// shape: machinery that is real, reachable and wrong about who it is for.
//
//	P0-108  the password check compared against a value the user was never
//	        shown, so the correct password returned 401
//	P3-123  the URL returned application/json, so a browser could not supply
//	        the header the 401 asked for
//	P0-113  the ownership check exempted an identity, and then the identity it
//	        exempted stopped being the one that arrives
//
// These drive the handlers rather than the router because setupShareTestServer
// wires the stores directly onto a Server; the same flows are exercised through
// the real HTTP surface, on the real binary started with the desktop's own
// arguments, in the reproduction quoted in share_viewer.go.

package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// browserAccept is what Chrome and Firefox send when following a link.
const browserAccept = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"

// TestPasswordProtectedShareOpensWithTheTypedPassword is the row's acceptance
// criterion, stated as narrowly as it can be: the string the user typed into
// the dialog opens the link.
//
// Before: share-utils.ts replaced that string with
// SHA-256(SHA-256(convID)+password) and the server bcrypted the digest, so the
// typed password produced 401 and only the digest -- never displayed, not
// derivable by a recipient -- produced 200.
func TestPasswordProtectedShareOpensWithTheTypedPassword(t *testing.T) {
	t.Parallel()

	s, _, _, convID := setupShareTestServer(t)

	const typed = "correct horse battery staple"

	// Create the share the way the dialog does: through the handler, with the
	// password in the request body.
	body := `{"expiry":"7d","permission":"view","password":"` + typed + `"}`
	req := httptest.NewRequest(http.MethodPost, "/v1/conversations/"+convID+"/share", strings.NewReader(body))
	req.SetPathValue("id", convID)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.handleCreateShare(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("create share: %d %s", w.Code, w.Body.String())
	}
	var created ShareLinkResponse
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatalf("unmarshal create response: %v", err)
	}
	if !created.HasPassword {
		t.Fatal("the share was created without a password")
	}

	// The password, as typed, in the header the 401 names.
	req = httptest.NewRequest(http.MethodGet, "/share/"+created.ID, nil)
	req.SetPathValue("shareId", created.ID)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Share-Password", typed)
	w = httptest.NewRecorder()
	s.handlePublicShareView(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("the password the user typed returned %d, want 200.\n"+
			"A password-protected share link that its own author cannot open is the whole of P0-108.\nBody: %s",
			w.Code, w.Body.String())
	}

	// And a wrong password still does not.
	req = httptest.NewRequest(http.MethodGet, "/share/"+created.ID, nil)
	req.SetPathValue("shareId", created.ID)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Share-Password", typed+"x")
	w = httptest.NewRecorder()
	s.handlePublicShareView(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("a wrong password returned %d, want 401", w.Code)
	}

	// Belt and braces on the specific wrong answer that used to be the right
	// one: the digest the old client transmitted must not be an alternative key.
	digest := legacyClientDigest(convID, typed)
	req = httptest.NewRequest(http.MethodGet, "/share/"+created.ID, nil)
	req.SetPathValue("shareId", created.ID)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Share-Password", digest)
	w = httptest.NewRecorder()
	s.handlePublicShareView(w, req)
	if w.Code == http.StatusOK {
		t.Fatalf("the old client-side digest still opens the link; the pre-hash was not removed, only duplicated")
	}
}

// legacyClientDigest reproduces the hashSharePassword() that share-utils.ts used
// to apply before transmission: SHA-256(SHA-256(conversationId) + password).
func legacyClientDigest(convID, password string) string {
	salt := sha256.Sum256([]byte(convID))
	combined := append(salt[:], []byte(password)...)
	digest := sha256.Sum256(combined)
	return hex.EncodeToString(digest[:])
}

// TestBrowserGetsAViewerAndAProgramGetsJSON is P3-123: the same URL has to
// answer a person and a program, because there is nowhere else for the person
// to be sent -- the app has exactly two pages and neither is a share viewer.
func TestBrowserGetsAViewerAndAProgramGetsJSON(t *testing.T) {
	t.Parallel()

	s, shareStore, _, convID := setupShareTestServer(t)
	share := &storage.Share{ConversationID: convID, UserID: httputil.Unauthenticated}
	if err := shareStore.Create(share, "hunter2"); err != nil {
		t.Fatalf("create share: %v", err)
	}

	// A browser following the link. Note the share IS password protected: the
	// page must still be served, because the page is the only thing that can
	// ask for the password.
	req := httptest.NewRequest(http.MethodGet, "/share/"+share.ID, nil)
	req.SetPathValue("shareId", share.ID)
	req.Header.Set("Accept", browserAccept)
	w := httptest.NewRecorder()
	s.handlePublicShareView(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("a browser got %d from a share link, want 200: %s", w.Code, w.Body.String())
	}
	if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("a browser got Content-Type %q; a person following this link sees a JSON dump", ct)
	}
	page := w.Body.String()
	for _, want := range []string{`id="password-form"`, `type="password"`, `/share/_viewer.js`} {
		if !strings.Contains(page, want) {
			t.Fatalf("the viewer page has no %s; there is no way for a browser to supply X-Share-Password", want)
		}
	}
	// The shell must not carry conversation data: it is served before the store
	// is consulted, so a password-protected share cannot leak through it.
	if strings.Contains(page, "Test Conversation") {
		t.Fatalf("the viewer shell embedded the conversation, defeating the password check:\n%s", page)
	}

	// The same URL, asked as a program asks.
	req = httptest.NewRequest(http.MethodGet, "/share/"+share.ID, nil)
	req.SetPathValue("shareId", share.ID)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Share-Password", "hunter2")
	w = httptest.NewRecorder()
	s.handlePublicShareView(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("the JSON path returned %d: %s", w.Code, w.Body.String())
	}
	if ct := w.Header().Get("Content-Type"); !strings.Contains(ct, "json") {
		t.Fatalf("content negotiation broke the API: got %q", ct)
	}

	// And the two Accept values that mean "I did not ask" -- curl's default and
	// none at all -- keep the behaviour they had, so nothing already scripted
	// against this endpoint starts receiving a web page.
	for _, accept := range []string{"*/*", ""} {
		req = httptest.NewRequest(http.MethodGet, "/share/"+share.ID, nil)
		req.SetPathValue("shareId", share.ID)
		if accept != "" {
			req.Header.Set("Accept", accept)
		}
		req.Header.Set("X-Share-Password", "hunter2")
		w = httptest.NewRecorder()
		s.handlePublicShareView(w, req)
		if ct := w.Header().Get("Content-Type"); !strings.Contains(ct, "json") {
			t.Fatalf("Accept %q now returns %q; an existing script against this endpoint gets HTML", accept, ct)
		}
	}
}

// TestViewerShellDoesNotRevealWhetherAShareExists: the page is served before
// the store is touched, so it cannot be used to enumerate ids.
func TestViewerShellDoesNotRevealWhetherAShareExists(t *testing.T) {
	t.Parallel()

	s, shareStore, _, convID := setupShareTestServer(t)
	real := &storage.Share{ConversationID: convID, UserID: httputil.Unauthenticated}
	if err := shareStore.Create(real, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	get := func(id string) (int, string) {
		req := httptest.NewRequest(http.MethodGet, "/share/"+id, nil)
		req.SetPathValue("shareId", id)
		req.Header.Set("Accept", browserAccept)
		w := httptest.NewRecorder()
		s.handlePublicShareView(w, req)
		return w.Code, w.Body.String()
	}

	realCode, realBody := get(real.ID)
	fakeCode, fakeBody := get("ffffffffffffffffffffffffffffffff")
	if realCode != fakeCode || realBody != fakeBody {
		t.Fatalf("the viewer shell differs for a real id (%d) and an invented one (%d); it can be used to probe which share ids exist", realCode, fakeCode)
	}

	// And loading the page must not count as a view -- a link that gains views
	// from previews and link-unfurlers reports a number its owner cannot trust.
	after, err := shareStore.Get(real.ID)
	if err != nil {
		t.Fatalf("reload share: %v", err)
	}
	if after.AccessCount != 0 {
		t.Fatalf("serving the viewer shell incremented the view count to %d", after.AccessCount)
	}
}

// TestSharePayloadIsWhatTheDialogPromises is the second half of P0-108. The
// dialog said "Recipients can view this conversation (read-only)"; the payload
// said considerably more than that.
func TestSharePayloadIsWhatTheDialogPromises(t *testing.T) {
	t.Parallel()

	s, shareStore, chatStore, _ := setupShareTestServer(t)

	now := time.Now()
	kept := "msg_kept"
	root := "msg_root"
	conv := &chat.Conversation{
		ID:             "conv_leaky",
		UserID:         "the-sharers-account-id",
		Title:          "Leaky",
		Model:          "test-model",
		SystemPrompt:   "SYSTEM PROMPT THE SHARER WROTE",
		Classification: "unclassified",
		CreatedAt:      now,
		UpdatedAt:      now,
		RootID:         root,
	}
	messages := []*chat.Message{
		{
			ID:             root,
			ConversationID: conv.ID,
			Role:           chat.RoleUser,
			Content:        chat.MessageContent{Type: "text", Text: "here is a file"},
			ActiveChildID:  &kept,
			CreatedAt:      now,
			Status:         chat.StatusDelivered,
			Metadata: json.RawMessage(`{"attachments":[{"fileId":"file_HANDLE_INTO_V1_FILES",` +
				`"name":"severance.pdf","mimeType":"application/pdf","sizeBytes":9}]}`),
		},
		{
			ID:             kept,
			ConversationID: conv.ID,
			ParentID:       &root,
			Role:           chat.RoleAssistant,
			Content:        chat.MessageContent{Type: "text", Text: "the answer they kept"},
			CreatedAt:      now,
			Status:         chat.StatusDelivered,
			Metadata:       json.RawMessage(`{"thinking":"CHAIN OF THOUGHT THE USER NEVER MEANT TO SEND"}`),
		},
		{
			ID:             "msg_abandoned",
			ConversationID: conv.ID,
			ParentID:       &root,
			Role:           chat.RoleAssistant,
			Content:        chat.MessageContent{Type: "text", Text: "THE DRAFT THEY NAVIGATED AWAY FROM"},
			CreatedAt:      now,
			Status:         chat.StatusDelivered,
		},
	}
	if err := chatStore.SaveConversation(conv, messages); err != nil {
		t.Fatalf("save conversation: %v", err)
	}

	share := &storage.Share{ConversationID: conv.ID, UserID: httputil.Unauthenticated}
	if err := shareStore.Create(share, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/share/"+share.ID, nil)
	req.SetPathValue("shareId", share.ID)
	req.Header.Set("Accept", "application/json")
	w := httptest.NewRecorder()
	s.handlePublicShareView(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("public view: %d %s", w.Code, w.Body.String())
	}
	body := w.Body.String()

	for _, leak := range []struct{ needle, what string }{
		{"the-sharers-account-id", "the sharer's account id"},
		{"SYSTEM PROMPT THE SHARER WROTE", "the sharer's system prompt"},
		{"CHAIN OF THOUGHT THE USER NEVER MEANT TO SEND", "the model's chain of thought"},
		{"THE DRAFT THEY NAVIGATED AWAY FROM", "an answer the user replaced and navigated away from"},
		{"file_HANDLE_INTO_V1_FILES", "an attachment's file id, which addresses /v1/files"},
	} {
		if strings.Contains(body, leak.needle) {
			t.Errorf("the share payload published %s, which the dialog does not disclose:\n%s", leak.what, body)
		}
	}

	// Not "deny everything": the thread the user believes they shared is there,
	// and an attachment's NAME survives, because a transcript that silently
	// drops a turn's file is lying in the other direction.
	for _, want := range []string{"the answer they kept", "here is a file", "severance.pdf"} {
		if !strings.Contains(body, want) {
			t.Errorf("the share payload dropped %q, which the recipient is meant to see:\n%s", want, body)
		}
	}

	var resp PublicShareResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if resp.Conversation.BranchesOmitted != 1 {
		t.Errorf("branches_omitted = %d, want 1; the viewer tells the reader what was trimmed and cannot if this is wrong",
			resp.Conversation.BranchesOmitted)
	}
}

// TestDeleteShareRefusesAnotherUsersShare is P0-113's acceptance criterion.
//
// The guard read `userID != "anonymous" && ...`, so a caller resolving to
// "anonymous" skipped it entirely. This is the case the exemption let through.
func TestDeleteShareRefusesAnotherUsersShare(t *testing.T) {
	t.Parallel()

	s, shareStore, _, convID := setupShareTestServer(t)

	// The caller here presents no claims, so getUserID resolves to "anonymous"
	// -- the exact identity the old clause exempted.
	share := &storage.Share{ConversationID: convID, UserID: "somebody-else"}
	if err := shareStore.Create(share, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	req := httptest.NewRequest(http.MethodDelete, "/v1/conversations/"+convID+"/share/"+share.ID, nil)
	req.SetPathValue("id", convID)
	req.SetPathValue("shareId", share.ID)
	w := httptest.NewRecorder()
	s.handleDeleteShare(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("deleting another user's share returned %d, want 404 (matching ownedTemplate and ownedBuild: "+
			"403 would confirm the id exists): %s", w.Code, w.Body.String())
	}

	// And it must actually still be there. A 404 that deleted the row anyway
	// would pass the status assertion and lose the data.
	if _, err := shareStore.Get(share.ID); err != nil {
		t.Fatalf("the share was deleted despite the refusal: %v", err)
	}
}

// TestDeleteShareStillWorksForItsOwner keeps the fix from being "deny
// everything", which would pass the test above and break revoke.
func TestDeleteShareStillWorksForItsOwner(t *testing.T) {
	t.Parallel()

	s, shareStore, _, convID := setupShareTestServer(t)

	// Owner == caller, which is the case the exemption was written for and
	// never needed: handleCreateShare stamps the caller onto the share.
	share := &storage.Share{ConversationID: convID, UserID: httputil.Unauthenticated}
	if err := shareStore.Create(share, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	req := httptest.NewRequest(http.MethodDelete, "/v1/conversations/"+convID+"/share/"+share.ID, nil)
	req.SetPathValue("id", convID)
	req.SetPathValue("shareId", share.ID)
	w := httptest.NewRecorder()
	s.handleDeleteShare(w, req)
	if w.Code != http.StatusNoContent {
		t.Fatalf("the owner could not revoke their own share: %d %s", w.Code, w.Body.String())
	}
}

// TestDeleteShareAgreesWithShareStatusAboutOwnerlessShares.
//
// 31C left a share with NO recorded owner visible on the status route, on the
// reasoning that hiding a live credential from the only person who can revoke
// it is worse than showing it. That reasoning only holds if the revoke actually
// works, so the two rules have to be the same rule.
func TestDeleteShareAgreesWithShareStatusAboutOwnerlessShares(t *testing.T) {
	t.Parallel()

	s, shareStore, _, convID := setupShareTestServer(t)

	share := &storage.Share{ConversationID: convID} // no owner: pre-UserID data
	if err := shareStore.Create(share, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/v1/conversations/"+convID+"/share", nil)
	req.SetPathValue("id", convID)
	w := httptest.NewRecorder()
	s.handleGetShareStatus(w, req)
	if !strings.Contains(w.Body.String(), share.ID) {
		t.Fatalf("31C's allowance for an ownerless share was removed from the status route: %s", w.Body.String())
	}

	req = httptest.NewRequest(http.MethodDelete, "/v1/conversations/"+convID+"/share/"+share.ID, nil)
	req.SetPathValue("id", convID)
	req.SetPathValue("shareId", share.ID)
	w = httptest.NewRecorder()
	s.handleDeleteShare(w, req)
	if w.Code != http.StatusNoContent {
		t.Fatalf("the status route offers this share and delete refuses it (%d): the dialog grows a revoke button that 404s, "+
			"and an unrevokable link is what the allowance exists to prevent", w.Code)
	}
}

// TestShareStatusReportsWhetherTheLinkLeavesTheMachine is P3-123's other half.
func TestShareStatusReportsWhetherTheLinkLeavesTheMachine(t *testing.T) {
	t.Parallel()

	s, _, _, convID := setupShareTestServer(t)

	req := httptest.NewRequest(http.MethodGet, "/v1/conversations/"+convID+"/share", nil)
	req.SetPathValue("id", convID)
	req.Host = "127.0.0.1:8899" // what a desktop install actually serves
	w := httptest.NewRecorder()
	s.handleGetShareStatus(w, req)

	var status ShareStatusResponse
	if err := json.Unmarshal(w.Body.Bytes(), &status); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if !status.LocalOnly {
		t.Fatalf("a link built from 127.0.0.1 was not reported as local-only; the dialog cannot tell the user "+
			"that the URL it is about to copy to their clipboard opens nowhere else: %s", w.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/v1/conversations/"+convID+"/share", nil)
	req.SetPathValue("id", convID)
	req.Host = "rig.example.com"
	w = httptest.NewRecorder()
	s.handleGetShareStatus(w, req)
	if err := json.Unmarshal(w.Body.Bytes(), &status); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if status.LocalOnly {
		t.Fatal("a link built from a routable host was reported as local-only, which would tell the user that a " +
			"link others CAN open cannot leave their computer")
	}
}

// TestAdoptLegacySharesKeepsPreAuthLinksRevokable.
//
// Removing the "anonymous" exemption without this pass makes a real user's
// situation worse: a share written by the pre-authentication desktop stays live
// on the public route while its owner can neither see nor revoke it. Reproduced
// live before the fix; see ShareStore.AdoptLegacyShares.
func TestAdoptLegacySharesKeepsPreAuthLinksRevokable(t *testing.T) {
	t.Parallel()

	_, shareStore, _, convID := setupShareTestServer(t)

	legacy := &storage.Share{ConversationID: convID, UserID: "anonymous"}
	if err := shareStore.Create(legacy, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}
	alsoLegacy := &storage.Share{ConversationID: convID, UserID: "dev"}
	if err := shareStore.Create(alsoLegacy, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}
	// A share that belongs to an actual account must NOT be swept up: that
	// would be taking one person's data and giving it to another.
	someoneElse := &storage.Share{ConversationID: convID, UserID: "a-real-account-uuid"}
	if err := shareStore.Create(someoneElse, ""); err != nil {
		t.Fatalf("create share: %v", err)
	}

	n, err := shareStore.AdoptLegacyShares("local-owner-uuid")
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if n != 2 {
		t.Fatalf("adopted %d shares, want 2", n)
	}

	for _, id := range []string{legacy.ID, alsoLegacy.ID} {
		got, err := shareStore.Get(id)
		if err != nil {
			t.Fatalf("reload %s: %v", id, err)
		}
		if got.UserID != "local-owner-uuid" {
			t.Fatalf("share %s still owned by %q; the desktop owner cannot revoke it", id, got.UserID)
		}
	}
	untouched, err := shareStore.Get(someoneElse.ID)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if untouched.UserID != "a-real-account-uuid" {
		t.Fatalf("adoption claimed a share owned by a real account (%q)", untouched.UserID)
	}

	// An empty user id is refused rather than adopting everything to "".
	if _, err := shareStore.AdoptLegacyShares("  "); err == nil {
		t.Fatal("AdoptLegacyShares accepted an empty user id")
	}
}
