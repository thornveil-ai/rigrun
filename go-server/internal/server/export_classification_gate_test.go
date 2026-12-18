// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// export_classification_gate_test.go - FINISH.md P0-102, P0-86, P0-111.
//
// Three export renderers, one policy, and until now the policy lived only in
// the renderer process:
//
//	GET|POST /api/v1/conversations/{id}/export    -> handleExportConversation
//	POST     /v1/conversations/{id}/export/record -> handleRecordClientExport
//	GET      /v1/conversations/{id}/export        -> handleExportConversationV1
//
// The desktop app hid the menu item for a SECRET conversation. Any HTTP client
// that did not consult that menu got the bytes. "The UI does not offer it" is
// not a control; the server answering 403 is.
//
// Every request below goes through srv.router, so deleting a route, or the
// gate inside it, fails the test. Nothing here calls the policy function
// directly -- a test that asserts on chat.CheckExportAllowed passes identically
// whether or not a handler ever calls it, which is the exact shape of the
// defect being fixed.

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// exportRoute is one of the product's export entry points, expressed the way a
// client reaches it.
type exportRoute struct {
	name string
	do   func(t *testing.T, srv *Server, convID string) *httptest.ResponseRecorder
}

func getExport(path string) func(*testing.T, *Server, string) *httptest.ResponseRecorder {
	return func(t *testing.T, srv *Server, convID string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, strings.Replace(path, "{id}", convID, 1), nil)
		w := httptest.NewRecorder()
		srv.router.ServeHTTP(w, req)
		return w
	}
}

func postExportRecord(format string) func(*testing.T, *Server, string) *httptest.ResponseRecorder {
	return func(t *testing.T, srv *Server, convID string) *httptest.ResponseRecorder {
		t.Helper()
		body := []byte(`{"format":"` + format + `","rendered_by":"desktop","encrypted":false}`)
		req := httptest.NewRequest(http.MethodPost, "/v1/conversations/"+convID+"/export/record", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		srv.router.ServeHTTP(w, req)
		return w
	}
}

// allExportRoutes is every way conversation bytes leave this server.
var allExportRoutes = []exportRoute{
	{"chat json", getExport("/api/v1/conversations/{id}/export?format=json")},
	{"chat markdown", getExport("/api/v1/conversations/{id}/export?format=markdown")},
	{"client-render record", postExportRecord("json")},
	{"v1 json", getExport("/v1/conversations/{id}/export?format=json")},
	{"v1 markdown", getExport("/v1/conversations/{id}/export?format=md")},
	{"v1 plaintext", getExport("/v1/conversations/{id}/export?format=pdf")},
}

// newExportGateServer returns a server whose conversation endpoints are backed
// by an on-disk chat store in a temp dir -- the same store the /v1 adapter and
// the /api/v1 chat handlers both read in production.
func newExportGateServer(t *testing.T) *Server {
	t.Helper()
	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("create chat store: %v", err)
	}
	srv := NewServer(0)
	srv.chatService = chat.NewService(store)
	return srv
}

// P0-102 / P0-86: the central claim. A SECRET conversation must not export
// from any route, regardless of what the renderer's menu decided to show.
func TestExportOfSecretIsRefusedByEveryRoute(t *testing.T) {
	for _, level := range []string{"secret", "top_secret"} {
		for _, route := range allExportRoutes {
			t.Run(level+"/"+route.name, func(t *testing.T) {
				srv := newExportGateServer(t)
				convID := seedExportableConversation(t, srv, level)

				w := route.do(t, srv, convID)

				if w.Code != http.StatusForbidden {
					t.Fatalf("export of a %s conversation returned %d, want 403\nbody: %s",
						level, w.Code, w.Body.String())
				}
				// A 403 that still ships the transcript is not a refusal.
				if strings.Contains(w.Body.String(), "how many pallets fit on the pier") {
					t.Fatalf("refused export still carried the conversation content:\n%s", w.Body.String())
				}
			})
		}
	}
}

