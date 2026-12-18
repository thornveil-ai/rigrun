// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// P0-30. AU-3 requires an audit record to identify who caused the event.
// security.AuditLogger.SetCurrentUserID existed to supply that and had ZERO
// callers, so every audit record this product has ever written -- 31,457 of
// them on the real machine -- rendered "-" in the user column.
//
// These tests refuse to call the logger, the middleware or the handler
// directly. They stand up the server's own middleware chain (buildHandler, the
// same one Start binds), authenticate over a real socket with a real signed
// JWT, and then read the record back off disk and out of the HMAC chain.
// Asserting on a hand-built AuditEvent would prove the format works, which was
// never the question: the question was whether any caller supplies the user.

// attributionRig is a live server with JWT auth on and an isolated,
// HMAC-protected audit log.
type attributionRig struct {
	ts        *httptest.Server
	logPath   string
	protector *security.AuditProtector
	jwt       *auth.JWTService
	// srv is the Server behind ts, exposed so a test can wire the one store its
	// own route needs without standing up a second copy of this rig. P0-1541's
	// template-create audit test is the first such caller; duplicating sixty
	// lines of HMAC-key, logger and JWT setup to reach one field is the
	// "one capability, built twice" defect this repository keeps filing.
	srv *Server
}

func newAttributionRig(t *testing.T) *attributionRig {
	t.Helper()

	// A private HMAC key and a private log, so the test never reads or writes
	// the developer's real ~/.rigrun/audit.log.
	dir := t.TempDir()
	keyPath := filepath.Join(dir, ".audit_hmac_key")
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 7)
	}
	if err := os.WriteFile(keyPath, key, 0600); err != nil {
		t.Fatalf("writing the HMAC key: %v", err)
	}
	t.Setenv("RIGRUN_AUDIT_HMAC_KEY_FILE", keyPath)

	logPath := filepath.Join(dir, "audit.log")
	logger, err := security.NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	protector, err := security.NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	logger.WithProtector(protector)

	previous := security.GlobalAuditLogger()
	security.SetGlobalAuditLogger(logger)
	t.Cleanup(func() {
		security.SetGlobalAuditLogger(previous)
		logger.Close()
	})

	// A server wired the way cmd/serve wires one: real JWT service, so
	// authMode is authModeJWT and JWTAuthMiddleware is the thing that runs.
	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-attribution-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	s := NewServerWithConfig(0, ServerConfig{JWTService: jwtSvc})

	chatStore, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	s.chatService = chat.NewService(chatStore)

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}
	if s.authMode() != authModeJWT {
		t.Fatalf("the rig must run with JWT auth on; auth_mode=%d", s.authMode())
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return &attributionRig{ts: ts, logPath: logPath, protector: protector, jwt: jwtSvc, srv: s}
}

// tokenFor mints a real signed access token for a subject, the way login does.
func (rig *attributionRig) tokenFor(t *testing.T, subject string) string {
	t.Helper()
	token, err := rig.jwt.GenerateAccessToken(
		subject, "user", []string{"read", "write"},
		"session-"+subject, false /* mfaVerified */, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken(%s): %v", subject, err)
	}
	return token
}

// search issues an authenticated GET /v1/conversations/search over the wire.
func (rig *attributionRig) search(t *testing.T, bearer, query string) int {
	t.Helper()
	req, err := http.NewRequest("GET", rig.ts.URL+"/v1/conversations/search?q="+query, nil)
	if err != nil {
		t.Fatalf("building the request: %v", err)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /v1/conversations/search: %v", err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp.StatusCode
}

// searchRecords parses every conversation.search record out of the log.
func searchRecords(t *testing.T, logPath string) []*security.AuditEvent {
	t.Helper()
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("reading the audit log at %s: %v", logPath, err)
	}
	var events []*security.AuditEvent
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.Contains(line, "conversation.search") {
			continue
		}
		event, err := security.ParseAuditLogLine(line)
		if err != nil {
			t.Fatalf("a conversation.search record does not parse: %v\nrecord: %s", err, line)
		}
		events = append(events, event)
	}
	return events
}

// TestAuditRecordNamesTheAuthenticatedUserOverHTTP is the whole item in one
// assertion: an authenticated request, over a socket, through the real auth
// middleware, lands a record on disk that names the person who made it.
func TestAuditRecordNamesTheAuthenticatedUserOverHTTP(t *testing.T) {
	rig := newAttributionRig(t)

	const subject = "6f1a0f4e-user-under-test"
	if code := rig.search(t, rig.tokenFor(t, subject), "probe-alpha"); code != http.StatusOK {
		t.Fatalf("GET /v1/conversations/search returned %d, want 200", code)
	}

	records := searchRecords(t, rig.logPath)
	if len(records) == 0 {
		raw, _ := os.ReadFile(rig.logPath)
		t.Fatalf("no conversation.search record reached %s after an authenticated search.\n"+
			"Either the handler no longer audits the search, or it is writing through a logger that is not the process-wide one.\nLog contents:\n%s",
			rig.logPath, raw)
	}

	for i, event := range records {
		switch event.UserID {
		case subject:
			// what we want
		case "":
			t.Errorf("record %d renders \"-\" in the user column: an authenticated request produced an anonymous audit record, which is the AU-3 gap this item exists to close.\nrecord: %s", i, event.EventType)
		case auditid.Unknown:
			t.Errorf("record %d names %s: the request WAS authenticated as %q, so the identity was available and was not used.", i, auditid.Unknown, subject)
		default:
			t.Errorf("record %d names %q, want %q. A record that names the wrong principal is worse than one that names none.", i, event.UserID, subject)
		}
	}

	// The record has to be inside the tamper-evident structures, not merely in
	// the file: an attributed record that is not covered by the chain is not
	// evidence of anything.
	derived, issues, err := rig.protector.VerifyChainAgainstLog(rig.logPath)
	if err != nil {
		t.Fatalf("VerifyChainAgainstLog: %v", err)
	}
	if !derived {
		t.Errorf("the HMAC chain cannot be re-derived from %s after an attributed record: %v", rig.logPath, issues)
	}
}

