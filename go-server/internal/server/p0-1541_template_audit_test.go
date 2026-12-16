// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0-1541_template_audit_test.go — creating a template on the path users
// actually use produced no audit record.
//
// The desktop reaches POST /v1/templates, not POST /api/v1/templates:
// templateStore.ts passes `baseUrl: getFileApiBase()` (${backend}/v1) on all
// four of its calls, so the default apiFetch base of /api/v1 is the wrong
// evidence for this family. The /v1 handler wrote nothing to the trail.
//
// THE ROW THAT SENT ME HERE SAID THE /api/v1 TWIN "DOES" EMIT AN AUDIT RECORD.
// It did not. What it emitted was
// `log.Printf("AUDIT | action=create_template ...")` — stderr, which is not in
// the HMAC chain, not covered by VerifyIntegrity, not owner-only and not
// retained. The "AUDIT |" prefix made a log line read like a control. So the
// real finding is worse than the row: NEITHER path recorded a create, and one
// of them claimed to. Both write real records now, and this test reads them
// back off disk and out of the chain rather than asserting on a handler call.
//
// A template is a system prompt plus, since P3-147, a model and a
// classification marking that every conversation created from it inherits.

package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// postTemplate creates a template over the wire, through the real auth
// middleware, and returns the status and decoded body.
func postTemplate(t *testing.T, rig *attributionRig, bearer string, body map[string]any) (int, TemplateV1Response) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("encoding the request: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, rig.ts.URL+"/v1/templates", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("building the request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/templates: %v", err)
	}
	defer resp.Body.Close()
	payload, _ := io.ReadAll(resp.Body)

	var out TemplateV1Response
	if resp.StatusCode == http.StatusCreated {
		if err := json.Unmarshal(payload, &out); err != nil {
			t.Fatalf("decoding the created template: %v\nBody: %s", err, payload)
		}
	}
	return resp.StatusCode, out
}

// recordsOfType parses every record of one event type out of the log.
func recordsOfType(t *testing.T, logPath, eventType string) []*security.AuditEvent {
	t.Helper()
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("reading the audit log at %s: %v", logPath, err)
	}
	var events []*security.AuditEvent
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.Contains(line, eventType) {
			continue
		}
		event, err := security.ParseAuditLogLine(line)
		if err != nil {
			t.Fatalf("a %s record does not parse: %v\nrecord: %s", eventType, err, line)
		}
		if event.EventType == eventType {
			events = append(events, event)
		}
	}
	return events
}

// newTemplateAuditRig is the attribution rig with the STORAGE template store
// wired — the store POST /v1/templates writes to.
func newTemplateAuditRig(t *testing.T) *attributionRig {
	t.Helper()
	rig := newAttributionRig(t)

	store, err := storage.NewTemplateStoreWithDir(filepath.Join(t.TempDir(), "templates"))
	if err != nil {
		t.Fatalf("NewTemplateStoreWithDir: %v", err)
	}
	rig.srv.templateStoreV1 = store
	return rig
}

// TestCreatingATemplateOnTheLivePathIsAudited is the item in one assertion: the
// create the product actually performs lands a record on disk, naming the
// person who made it, inside the tamper-evident chain.
func TestCreatingATemplateOnTheLivePathIsAudited(t *testing.T) {
	rig := newTemplateAuditRig(t)

	const subject = "9c2b77aa-template-author"
	code, created := postTemplate(t, rig, rig.tokenFor(t, subject), map[string]any{
		"title":          "Convoy Brief",
		"system_prompt":  "You are a convoy operations planner.",
		"model":          "gemma3:4b",
		"classification": "unclassified",
	})
	if code != http.StatusCreated {
		t.Fatalf("POST /v1/templates returned %d, want 201", code)
	}

	records := recordsOfType(t, rig.logPath, "template.create")
	if len(records) == 0 {
		raw, _ := os.ReadFile(rig.logPath)
		t.Fatalf("no template.create record reached %s after a successful create on the LIVE path.\n"+
			"P0-1541: handleCreateTemplateV1 wrote nothing to the trail, while its unreachable /api/v1 twin printed an \"AUDIT |\" line to stderr that is not an audit record.\nLog contents:\n%s",
			rig.logPath, raw)
	}

	for i, event := range records {
		switch event.UserID {
		case subject:
			// what we want
		case "":
			t.Errorf("record %d renders \"-\" in the user column: an authenticated create produced an anonymous audit record", i)
		case auditid.Unknown:
			t.Errorf("record %d names %s, but the request WAS authenticated as %q", i, auditid.Unknown, subject)
		default:
			t.Errorf("record %d names %q, want %q", i, event.UserID, subject)
		}

		// The record has to identify WHICH template, or it cannot be used to
		// reconstruct what was configured.
		if got := event.Metadata["template_id"]; got != created.ID {
			t.Errorf("record %d carries template_id = %q, want the created id %q", i, got, created.ID)
		}
		// And the marking, which is the field that makes this worth auditing:
		// a classification set here is inherited by every conversation made
		// from the template.
		if got := event.Metadata["classification"]; got != "unclassified" {
			t.Errorf("record %d carries classification = %q, want %q", i, got, "unclassified")
		}
	}

	// In the chain, not merely in the file. A record that is not covered by the
	// HMAC chain is not evidence of anything.
	derived, issues, err := rig.protector.VerifyChainAgainstLog(rig.logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog: %v", err)
	}
	if !derived {
		t.Errorf("the HMAC chain cannot be re-derived from %s after a template.create record: %v", rig.logPath, issues)
	}
}

// TestAnUnauthenticatedTemplateCreateIsRefusedAndNotAudited is the near miss.
// A rule that writes a record for every request would pass the test above while
// filling the trail with creates that never happened.
func TestAnUnauthenticatedTemplateCreateIsRefusedAndNotAudited(t *testing.T) {
	rig := newTemplateAuditRig(t)

	code, _ := postTemplate(t, rig, "", map[string]any{
		"title":         "Should Not Exist",
		"system_prompt": "You are nobody's assistant.",
	})
	if code != http.StatusUnauthorized {
		t.Fatalf("an unauthenticated POST /v1/templates returned %d, want 401", code)
	}

	if records := recordsOfType(t, rig.logPath, "template.create"); len(records) != 0 {
		t.Fatalf("a refused create wrote %d template.create record(s); the trail must record creates, not attempts at them", len(records))
	}
}
