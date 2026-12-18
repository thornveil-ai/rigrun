// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// P0-31. The admin audit-review endpoint misparsed every record written since
// the user column was added.
//
// audit.Reviewer.parseEventLine split on a bare "|" and read the EIGHT-column
// layout the second logger wrote before P0-29 deleted it, so column four --
// the user -- landed in Tier and every column after it was one place out.
// security.ParseAuditLogLine had been correct the whole time and sat in a
// package the Reviewer cannot import, because internal/security imports
// internal/security/audit for the file-permission primitives.
//
// This test refuses to call the Reviewer or the handler directly. It drives the
// real HTTP surface: an authenticated user makes a request over a socket, the
// server's own logger writes the record, and an admin then reads it back
// through GET /v1/admin/security/audit. Anything less would assert on a record
// this test wrote itself, which was never the question.

// auditReview issues an authenticated GET /v1/admin/security/audit and returns
// the decoded entries.
func (rig *attributionRig) auditReview(t *testing.T, bearer, eventType string) []AuditLogEntry {
	t.Helper()

	url := rig.ts.URL + "/v1/admin/security/audit"
	if eventType != "" {
		url += "?event_type=" + eventType
	}
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		t.Fatalf("building the request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+bearer)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /v1/admin/security/audit: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/admin/security/audit returned %d, want 200", resp.StatusCode)
	}

	var entries []AuditLogEntry
	if err := json.NewDecoder(resp.Body).Decode(&entries); err != nil {
		t.Fatalf("decoding the review response: %v", err)
	}
	return entries
}

// adminTokenFor mints a real signed token carrying the admin scope the route
// is registered behind.
func (rig *attributionRig) adminTokenFor(t *testing.T, subject string) string {
	t.Helper()
	token, err := rig.jwt.GenerateAccessToken(
		subject, "admin", []string{"read", "write", "admin"},
		"session-"+subject, false /* mfaVerified */, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken(%s): %v", subject, err)
	}
	return token
}

// TestAuditReviewEndpointNamesTheUserOfACurrentRecord is the item's acceptance
// criterion, driven end to end.
//
// Revert parseEventLine to the bare-pipe eight-column reader and this fails:
// the record's user column is read as the Tier, the endpoint has no user to
// report, and it falls back to the session id.
func TestAuditReviewEndpointNamesTheUserOfACurrentRecord(t *testing.T) {
	rig := newAttributionRig(t)

	const subject = "9c3e77b1-review-subject"
	if code := rig.search(t, rig.tokenFor(t, subject), "probe-review"); code != http.StatusOK {
		t.Fatalf("GET /v1/conversations/search returned %d, want 200", code)
	}

	entries := rig.auditReview(t, rig.adminTokenFor(t, "the-admin"), "conversation.search")
	if len(entries) == 0 {
		raw, _ := os.ReadFile(rig.logPath)
		t.Fatalf("the review endpoint returned no conversation.search entries after an authenticated search.\nLog contents:\n%s", raw)
	}

	for i, entry := range entries {
		if entry.UserID != subject {
			raw, _ := os.ReadFile(rig.logPath)
			t.Errorf("entry %d reports user_id=%q, want %q.\n"+
				"The record on disk names the user in column four; the endpoint is reading some other column, or falling back to the session id.\nLog contents:\n%s",
				i, entry.UserID, subject, raw)
		}
	}
}

