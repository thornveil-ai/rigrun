// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// export_audit_chain_test.go - FINISH.md P0-103.
//
// Export is the moment data leaves the product. It is precisely the event a
// tamper-evident audit chain exists to record, and it was the one event the
// chain never saw: the shipping handler wrote log.Printf("[AUDIT] ...") to
// stdout and returned. stdout is not the chain. A chain that omits the
// exfiltration boundary is worse than no chain, because it certifies a
// completeness it does not have.
//
// Every assertion below is made against the audit FILE, never against a
// logger a test constructed. A test that writes to its own sink and reads back
// from it cannot detect that the sink is not the audit log -- which is the
// exact shape of the defect being fixed here.

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// withAuditFile points the process-wide audit logger at a scratch file and
// returns a reader for it.
//
// t.TempDir() lives under os.TempDir(), so IsProductionAuditPath treats this
// log as scratch and the P0-35 production-write guards do not fire. That is
// intended: these records are test output and must not reach ~/.rigrun.
//
// NOT parallel-safe by construction -- the audit logger is process-wide, which
// is the same reason auditid refuses to use SetCurrentUserID on the server. No
// test in this file calls t.Parallel().
func withAuditFile(t *testing.T) func() string {
	t.Helper()
	logPath := filepath.Join(t.TempDir(), "audit.log")

	prev := security.GlobalAuditLogger()
	logger, err := security.NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("security.NewAuditLogger(%s): %v", logPath, err)
	}
	logger.SetEnabled(true)
	security.SetGlobalAuditLogger(logger)
	t.Cleanup(func() {
		security.SetGlobalAuditLogger(prev)
		// Windows will not remove a file with an open handle, and t.TempDir's
		// cleanup runs after this one.
		_ = logger.Close()
	})

	return func() string {
		data, err := os.ReadFile(logPath)
		if err != nil {
			if os.IsNotExist(err) {
				return ""
			}
			t.Fatalf("reading audit log %s: %v", logPath, err)
		}
		return string(data)
	}
}

// auditRecordsFor returns the audit-log lines that mention eventType.
func auditRecordsFor(t *testing.T, raw, eventType string) []string {
	t.Helper()
	var out []string
	for _, line := range strings.Split(raw, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if strings.Contains(line, eventType) {
			out = append(out, line)
		}
	}
	return out
}

// seedExportableConversation creates a conversation the export endpoints can
// read, owned by the identity an unauthenticated test request resolves to.
func seedExportableConversation(t *testing.T, srv *Server, classification string) string {
	t.Helper()
	conv, err := srv.chatService.CreateConversation(testConvUser, chat.CreateConversationRequest{
		Title:          "Pier Sixteen Loading Plan",
		Model:          "test-model",
		SystemPrompt:   "You are terse.",
		Classification: classification,
	})
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}
	root := conv.RootID
	if _, err := srv.chatService.AddMessage(testConvUser, conv.ID, chat.AddMessageRequest{
		ParentID: &root,
		Role:     chat.RoleUser,
		Content:  chat.MessageContent{Type: "text", Text: "how many pallets fit on the pier"},
	}); err != nil {
		t.Fatalf("add message: %v", err)
	}
	return conv.ID
}

