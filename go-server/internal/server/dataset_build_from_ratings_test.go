// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/feedback"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/server"
	"github.com/thornveil-ai/rigrun/internal/server/elite"
	"github.com/thornveil-ai/rigrun/internal/training"
)

type datasetTestRig struct {
	chatSvc *chat.Service
	fbStore *feedback.Store
	builder *training.DatasetBuilder
	mux     *http.ServeMux
}

func newDatasetTestRig(t *testing.T) *datasetTestRig {
	t.Helper()
	dir := t.TempDir()
	chatStore, err := chat.NewChatStoreWithDir(filepath.Join(dir, "chat"))
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	chatSvc := chat.NewService(chatStore)

	fbStore, err := feedback.NewStore(filepath.Join(dir, "feedback.db"))
	if err != nil {
		t.Fatalf("feedback.NewStore: %v", err)
	}
	t.Cleanup(func() { _ = fbStore.Close() })

	builder := training.NewDatasetBuilder(fbStore).WithTurnResolver(server.NewChatTurnResolver(chatSvc))
	mux := http.NewServeMux()
	elite.NewService(nil, fbStore, builder, nil, nil).RegisterRoutes(mux)

	return &datasetTestRig{
		chatSvc: chatSvc,
		fbStore: fbStore,
		builder: builder,
		mux:     mux,
	}
}

func (rig *datasetTestRig) doAs(
	t *testing.T,
	subject, role string,
	perms []string,
	method, path, body string,
) *httptest.ResponseRecorder {
	t.Helper()
	var req *http.Request
	if body == "" {
		req = httptest.NewRequest(method, path, nil)
	} else {
		req = httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	}
	claims := &auth.RigRunClaims{Role: role, Perms: perms}
	claims.Subject = subject
	req = req.WithContext(httputil.WithClaims(req.Context(), claims))
	rec := httptest.NewRecorder()
	rig.mux.ServeHTTP(rec, req)
	return rec
}

func (rig *datasetTestRig) ownerDo(t *testing.T, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	return rig.doAs(t, "local-owner", "admin", []string{"read", "write", "admin"}, method, path, body)
}