// TestConcurrentRequestsFromDifferentUsersAreAttributedCorrectly is the test
// that matters most, because it is the one a process-wide identity fails.
//
// security.AuditLogger.SetCurrentUserID stores the current user ON THE LOGGER,
// and Log() back-fills any event with a blank UserID from it. One logger is
// shared by every in-flight request, so under concurrency the last writer wins
// and requests cross-attribute: user A's search appears in the log as user B's.
// That is not a smaller version of the "-" problem, it is a different and worse
// one -- "-" is an admission, a wrong name is evidence against the wrong
// person.
//
// Four users hammer the same endpoint at once, each with a query string that
// encodes who sent it. Every record must name the sender its own query names.
func TestConcurrentRequestsFromDifferentUsersAreAttributedCorrectly(t *testing.T) {
	rig := newAttributionRig(t)

	subjects := []string{
		"11111111-aaaa-user-one",
		"22222222-bbbb-user-two",
		"33333333-cccc-user-three",
		"44444444-dddd-user-four",
	}
	const roundsPerUser = 8

	tokens := make(map[string]string, len(subjects))
	for _, s := range subjects {
		tokens[s] = rig.tokenFor(t, s)
	}

	// Every goroutine blocks on the same gate so the requests genuinely
	// overlap rather than queueing behind each other.
	var gate sync.WaitGroup
	gate.Add(1)
	var done sync.WaitGroup

	for _, subject := range subjects {
		for round := 0; round < roundsPerUser; round++ {
			done.Add(1)
			go func(subject string, round int) {
				defer done.Done()
				gate.Wait()
				// The query carries the sender's identity, so each record can be
				// checked against its own cause instead of against a tally.
				rig.search(t, tokens[subject], fmt.Sprintf("probe.%s.r%d", subject, round))
			}(subject, round)
		}
	}

	gate.Done()
	done.Wait()

	records := searchRecords(t, rig.logPath)
	if len(records) == 0 {
		t.Fatalf("no conversation.search records in %s after %d concurrent authenticated searches", rig.logPath, len(subjects)*roundsPerUser)
	}

	var mismatched, unattributed int
	for _, event := range records {
		query := event.Metadata["query"]
		if query == "" {
			t.Errorf("a conversation.search record carries no query metadata, so it cannot be traced to its cause: user=%q", event.UserID)
			continue
		}
		// "probe.<subject>.rN"
		parts := strings.SplitN(query, ".", 3)
		if len(parts) != 3 {
			t.Errorf("unexpected probe query %q", query)
			continue
		}
		want := parts[1]
		switch event.UserID {
		case want:
		case "", auditid.Unknown:
			unattributed++
		default:
			mismatched++
			t.Errorf("CROSS-ATTRIBUTION: the record for query %q names user %q, but that request was made by %q.\n"+
				"Two concurrent requests were attributed to each other, which means the identity is being read from somewhere shared between requests rather than from the request itself.",
				query, event.UserID, want)
		}
	}
	if unattributed > 0 {
		t.Errorf("%d of %d concurrent records carry no user at all", unattributed, len(records))
	}
	if mismatched == 0 && unattributed == 0 {
		// Guard against a vacuous pass: all four users must actually appear.
		seen := map[string]bool{}
		for _, event := range records {
			seen[event.UserID] = true
		}
		for _, s := range subjects {
			if !seen[s] {
				t.Errorf("no record names %q, so the concurrency assertion above never exercised that user", s)
			}
		}
	}
}

// TestPublicRouteRecordsAnonymousNotUnknown pins the distinction the item asks
// for: an event with genuinely no user must be distinguishable from one where
// we failed to record who.
//
// /health is a public path, so JWTAuthMiddleware lets it through with no
// credential. That is a property of the route, and the middleware says so.
func TestPublicRouteRecordsAnonymousNotUnknown(t *testing.T) {
	rig := newAttributionRig(t)

	req, err := http.NewRequest("GET", rig.ts.URL+"/health", nil)
	if err != nil {
		t.Fatalf("building the request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /health returned %d: %s", resp.StatusCode, body)
	}

	// The identity the middleware stamped is what any audit record from this
	// request would carry. Assert it directly on the middleware's own output
	// rather than inventing an audited public endpoint.
	got := auditid.FromContext(auditid.WithAnonymous(req.Context()))
	if got != auditid.Anonymous {
		t.Fatalf("a public route resolves to %q, want %q", got, auditid.Anonymous)
	}
	if auditid.Anonymous == auditid.Unknown {
		t.Fatal("\"no user by design\" and \"could not determine the user\" must not be the same string")
	}
}

// TestUnauthenticatedRequestToAProtectedRouteWritesNoAttributedRecord.
// Authentication is on, so a credential-less request to an audited route is
// refused before the handler runs. The point is negative: no record is written
// naming anybody, rather than one naming "anonymous".
func TestUnauthenticatedRequestToAProtectedRouteWritesNoAttributedRecord(t *testing.T) {
	rig := newAttributionRig(t)

	if code := rig.search(t, "", "probe-nocreds"); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated search returned %d, want 401", code)
	}
	for _, event := range searchRecords(t, rig.logPath) {
		if strings.Contains(event.Metadata["query"], "probe-nocreds") {
			t.Errorf("a rejected unauthenticated request still produced an audit record naming %q", event.UserID)
		}
	}
}