// TestExportEntersTheAuditChain is the regression test for the central defect.
//
// It drives the REAL route through srv.router -- deleting the registration
// fails it -- and asserts the record landed in the audit FILE. Reverting the
// auditid.LogEvent calls in export_handler.go turns every one of these
// sub-tests red, because log.Printf does not reach this file.
func TestExportEntersTheAuditChain(t *testing.T) {
	// The marking is per-case because P0-86 gave export a server-side policy:
	// SECRET is refused outright and CUI is refused unless encrypted. A
	// SUCCESSFUL-export audit test therefore has to seed a marking the policy
	// permits for the shape it is exporting. "secret" has not been dropped --
	// it moved to the refusal tests, which is where a blocked export belongs.
	for _, tc := range []struct {
		name           string
		method         string
		url            string
		body           string
		format         string
		classification string
	}{
		{"json GET", http.MethodGet, "/api/v1/conversations/CONVID/export?format=json", "", "json", "unclassified"},
		{"markdown GET", http.MethodGet, "/api/v1/conversations/CONVID/export?format=markdown", "", "markdown", "unclassified"},
		{"json POST", http.MethodPost, "/api/v1/conversations/CONVID/export", `{"format":"json"}`, "json", "unclassified"},
		// CUI, encrypted: the product's one real ceremony for marked content,
		// and the case where "what marking left the building" is a distinctive
		// value in the record rather than the most common one.
		{"encrypted POST", http.MethodPost, "/api/v1/conversations/CONVID/export", `{"format":"json","encrypted":true,"passphrase":"correct horse battery staple"}`, "encrypted", "cui"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			readAudit := withAuditFile(t)
			srv := newImportTestServer(t)
			convID := seedExportableConversation(t, srv, tc.classification)

			req := httptest.NewRequest(tc.method,
				strings.Replace(tc.url, "CONVID", convID, 1),
				bytes.NewReader([]byte(tc.body)))
			w := httptest.NewRecorder()
			srv.router.ServeHTTP(w, req)

			if w.Code != http.StatusOK {
				t.Fatalf("export returned %d, want 200: %s", w.Code, w.Body.String())
			}
			if w.Body.Len() == 0 {
				t.Fatalf("export wrote no bytes; the audit assertion below would be vacuous")
			}

			raw := readAudit()
			records := auditRecordsFor(t, raw, "conversation.export")
			if len(records) != 1 {
				t.Fatalf("want exactly 1 conversation.export record in the audit chain, got %d.\naudit log:\n%s", len(records), raw)
			}

			// The record has to be usable by an auditor: which conversation,
			// which format, and what marking left the building.
			rec := records[0]
			for _, want := range []string{convID, tc.format, tc.classification} {
				if !strings.Contains(rec, want) {
					t.Errorf("audit record does not name %q.\nrecord: %s", want, rec)
				}
			}
		})
	}
}