func (rig *datasetTestRig) buildAsOwner(t *testing.T) training.BuildStatus {
	t.Helper()
	rec := rig.ownerDo(t, http.MethodPost, "/api/v1/elite/dataset/build", `{}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/elite/dataset/build = %d (%s)", rec.Code, rec.Body.String())
	}
	var st training.BuildStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode BuildStatus: %v", err)
	}
	return st
}

func TestOwnerPositiveRatingReachesBuiltDatasetWithoutStoringChatTextInFeedbackDB(t *testing.T) {
	rig := newDatasetTestRig(t)

	conv, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "Air-gapped mode setup",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	userMsg, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "How do I enable air-gapped mode?"},
	})
	if err != nil {
		t.Fatalf("AddMessage(user): %v", err)
	}
	modelName := "gemma4:31b"
	asstMsg, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		ParentID: &userMsg.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "Open Settings -> Routing and enable Air-gapped Mode."},
		Model:    &modelName,
	})
	if err != nil {
		t.Fatalf("AddMessage(assistant): %v", err)
	}

	// Desktop sends {"rating":"positive"} and nothing else.
	rateRec := rig.ownerDo(
		t,
		http.MethodPost,
		"/api/v1/conversations/"+conv.ID+"/messages/"+asstMsg.ID+"/feedback",
		`{"rating":"positive"}`,
	)
	if rateRec.Code != http.StatusOK {
		t.Fatalf("POST feedback = %d (%s)", rateRec.Code, rateRec.Body.String())
	}

	status := rig.buildAsOwner(t)
	if status.Status != "complete" {
		t.Fatalf("status = %q, want complete", status.Status)
	}
	if status.TotalEntries != 1 {
		t.Fatalf("total_entries = %d, want 1", status.TotalEntries)
	}
	if status.ByCategory["conversation"] != 1 {
		t.Errorf("by_category[conversation] = %d, want 1", status.ByCategory["conversation"])
	}

	// Also verify GET /api/v1/elite/dataset/status preserves existing fields and reports the same counts.
	statusGetRec := rig.ownerDo(t, http.MethodGet, "/api/v1/elite/dataset/status", "")
	if statusGetRec.Code != http.StatusOK {
		t.Fatalf("GET dataset/status = %d", statusGetRec.Code)
	}
	var statusGet training.BuildStatus
	if err := json.Unmarshal(statusGetRec.Body.Bytes(), &statusGet); err != nil {
		t.Fatalf("decode GET dataset/status: %v", err)
	}
	if statusGet.TotalEntries != 1 || statusGet.Status != "complete" {
		t.Errorf("GET dataset/status mismatch: %+v", statusGet)
	}

	entries := rig.builder.Entries()
	if len(entries) != 1 {
		t.Fatalf("len(builder.Entries()) = %d, want 1", len(entries))
	}
	if entries[0].Instruction != "How do I enable air-gapped mode?" {
		t.Errorf("instruction = %q, want user message text", entries[0].Instruction)
	}
	if entries[0].Output != "Open Settings -> Routing and enable Air-gapped Mode." {
		t.Errorf("output = %q, want assistant message text", entries[0].Output)
	}
	if entries[0].Model != "gemma4:31b" {
		t.Errorf("model = %q, want gemma4:31b", entries[0].Model)
	}

	// Plain SQLite feedback.db MUST still have empty prompt and response columns after Build!
	storedRows, err := rig.fbStore.ListFeedback(context.Background(), "", 100, 0)
	if err != nil {
		t.Fatalf("ListFeedback: %v", err)
	}
	if len(storedRows) != 1 {
		t.Fatalf("stored feedback rows = %d, want 1", len(storedRows))
	}
	if storedRows[0].Prompt != "" || storedRows[0].Response != "" {
		t.Fatalf("feedback.db leaked chat text: prompt=%q response=%q", storedRows[0].Prompt, storedRows[0].Response)
	}
}

func TestDatasetBuildSkipsTemporaryStreamingAndOptimisticIDs(t *testing.T) {
	rig := newDatasetTestRig(t)
	conv, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "Temp IDs",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	for _, tmpID := range []string{"streaming-1794800001", "optimistic-1794800002"} {
		rec := rig.ownerDo(
			t,
			http.MethodPost,
			"/api/v1/conversations/"+conv.ID+"/messages/"+tmpID+"/feedback",
			`{"rating":"positive"}`,
		)
		if rec.Code != http.StatusOK {
			t.Fatalf("POST feedback(%s) = %d", tmpID, rec.Code)
		}
	}

	st := rig.buildAsOwner(t)
	if st.TotalEntries != 0 {
		t.Fatalf("total_entries = %d, want 0", st.TotalEntries)
	}
	if st.SkippedTemporaryID != 2 {
		t.Fatalf("skipped_temporary_id = %d, want 2 (%+v)", st.SkippedTemporaryID, st)
	}
}

func TestDatasetBuildSkipsMissingConversationMissingMessageAndOtherOwner(t *testing.T) {
	rig := newDatasetTestRig(t)

	convOwner, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "Owner conv",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation(owner): %v", err)
	}

	// Other user's conversation must NOT resolve when local-owner runs Build.
	convOther, err := rig.chatSvc.CreateConversation("other-user", chat.CreateConversationRequest{
		Title: "Other conv",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation(other): %v", err)
	}
	uOther, err := rig.chatSvc.AddMessage("other-user", convOther.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "Other user question"},
	})
	if err != nil {
		t.Fatalf("AddMessage(other user): %v", err)
	}
	aOther, err := rig.chatSvc.AddMessage("other-user", convOther.ID, chat.AddMessageRequest{
		ParentID: &uOther.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "Other user answer"},
	})
	if err != nil {
		t.Fatalf("AddMessage(other asst): %v", err)
	}

	// 1) Missing conversation, 2) Missing message inside existing conversation, 3) Other user's message.
	for _, pair := range [][2]string{
		{"conv_does_not_exist", "msg_does_not_exist"},
		{convOwner.ID, "msg_missing_in_owner_conv"},
		{convOther.ID, aOther.ID},
	} {
		rec := rig.ownerDo(
			t,
			http.MethodPost,
			"/api/v1/conversations/"+pair[0]+"/messages/"+pair[1]+"/feedback",
			`{"rating":"positive"}`,
		)
		if rec.Code != http.StatusOK {
			t.Fatalf("POST feedback(%v) = %d", pair, rec.Code)
		}
	}

	st := rig.buildAsOwner(t)
	if st.TotalEntries != 0 {
		t.Fatalf("total_entries = %d, want 0", st.TotalEntries)
	}
	if st.SkippedMissing != 3 {
		t.Fatalf("skipped_missing = %d, want 3 (%+v)", st.SkippedMissing, st)
	}
}

func TestDatasetBuildSkipsSoftDeletedConversation(t *testing.T) {
	rig := newDatasetTestRig(t)

	conv, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "Soon deleted",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	uMsg, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "Delete me later"},
	})
	if err != nil {
		t.Fatalf("AddMessage(user): %v", err)
	}
	aMsg, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		ParentID: &uMsg.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "Answer before delete"},
	})
	if err != nil {
		t.Fatalf("AddMessage(assistant): %v", err)
	}

	if rec := rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages/"+aMsg.ID+"/feedback", `{"rating":"positive"}`); rec.Code != http.StatusOK {
		t.Fatalf("POST feedback = %d", rec.Code)
	}
	if err := rig.chatSvc.DeleteConversation("local-owner", conv.ID); err != nil {
		t.Fatalf("DeleteConversation: %v", err)
	}

	st := rig.buildAsOwner(t)
	if st.TotalEntries != 0 {
		t.Fatalf("total_entries = %d, want 0", st.TotalEntries)
	}
	if st.SkippedSoftDeleted != 1 {
		t.Fatalf("skipped_soft_deleted = %d, want 1 (%+v)", st.SkippedSoftDeleted, st)
	}
}

func TestDatasetBuildSkipsNonAssistantMessage(t *testing.T) {
	rig := newDatasetTestRig(t)

	conv, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "Rate user message",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	uMsg, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "User prompt rated directly"},
	})
	if err != nil {
		t.Fatalf("AddMessage(user): %v", err)
	}

	if rec := rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages/"+uMsg.ID+"/feedback", `{"rating":"positive"}`); rec.Code != http.StatusOK {
		t.Fatalf("POST feedback = %d", rec.Code)
	}

	st := rig.buildAsOwner(t)
	if st.TotalEntries != 0 {
		t.Fatalf("total_entries = %d, want 0", st.TotalEntries)
	}
	if st.SkippedNotAssistant != 1 {
		t.Fatalf("skipped_not_assistant = %d, want 1 (%+v)", st.SkippedNotAssistant, st)
	}
}

func TestDatasetBuildSkipsAssistantMessageWithNoParent(t *testing.T) {
	rig := newDatasetTestRig(t)

	conv, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "Orphan assistant message",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	// ParentID == nil attaches directly to conv.RootID (no user prompt parent).
	orphanAsst, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleAssistant,
		Content: chat.MessageContent{Type: "text", Text: "Greeting without user prompt"},
	})
	if err != nil {
		t.Fatalf("AddMessage(assistant): %v", err)
	}

	if rec := rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages/"+orphanAsst.ID+"/feedback", `{"rating":"positive"}`); rec.Code != http.StatusOK {
		t.Fatalf("POST feedback = %d", rec.Code)
	}

	st := rig.buildAsOwner(t)
	if st.TotalEntries != 0 {
		t.Fatalf("total_entries = %d, want 0", st.TotalEntries)
	}
	if st.SkippedNoParent != 1 {
		t.Fatalf("skipped_no_parent = %d, want 1 (%+v)", st.SkippedNoParent, st)
	}
}

func TestDatasetBuildSkipsClassifiedConversationsAndMessages(t *testing.T) {
	rig := newDatasetTestRig(t)

	// 1. Conversation marked "cui"
	cuiConv, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title:          "CUI chat",
		Model:          "gemma4:31b",
		Classification: "cui",
	})
	if err != nil {
		t.Fatalf("CreateConversation(cui): %v", err)
	}
	u1, _ := rig.chatSvc.AddMessage("local-owner", cuiConv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "CUI prompt"},
	})
	a1, _ := rig.chatSvc.AddMessage("local-owner", cuiConv.ID, chat.AddMessageRequest{
		ParentID: &u1.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "CUI answer"},
	})
	_ = rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+cuiConv.ID+"/messages/"+a1.ID+"/feedback", `{"rating":"positive"}`)

	// 2. Default unclassified conversation, but individual assistant message carries "secret" provenance
	unclassConv, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "Mixed provenance chat",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation(unclassified): %v", err)
	}
	u2, _ := rig.chatSvc.AddMessage("local-owner", unclassConv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "Unclassified prompt"},
	})
	a2, _ := rig.chatSvc.AddMessage("local-owner", unclassConv.ID, chat.AddMessageRequest{
		ParentID: &u2.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "Marked assistant answer"},
	})
	u3, _ := rig.chatSvc.AddMessage("local-owner", unclassConv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "Marked parent prompt"},
	})
	a3, _ := rig.chatSvc.AddMessage("local-owner", unclassConv.ID, chat.AddMessageRequest{
		ParentID: &u3.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "Answer to marked parent"},
	})

	loadedConv, loadedMsgs, err := rig.chatSvc.Store().LoadConversation(unclassConv.ID)
	if err != nil {
		t.Fatalf("LoadConversation: %v", err)
	}
	secretMark := "secret"
	cuiMark := "cui"
	for _, m := range loadedMsgs {
		if m.ID == a2.ID {
			m.Classification = &secretMark
		}
		if m.ID == u3.ID {
			m.Classification = &cuiMark
		}
	}
	if _, err := rig.chatSvc.UpdateConversationFull("local-owner", loadedConv, loadedMsgs); err != nil {
		t.Fatalf("UpdateConversationFull: %v", err)
	}

	_ = rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+unclassConv.ID+"/messages/"+a2.ID+"/feedback", `{"rating":"positive"}`)
	_ = rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+unclassConv.ID+"/messages/"+a3.ID+"/feedback", `{"rating":"positive"}`)

	st := rig.buildAsOwner(t)
	if st.TotalEntries != 0 {
		t.Fatalf("total_entries = %d, want 0", st.TotalEntries)
	}
	if st.SkippedClassified != 3 {
		t.Fatalf("skipped_classified = %d, want 3 (%+v)", st.SkippedClassified, st)
	}
}

func TestDatasetBuildLeavesUncorrectedNegativesOutAndResolvesCorrectedNegatives(t *testing.T) {
	rig := newDatasetTestRig(t)

	conv, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "Negative feedback test",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	u1, _ := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "Uncorrected negative question"},
	})
	a1, _ := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		ParentID: &u1.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "Bad answer without correction"},
	})
	u2, _ := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleUser,
		Content: chat.MessageContent{Type: "text", Text: "Corrected negative question"},
	})
	a2, _ := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		ParentID: &u2.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "Original dispreferred answer"},
	})

	_ = rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages/"+a1.ID+"/feedback", `{"rating":"negative"}`)
	_ = rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages/"+a2.ID+"/feedback", `{"rating":"negative"}`)
	_ = rig.ownerDo(t, http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages/"+a2.ID+"/correction", `{"correction":"Preferred corrected answer"}`)

	st := rig.buildAsOwner(t)
	if st.TotalEntries != 1 {
		t.Fatalf("total_entries = %d, want 1", st.TotalEntries)
	}
	entries := rig.builder.Entries()
	if len(entries) != 1 || entries[0].Category != "correction" || entries[0].Output != "Preferred corrected answer" || entries[0].Rejected != "Original dispreferred answer" {
		t.Fatalf("unexpected correction entry: %+v", entries)
	}
}

func TestDatasetBuildSkipsAssistantWhoseParentIsNotUserMessage(t *testing.T) {
	rig := newDatasetTestRig(t)

	conv, err := rig.chatSvc.CreateConversation("local-owner", chat.CreateConversationRequest{
		Title: "Chained assistant parent (K7)",
		Model: "gemma4:31b",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	// 1. Assistant message A2 whose parent is another assistant message A1 ("A1 => A2").
	a1, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleAssistant,
		Content: chat.MessageContent{Type: "text", Text: "First assistant message A1"},
	})
	if err != nil {
		t.Fatalf("AddMessage(a1): %v", err)
	}
	a2, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		ParentID: &a1.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "Second assistant message A2"},
	})
	if err != nil {
		t.Fatalf("AddMessage(a2): %v", err)
	}

	// 2. Assistant message A3 whose parent is a system message S1.
	s1, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		Role:    chat.RoleSystem,
		Content: chat.MessageContent{Type: "text", Text: "System preamble S1"},
	})
	if err != nil {
		t.Fatalf("AddMessage(s1): %v", err)
	}
	a3, err := rig.chatSvc.AddMessage("local-owner", conv.ID, chat.AddMessageRequest{
		ParentID: &s1.ID,
		Role:     chat.RoleAssistant,
		Content:  chat.MessageContent{Type: "text", Text: "Assistant message A3 under system"},
	})
	if err != nil {
		t.Fatalf("AddMessage(a3): %v", err)
	}

	for _, msgID := range []string{a2.ID, a3.ID} {
		rec := rig.ownerDo(
			t,
			http.MethodPost,
			"/api/v1/conversations/"+conv.ID+"/messages/"+msgID+"/feedback",
			`{"rating":"positive"}`,
		)
		if rec.Code != http.StatusOK {
			t.Fatalf("POST feedback(%s) = %d", msgID, rec.Code)
		}
	}

	st := rig.buildAsOwner(t)
	if st.TotalEntries != 0 {
		t.Fatalf("total_entries = %d, want 0 (entries=%+v)", st.TotalEntries, rig.builder.Entries())
	}
	if st.SkippedNoParent != 2 {
		t.Fatalf("skipped_no_parent = %d, want 2 (%+v)", st.SkippedNoParent, st)
	}
}