// TestAuditReviewEndpointDoesNotShiftColumnsPastTheUser is the other half of
// the off-by-one: everything after the user column was displaced too, so the
// endpoint's Resource field (the record's tier) showed the user, and its
// Details field (the error) showed nothing recognisable.
//
// It writes through the process-wide logger the server itself uses, so the
// bytes on disk are rendered by the one renderer that signs them.
func TestAuditReviewEndpointDoesNotShiftColumnsPastTheUser(t *testing.T) {
	rig := newAttributionRig(t)

	// A record with every column populated, including a pipe inside a field --
	// the escaped-pipe case a bare strings.Split cuts in half.
	writeReviewProbeRecord(t, "REVIEW_COLUMN_PROBE", "sess-columns", "kim@example.mil", "local",
		"who owns a|b?", "database unavailable | retrying")

	entries := rig.auditReview(t, rig.adminTokenFor(t, "the-admin"), "REVIEW_COLUMN_PROBE")
	if len(entries) != 1 {
		raw, _ := os.ReadFile(rig.logPath)
		t.Fatalf("the review endpoint returned %d REVIEW_COLUMN_PROBE entries, want 1.\nLog contents:\n%s", len(entries), raw)
	}
	entry := entries[0]

	if entry.UserID != "kim@example.mil" {
		t.Errorf("user_id = %q, want %q", entry.UserID, "kim@example.mil")
	}
	if entry.Resource != "local" {
		t.Errorf("resource = %q, want %q — resource is the record's tier, and it is showing the column before or after it", entry.Resource, "local")
	}
	if entry.Status != "failure" {
		t.Errorf("status = %q, want \"failure\"", entry.Status)
	}
	if entry.Details != "database unavailable | retrying" {
		t.Errorf("details = %q, want %q — an escaped pipe inside the error was split as if it were a column separator",
			entry.Details, "database unavailable | retrying")
	}
}

// writeReviewProbeRecord writes one record through the process-wide audit
// logger -- the same object the server writes through, with the same protector
// attached -- so the bytes the endpoint later reads are bytes the product
// actually produces.
func writeReviewProbeRecord(t *testing.T, eventType, session, user, tier, query, errText string) {
	t.Helper()

	logger := security.GlobalAuditLogger()
	if logger == nil {
		t.Fatal("no process-wide audit logger installed; the rig did not take")
	}
	err := logger.Log(security.AuditEvent{
		Timestamp: time.Now(),
		EventType: eventType,
		SessionID: session,
		UserID:    user,
		Tier:      tier,
		Query:     query,
		Success:   false,
		Error:     errText,
	})
	if err != nil {
		t.Fatalf("writing the probe record: %v", err)
	}
}

// TestAuditReviewEndpointReadsLegacyEightColumnRecords pins that the fix did
// not cost the endpoint the ten percent of the real log that predates the user
// column. The eight-column shape is refused by security.ParseAuditLogLine on
// purpose -- against the current layout its fourth column would be read as a
// user -- so the Reviewer asks for the old meaning by name once the current
// parse has declined the line.
func TestAuditReviewEndpointReadsLegacyEightColumnRecords(t *testing.T) {
	rig := newAttributionRig(t)

	// Verbatim shape of the 3,002 records the deleted logger left in the real
	// ~/.rigrun/audit.log: ts | type | session | tier | query | tokens | cost | status.
	line := time.Now().Format("2006-01-02 15:04:05") +
		" | LEGACY_EIGHT_COL | sess-legacy | cloud | \"how much?\" | 42 | 1.50 | SUCCESS\n"
	f, err := os.OpenFile(rig.logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatalf("opening the log to append a legacy record: %v", err)
	}
	if _, err := f.WriteString(line); err != nil {
		t.Fatalf("appending the legacy record: %v", err)
	}
	f.Close()

	entries := rig.auditReview(t, rig.adminTokenFor(t, "the-admin"), "LEGACY_EIGHT_COL")
	if len(entries) != 1 {
		raw, _ := os.ReadFile(rig.logPath)
		t.Fatalf("the review endpoint returned %d LEGACY_EIGHT_COL entries, want 1 — a record it could always read has been dropped.\nLog contents:\n%s", len(entries), raw)
	}
	if got := entries[0].Resource; got != "cloud" {
		t.Errorf("resource = %q, want \"cloud\" — the legacy record's tier is in column four, not a user", got)
	}
	// The layout has no user column at all, so the endpoint falls back to the
	// session rather than inventing an identity.
	if got := entries[0].UserID; got != "sess-legacy" {
		t.Errorf("user_id = %q, want the session id \"sess-legacy\" — a record written before attribution existed must not be given one", got)
	}
}