// TestBlockedExportEntersTheAuditChain: a refused export is an audit event
// too. An unmarkable conversation is stopped by P0-107's guard, and the chain
// must show that someone tried.
func TestBlockedExportEntersTheAuditChain(t *testing.T) {
	readAudit := withAuditFile(t)
	srv := newImportTestServer(t)
	convID := seedExportableConversation(t, srv, "secret")

	// Strip the classification, which is the state P0-107's guard exists for.
	conv, messages, err := srv.chatService.GetConversation(testConvUser, convID)
	if err != nil {
		t.Fatalf("load conversation: %v", err)
	}
	conv.Classification = ""
	if err := srv.chatService.Store().SaveConversation(conv, messages); err != nil {
		t.Fatalf("save conversation: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/v1/conversations/"+convID+"/export?format=json", nil)
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code == http.StatusOK {
		t.Fatalf("an unmarkable conversation exported successfully; P0-107's guard is gone")
	}

	raw := readAudit()
	if len(auditRecordsFor(t, raw, "conversation.export.blocked")) != 1 {
		t.Fatalf("a refused export left no conversation.export.blocked record.\naudit log:\n%s", raw)
	}
}

// TestClientRenderedExportEntersTheAuditChain covers the half of P0-103 that
// no server-side fix can reach on its own.
//
// The ExportDialog renders JSON, Markdown and the encrypted archive entirely in
// the renderer process and hands the bytes to the browser. No request is made,
// so before this endpoint existed the product's PRIMARY export path was
// structurally incapable of producing an audit record. The endpoint is the
// chain's only view of it, and the client is required to call it BEFORE it
// writes a byte.
func TestClientRenderedExportEntersTheAuditChain(t *testing.T) {
	readAudit := withAuditFile(t)
	srv := newImportTestServer(t)
	// CUI, encrypted: the dialog's actual ceremony, and the shape P0-86's
	// server-side policy permits for a marked conversation. A plaintext CUI
	// record is now refused, which is the point of that policy and is covered
	// by TestExportOfSecretIsRefusedByEveryRoute's siblings.
	convID := seedExportableConversation(t, srv, "cui")

	body, _ := json.Marshal(map[string]any{
		"format":        "md",
		"encrypted":     true,
		"message_count": 2,
		"rendered_by":   "desktop",
	})
	req := httptest.NewRequest(http.MethodPost,
		"/api/v1/conversations/"+convID+"/export/record", bytes.NewReader(body))
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusNoContent {
		t.Fatalf("recording a client-rendered export returned %d, want 204: %s", w.Code, w.Body.String())
	}

	raw := readAudit()
	records := auditRecordsFor(t, raw, "conversation.export")
	if len(records) != 1 {
		t.Fatalf("want exactly 1 export record, got %d.\naudit log:\n%s", len(records), raw)
	}
	rec := records[0]
	for _, want := range []string{convID, "md", "desktop", "cui"} {
		if !strings.Contains(rec, want) {
			t.Errorf("audit record does not name %q.\nrecord: %s", want, rec)
		}
	}
}

// TestClientRenderedExportRecordUsesTheStoredClassification: the record must
// not be able to under-mark itself. The classification in the chain comes from
// the server's own store, so a client claiming "unclassified" over a SECRET
// conversation still produces a SECRET record.
func TestClientRenderedExportRecordUsesTheStoredClassification(t *testing.T) {
	readAudit := withAuditFile(t)
	srv := newImportTestServer(t)
	convID := seedExportableConversation(t, srv, "cui")

	body, _ := json.Marshal(map[string]any{
		"format":         "json",
		"encrypted":      true,
		"classification": "unclassified", // the lie
		"rendered_by":    "desktop",
	})
	req := httptest.NewRequest(http.MethodPost,
		"/api/v1/conversations/"+convID+"/export/record", bytes.NewReader(body))
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusNoContent {
		t.Fatalf("returned %d, want 204: %s", w.Code, w.Body.String())
	}

	raw := readAudit()
	records := auditRecordsFor(t, raw, "conversation.export")
	if len(records) != 1 {
		t.Fatalf("want 1 record, got %d.\naudit log:\n%s", len(records), raw)
	}
	if !strings.Contains(records[0], "cui") {
		t.Errorf("the record took the client's word over the store.\nrecord: %s", records[0])
	}
}

// The same lie, told about a conversation the policy refuses outright.
//
// P0-86 raised the stakes on the store-not-the-request principle: the marking
// no longer only decides what the audit record SAYS, it decides whether the
// export happens at all. So the lie has to be tested against the gate, not just
// against the record -- a client claiming "unclassified" over a SECRET
// conversation must be refused, and the blocked record must still name SECRET.
func TestClientRenderedExportRecordRefusesAClientClaimingALowerMarking(t *testing.T) {
	readAudit := withAuditFile(t)
	srv := newImportTestServer(t)
	convID := seedExportableConversation(t, srv, "secret")

	body, _ := json.Marshal(map[string]any{
		"format":         "json",
		"encrypted":      true,
		"classification": "unclassified", // the lie
		"rendered_by":    "desktop",
	})
	req := httptest.NewRequest(http.MethodPost,
		"/api/v1/conversations/"+convID+"/export/record", bytes.NewReader(body))
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusForbidden {
		t.Fatalf("a client claiming UNCLASSIFIED over a SECRET conversation returned %d, want 403: %s",
			w.Code, w.Body.String())
	}

	raw := readAudit()
	blocked := auditRecordsFor(t, raw, "conversation.export.blocked")
	if len(blocked) != 1 {
		t.Fatalf("want 1 blocked record, got %d.\naudit log:\n%s", len(blocked), raw)
	}
	if !strings.Contains(blocked[0], "secret") {
		t.Errorf("the blocked record took the client's word over the store.\nrecord: %s", blocked[0])
	}
	if len(auditRecordsFor(t, raw, "conversation.export |")) != 0 {
		t.Errorf("a refused export produced a SUCCESS record.\naudit log:\n%s", raw)
	}
}

// TestClientRenderedExportRecordRefusesAnotherUsersConversation: AC-3. The
// endpoint must not become an oracle for conversation existence either, so a
// conversation the caller does not own is 404, not 403.
func TestClientRenderedExportRecordRefusesAnotherUsersConversation(t *testing.T) {
	readAudit := withAuditFile(t)
	srv := newImportTestServer(t)

	conv, err := srv.chatService.CreateConversation("someone-else", chat.CreateConversationRequest{
		Title:          "Not Yours",
		Model:          "test-model",
		Classification: "secret",
	})
	if err != nil {
		t.Fatalf("create conversation: %v", err)
	}

	body, _ := json.Marshal(map[string]any{"format": "json", "rendered_by": "desktop"})
	req := httptest.NewRequest(http.MethodPost,
		"/api/v1/conversations/"+conv.ID+"/export/record", bytes.NewReader(body))
	w := httptest.NewRecorder()
	srv.router.ServeHTTP(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("recording an export for another user's conversation returned %d, want 404: %s", w.Code, w.Body.String())
	}
	if recs := auditRecordsFor(t, readAudit(), "conversation.export.recorded"); len(recs) != 0 {
		t.Errorf("a refused record still wrote a success event: %v", recs)
	}
}