// P0-86: CUI is "export allowed, encryption required" in the documented policy.
// An unencrypted CUI export must be refused server-side, and the encrypted one
// must succeed -- otherwise the gate is just a blanket ban wearing a policy's
// name.
func TestUnencryptedCUIExportIsRefused(t *testing.T) {
	srv := newExportGateServer(t)
	convID := seedExportableConversation(t, srv, "cui")

	req := httptest.NewRequest(http.MethodGet, "/api/v1/conversations/"+convID+"/export?format=json", nil)
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusForbidden {
		t.Fatalf("unencrypted CUI export returned %d, want 403\nbody: %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "how many pallets fit on the pier") {
		t.Fatalf("refused CUI export still carried the content:\n%s", w.Body.String())
	}
}

func TestEncryptedCUIExportIsAllowed(t *testing.T) {
	srv := newExportGateServer(t)
	convID := seedExportableConversation(t, srv, "cui")

	body := []byte(`{"format":"json","encrypted":true,"passphrase":"correct horse battery staple"}`)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/conversations/"+convID+"/export", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("encrypted CUI export returned %d, want 200\nbody: %s", w.Code, w.Body.String())
	}
}

// P0-111: the third renderer had no marking because StoredConversation had no
// field to hold one. Every format it emits must now carry the marking.
func TestExportV1CarriesTheMarking(t *testing.T) {
	for _, tc := range []struct {
		format string
		want   string
	}{
		{"json", `"classification": "unclassified"`},
		{"md", "classification: UNCLASSIFIED"},
		// Was {"pdf", ...}. P3-177: this arm was `exportPlainText` emitting
		// Content-Type text/plain with a .txt filename while the caller asked for
		// pdf, so the marking assertion passed over a mislabelled file -- the test
		// asserted the defect. The endpoint now refuses pdf and says what to use
		// instead; TestExportV1RefusesPDFHonestly below pins the refusal.
		{"txt", "UNCLASSIFIED"},
	} {
		t.Run(tc.format, func(t *testing.T) {
			srv := newExportGateServer(t)
			convID := seedExportableConversation(t, srv, "unclassified")

			req := httptest.NewRequest(http.MethodGet, "/v1/conversations/"+convID+"/export?format="+tc.format, nil)
			w := httptest.NewRecorder()
			srv.router.ServeHTTP(w, req)

			if w.Code != http.StatusOK {
				t.Fatalf("export returned %d, want 200\nbody: %s", w.Code, w.Body.String())
			}
			if !strings.Contains(w.Body.String(), tc.want) {
				t.Fatalf("format=%s export carried no %q marking:\n%s", tc.format, tc.want, w.Body.String())
			}
		})
	}
}

// TestExportV1RefusesPDFHonestly - P3-177.
//
// This endpoint used to answer format=pdf with `exportPlainText`: Content-Type
// text/plain, filename conversation-<id>.txt, 200 OK. The desktop named the
// download .pdf, so a user got a file no reader could open, and the failure was
// invisible because the status said success. 33C fixed the DESKTOP by rendering
// PDFs client-side, but the TUI and any /v1 caller still got the mislabelled
// file -- both halves on the server, which is the one place a client cannot
// compensate.
//
// A 400 naming the alternative is the honest answer. The assertion is on the
// REASON as well as the code: "invalid parameter" alone would send a caller
// looking for a typo in a format name that used to work.
func TestExportV1RefusesPDFHonestly(t *testing.T) {
	srv := newExportGateServer(t)
	convID := seedExportableConversation(t, srv, "unclassified")

	req := httptest.NewRequest(http.MethodGet, "/v1/conversations/"+convID+"/export?format=pdf", nil)
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("format=pdf returned %d, want 400. Answering 200 with a text/plain body is "+
			"how this shipped a file no PDF reader could open:\n%s", w.Code, w.Body.String())
	}
	body := w.Body.String()
	if !strings.Contains(body, "does not render PDF") {
		t.Fatalf("the refusal does not say the endpoint cannot render PDF:\n%s", body)
	}
	if !strings.Contains(body, "txt") {
		t.Fatalf("the refusal names no alternative, so a caller has nowhere to go:\n%s", body)
	}
}

