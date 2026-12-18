// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
)

// FINISH.md P3-193: "`PUT /v1/conversations/{id}` also silently drops
// `classification`, and the create response is a second lossier copy of the
// conversion."
//
// Both halves are one shape -- a conversion written twice with only one copy
// maintained -- and these pin both halves at the REAL routes.

// TestPutAppliesAClassificationCorrection is the first half.
//
// `UpdateConversationRequest` had no Classification field, so a PUT carrying
// one decoded cleanly into a struct with nowhere to put it and answered 200 for
// a correction it had discarded. The stored marking survived (the adapter will
// not erase a marking with an empty one), which is why this is a lie rather
// than a downgrade -- but a caller told "200, applied" about a
// reclassification that did not happen has no way to discover otherwise except
// by re-reading.
func TestPutAppliesAClassificationCorrection(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)
	id := seedConversation(t, store, "Pier Sixteen Loading Plan", "local")

	w := doRequest(t, srv, http.MethodPut, "/v1/conversations/"+id, map[string]any{
		"summary":        "Pier Sixteen Loading Plan",
		"classification": "secret",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("PUT: status = %d, want 200\nBody: %s", w.Code, w.Body.String())
	}

	got := decodeJSON[ConversationResponse](t, w)
	if got.Classification != "secret" {
		t.Errorf("PUT response classification = %q, want %q", got.Classification, "secret")
	}

	stored, err := store.Load(id)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if stored.Classification != "secret" {
		t.Errorf("stored classification after PUT = %q, want %q.\n"+
			"P3-193: PUT accepted the field and dropped it, then answered 200. Two update verbs on one resource that "+
			"disagree about which fields exist means the verb a client happens to use decides whether its marking "+
			"change takes effect.",
			stored.Classification, "secret")
	}
}

// PUT must refuse a marking the rest of the server would not recognise, with
// the same validator PATCH uses. A 200 for an unrecognised level would put a
// value into the store that every gate switching on the known set then refuses
// forever.
func TestPutRefusesAnUnrecognisedClassification(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)
	id := seedConversation(t, store, "Pier Sixteen Loading Plan", "local")

	for _, bad := range []string{"banana", "SECRET", ""} {
		w := doRequest(t, srv, http.MethodPut, "/v1/conversations/"+id, map[string]any{
			"summary":        "Pier Sixteen Loading Plan",
			"classification": bad,
		})
		// "" is indistinguishable from an omitted field to encoding/json's
		// pointer decoding ONLY if the key is absent; sending the key with an
		// empty value gives a non-nil pointer to "", which must be refused
		// rather than treated as a clear.
		if bad == "" {
			if w.Code != http.StatusBadRequest {
				t.Errorf("PUT classification=%q: status = %d, want 400 -- an empty marking is a LOST value, never a new one; treating it as a clear is the P3-192 shape", bad, w.Code)
			}
			continue
		}
		if w.Code != http.StatusBadRequest {
			t.Errorf("PUT classification=%q: status = %d, want 400\nBody: %s", bad, w.Code, w.Body.String())
		}
	}

	stored, err := store.Load(id)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if stored.Classification == "banana" || stored.Classification == "SECRET" {
		t.Errorf("a refused PUT still wrote %q to the store", stored.Classification)
	}
}

// A PUT that carries no classification must not touch the marking. This is the
// guard on the fix: a "full update" verb that reset the marking to its zero
// value on every rename would be a far worse defect than the one being fixed.
func TestPutWithoutAClassificationLeavesTheMarkingAlone(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)
	id := seedConversation(t, store, "Pier Sixteen Loading Plan", "local")

	if w := doRequest(t, srv, http.MethodPut, "/v1/conversations/"+id, map[string]any{
		"summary":        "Pier Sixteen Loading Plan",
		"classification": "secret",
	}); w.Code != http.StatusOK {
		t.Fatalf("seed reclassify: status = %d", w.Code)
	}

	if w := doRequest(t, srv, http.MethodPut, "/v1/conversations/"+id, map[string]any{
		"summary": "Renamed, nothing else",
	}); w.Code != http.StatusOK {
		t.Fatalf("rename PUT: status = %d", w.Code)
	}

	stored, err := store.Load(id)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if stored.Classification != "secret" {
		t.Errorf("stored classification after an unrelated PUT = %q, want %q -- a rename must not be able to reclassify",
			stored.Classification, "secret")
	}
}