// NO FALLBACKS. A conversation whose marking was never recorded -- a record
// written before the field existed -- must refuse to export, not export as
// UNCLASSIFIED.
func TestExportOfUnmarkedConversationIsRefused(t *testing.T) {
	for _, route := range allExportRoutes {
		t.Run(route.name, func(t *testing.T) {
			srv := newExportGateServer(t)
			convID := seedUnmarkedConversation(t, srv)

			w := route.do(t, srv, convID)

			if w.Code == http.StatusOK || w.Code == http.StatusNoContent {
				t.Fatalf("export of an UNMARKED conversation returned %d, want a refusal\nbody: %s",
					w.Code, w.Body.String())
			}
			if strings.Contains(strings.ToUpper(w.Body.String()), "UNCLASSIFIED") {
				t.Fatalf("an unmarked conversation was given a marking by the export path:\n%s", w.Body.String())
			}
		})
	}
}

// seedUnmarkedConversation writes a conversation straight to the store with no
// classification, standing in for a record persisted before the field existed.
// It strips the marking after creation deliberately: CreateConversation assigns
// a create-time default, which is exactly the state this test needs to NOT have.
func seedUnmarkedConversation(t *testing.T, srv *Server) string {
	t.Helper()
	convID := seedExportableConversation(t, srv, "unclassified")

	stored, msgs, err := srv.chatService.Store().LoadConversation(convID)
	if err != nil {
		t.Fatalf("load conversation: %v", err)
	}
	stored.Classification = ""
	if err := srv.chatService.Store().SaveConversation(stored, msgs); err != nil {
		t.Fatalf("save unmarked conversation: %v", err)
	}

	check, _, err := srv.chatService.Store().LoadConversation(convID)
	if err != nil {
		t.Fatalf("reload conversation: %v", err)
	}
	if check.Classification != "" {
		t.Fatalf("precondition failed: the store re-supplied a marking %q for an unmarked record",
			check.Classification)
	}
	return convID
}

// P0-102 part two: a conversation misfiled at creation was misfiled forever.
// PATCH accepted the field, answered 200, and discarded it.
func TestClassificationCanBeCorrectedAfterCreation(t *testing.T) {
	srv := newExportGateServer(t)
	convID := seedExportableConversation(t, srv, "unclassified")

	body := []byte(`{"classification":"secret"}`)
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/conversations/"+convID, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("PATCH classification returned %d, want 200\nbody: %s", w.Code, w.Body.String())
	}

	// The response must not merely echo. Read it back from the store.
	conv, _, err := srv.chatService.GetConversation(testConvUser, convID)
	if err != nil {
		t.Fatalf("reload conversation: %v", err)
	}
	if conv.Classification != "secret" {
		t.Fatalf("classification after PATCH = %q, want %q -- the update was discarded",
			conv.Classification, "secret")
	}

	// And the correction must take effect on the gate that reads it.
	ex := getExport("/api/v1/conversations/{id}/export?format=json")(t, srv, convID)
	if ex.Code != http.StatusForbidden {
		t.Fatalf("after reclassification to SECRET, export returned %d, want 403\nbody: %s",
			ex.Code, ex.Body.String())
	}
}

func TestReclassificationIsAudited(t *testing.T) {
	readAudit := withAuditFile(t)
	srv := newExportGateServer(t)
	convID := seedExportableConversation(t, srv, "unclassified")

	body := []byte(`{"classification":"cui"}`)
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/conversations/"+convID, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("PATCH returned %d, want 200: %s", w.Code, w.Body.String())
	}

	records := auditRecordsFor(t, readAudit(), "conversation.reclassify")
	if len(records) == 0 {
		t.Fatalf("no conversation.reclassify record in the audit chain:\n%s", readAudit())
	}
	line := records[0]
	// Both ends of the change, or the record cannot answer "what was it before".
	for _, want := range []string{"unclassified", "cui", convID} {
		if !strings.Contains(line, want) {
			t.Fatalf("reclassify audit record is missing %q:\n%s", want, line)
		}
	}
}