// TestCreateResponseHasNoSecondConversion is the second half of P3-193, and it
// is a SOURCE SCAN on purpose.
//
// `handleCreateConversation` built its 201 body from a hand-written
// `ConversationResponse{...}` literal naming seven of the fifteen fields
// `convToResponse` returns. It omitted Tags, FolderID, TotalCost and
// TokensUsed.
//
// A behavioural test cannot catch this and I proved that before writing this
// one: a freshly created conversation has no tags, no folder, no cost and no
// tokens, so the lossy literal and the real conversion return IDENTICAL bytes
// and a create-vs-GET comparison passes over the defect. That is the defining
// property of a duplicated conversion -- the two copies agree until the day one
// of them is edited -- and it is the same argument
// `chat.TestDefaultClassificationHasOneSource` makes for scanning source rather
// than calling code.
//
// What is checked: the create handler's response must go through
// `convToResponse`, and must not construct a `ConversationResponse` literal of
// its own. Adding a sixteenth field to ConversationResponse then cannot be
// forgotten here, because there is nothing here to forget.
func TestCreateResponseHasNoSecondConversion(t *testing.T) {
	src, err := os.ReadFile("conversation_handlers.go")
	if err != nil {
		t.Fatalf("reading conversation_handlers.go: %v", err)
	}

	body, ok := functionBody(string(src), "func (s *Server) handleCreateConversation(")
	if !ok {
		t.Fatal("could not locate handleCreateConversation in conversation_handlers.go; if it was renamed, retarget this scan rather than deleting it")
	}

	// Comments explain the rule; they are not the rule. The handler's own
	// comment quotes the removed literal, which would otherwise match.
	var code []string
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code = append(code, line)
	}
	body = strings.Join(code, "\n")

	if strings.Contains(body, "ConversationResponse{") {
		t.Errorf("handleCreateConversation constructs a ConversationResponse literal.\n" +
			"P3-193: that literal is a SECOND, lossier copy of convToResponse -- it previously omitted Tags, FolderID, " +
			"TotalCost and TokensUsed, so a create answered with four fields absent that the next GET returns. " +
			"Build the response with convToResponse(conv) so there is one conversion per resource.")
	}
	if !strings.Contains(body, "convToResponse(") {
		t.Errorf("handleCreateConversation does not call convToResponse.\n" +
			"P3-193's acceptance is 'one conversion per resource'; a create that renders its own body by any other means " +
			"is the same duplication under a different name.")
	}
}

// functionBody returns the source between the opening brace of the function
// whose declaration starts with decl and its matching close brace.
func functionBody(src, decl string) (string, bool) {
	i := strings.Index(src, decl)
	if i < 0 {
		return "", false
	}
	open := strings.Index(src[i:], "{")
	if open < 0 {
		return "", false
	}
	start := i + open
	depth := 0
	for j := start; j < len(src); j++ {
		switch src[j] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return src[start : j+1], true
			}
		}
	}
	return "", false
}

// TestCreateResponseIsTheSameConversionAsEveryOtherRead is the behavioural
// companion to the scan above.
//
// It cannot see the duplication (see that test's comment) but it does pin the
// property the duplication threatened: what a create reports and what the
// immediately following GET reports are the same answer about the same
// conversation, field by field.
//
// `handleCreateConversation` built its 201 body from a hand-written
// `ConversationResponse{...}` literal naming seven of the fifteen fields
// `convToResponse` returns. It omitted Tags, FolderID, TotalCost and
// TokensUsed, so a create answered with four fields absent that the very next
// GET of the same conversation returns.
//
// This is written as a field-by-field comparison against the GET rather than as
// four `!= ""` assertions, for the reason the row gives: adding a field to
// ConversationResponse and forgetting the literal is how the previous four went
// missing, and a test that names them individually would miss the fifth.
func TestCreateResponseIsTheSameConversionAsEveryOtherRead(t *testing.T) {
	srv, _ := newTestServerWithConvStore(t)

	w := doRequest(t, srv, http.MethodPost, "/v1/conversations", map[string]any{
		"summary":        "Pier Sixteen Loading Plan",
		"model":          "local",
		"classification": "cui",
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

	// Fields allowed to differ between the create response and the GET, each
	// with the reason. An allowlist rather than a skip list: adding a name here
	// is a statement that the two answers legitimately differ, and is meant to
	// be harder than making them agree.
	//
	// P3-218 (37C): this list is now EMPTY, and MessageCount is why it exists.
	// 36C put MessageCount here rather than make the test lie -- GET counted
	// chat's root sentinel and reported 1 for an empty conversation while the
	// create path reported 0 -- and reported the disagreement out of scope.
	// The rule is now storage.CountUserMessages on both paths, so the entry has
	// been REMOVED rather than reworded: the two answers agree, and this test is
	// what keeps them agreeing. TestEmptyConversationReportsZeroMessages pins
	// which of the two numbers they agree ON, since agreement alone would also
	// be satisfied by both saying 1.
	mayDiffer := map[string]string{}

	cv := reflect.ValueOf(created)
	fv := reflect.ValueOf(fetched)
	typ := cv.Type()
	for i := 0; i < typ.NumField(); i++ {
		name := typ.Field(i).Name
		if _, ok := mayDiffer[name]; ok {
			continue
		}
		if !reflect.DeepEqual(cv.Field(i).Interface(), fv.Field(i).Interface()) {
			t.Errorf("ConversationResponse.%s differs between the CREATE response (%#v) and the immediately following GET (%#v).\n"+
				"P3-193: the create body was a second, lossier copy of convToResponse, omitting Tags, FolderID, TotalCost and "+
				"TokensUsed. A field present on one and absent on the other means the two conversions have drifted again. "+
				"Either map it, or add it to mayDiffer with a reason.",
				name, cv.Field(i).Interface(), fv.Field(i).Interface())
		}
	}
}