// A marking may be corrected. It may not be erased, and it may not be set to
// something the product does not recognise.
func TestReclassificationRefusesEmptyAndUnknownValues(t *testing.T) {
	for _, bad := range []string{`""`, `"UNCLASSIFIED-ish"`, `"top-secret"`} {
		t.Run(bad, func(t *testing.T) {
			srv := newExportGateServer(t)
			convID := seedExportableConversation(t, srv, "secret")

			body := []byte(`{"classification":` + bad + `}`)
			req := httptest.NewRequest(http.MethodPatch, "/api/v1/conversations/"+convID, bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			srv.router.ServeHTTP(w, req)

			if w.Code == http.StatusOK {
				t.Fatalf("PATCH classification=%s returned 200; the marking is settable to garbage", bad)
			}
			conv, _, err := srv.chatService.GetConversation(testConvUser, convID)
			if err != nil {
				t.Fatalf("reload: %v", err)
			}
			if conv.Classification != "secret" {
				t.Fatalf("a rejected PATCH still changed the marking to %q", conv.Classification)
			}
		})
	}
}

// Both PATCH prefixes can correct a marking, and both audit it. Two routes
// that can change a classification where only one records it is the same hole
// with a smaller entrance.
func TestV1PatchAlsoReclassifiesAndAudits(t *testing.T) {
	readAudit := withAuditFile(t)
	srv := newExportGateServer(t)
	convID := seedExportableConversation(t, srv, "unclassified")

	body := []byte(`{"classification":"secret"}`)
	req := httptest.NewRequest(http.MethodPatch, "/v1/conversations/"+convID, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("PATCH /v1 classification returned %d, want 200\nbody: %s", w.Code, w.Body.String())
	}
	conv, _, err := srv.chatService.GetConversation(testConvUser, convID)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if conv.Classification != "secret" {
		t.Fatalf("/v1 PATCH discarded the marking: %q", conv.Classification)
	}
	if !strings.Contains(w.Body.String(), `"classification":"secret"`) {
		t.Fatalf("/v1 response does not report the marking back:\n%s", w.Body.String())
	}
	if len(auditRecordsFor(t, readAudit(), "conversation.reclassify")) == 0 {
		t.Fatalf("/v1 reclassification was not audited:\n%s", readAudit())
	}
}

// The adapter reads updates["classification"] with a type assertion, which
// ignores a non-string silently. A 200 for an update that was dropped is the
// original defect in miniature.
func TestV1PatchRejectsNonStringAndUnknownClassification(t *testing.T) {
	for _, bad := range []string{`3`, `null`, `"ultra_secret"`, `""`} {
		t.Run(bad, func(t *testing.T) {
			srv := newExportGateServer(t)
			convID := seedExportableConversation(t, srv, "secret")

			body := []byte(`{"classification":` + bad + `}`)
			req := httptest.NewRequest(http.MethodPatch, "/v1/conversations/"+convID, bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			srv.router.ServeHTTP(w, req)

			if w.Code == http.StatusOK {
				t.Fatalf("PATCH /v1 classification=%s returned 200 for a value it cannot store", bad)
			}
			conv, _, err := srv.chatService.GetConversation(testConvUser, convID)
			if err != nil {
				t.Fatalf("reload: %v", err)
			}
			if conv.Classification != "secret" {
				t.Fatalf("a rejected /v1 PATCH still changed the marking to %q", conv.Classification)
			}
		})
	}
}

// P0-111, the sharper half. A file that carries no marking is not an
// UNCLASSIFIED file; it is a file whose marking is unknown. Import must refuse
// it rather than invent one.
func TestImportRefusesFileWithNoMarking(t *testing.T) {
	srv := newExportGateServer(t)

	envelope := map[string]any{
		"version":     "1.0",
		"exported_at": "2026-01-02T03:04:05Z",
		"conversation": map[string]any{
			"id":         "conv_00000000deadbeef",
			"title":      "Hand Edited",
			"model":      "test-model",
			"created_at": "2026-01-02T03:04:05Z",
			"updated_at": "2026-01-02T03:04:05Z",
			"messages": []any{
				map[string]any{
					"id":         "msg_0000000000000001",
					"role":       "system",
					"content":    map[string]any{"type": "text", "text": ""},
					"created_at": "2026-01-02T03:04:05Z",
				},
			},
		},
	}
	payload, err := json.Marshal(envelope)
	if err != nil {
		t.Fatalf("marshal envelope: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/v1/conversations/import", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code == http.StatusCreated {
		t.Fatalf("import of an unmarked file returned 201; a marking was invented\nbody: %s", w.Body.String())
	}
	if w.Code != http.StatusBadRequest {
		t.Fatalf("import of an unmarked file returned %d, want 400\nbody: %s", w.Code, w.Body.String())
	}
}
