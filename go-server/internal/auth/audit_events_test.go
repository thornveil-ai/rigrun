// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_events_test.go - P0-41.
//
// The tests this file replaces verified a hash chain that this package no
// longer owns. They passed for months while the records they described went to
// stderr under a per-process random key, because every one of them built a
// logger, wrote to it, and read back what it had just written -- never once
// asking whether anything reached a file, or whether the file was the audit
// log. A test that constructs both sides of its own universe cannot detect that
// the universe is not connected to anything.
//
// So these tests assert the connection instead: that an auth event lands in the
// real audit log file, in the record format the rest of the system reads, and
// that the adapter refuses to exist without somewhere real to write.
//
// The chain itself is tested where it lives, in internal/security
// (audit_record_test.go, auditprotect_test.go, auditprotect_keyring_test.go).

package auth

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// newTestAuthAudit builds an adapter over a real security.AuditLogger writing
// to a scratch file, and returns the path so a test can read the records back.
//
// t.TempDir() is under os.TempDir(), so IsProductionAuditPath treats this log
// as scratch and the P0-35 write guards do not fire. That is the intended
// arrangement and not a bypass: these records are test output, and the guard
// exists to keep exactly this kind of run out of ~/.rigrun/audit.log.
func newTestAuthAudit(t *testing.T) (*AuthAuditLogger, string) {
	t.Helper()
	logPath := filepath.Join(t.TempDir(), "audit.log")
	sink, err := security.NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("security.NewAuditLogger: %v", err)
	}
	t.Cleanup(func() { _ = sink.Close() })

	al, err := NewAuthAuditLogger(sink)
	if err != nil {
		t.Fatalf("NewAuthAuditLogger: %v", err)
	}
	return al, logPath
}

func readAuditFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading audit log %s: %v", path, err)
	}
	return string(data)
}

// TestAuthAuditEventReachesTheAuditLogFile is the regression test for the
// central defect: records went to stderr, so the audit log did not contain
// them.
//
// It fails if LogEvent is ever pointed at anything that is not the audit file
// -- a *log.Logger, a buffer, a no-op -- because the assertion is made against
// the FILE, not against whatever the logger was handed.
func TestAuthAuditEventReachesTheAuditLogFile(t *testing.T) {
	al, logPath := newTestAuthAudit(t)

	al.LogEvent(EventAPIKeyCreate, "user-42", "sess-7", "10.0.0.9", true, map[string]string{
		"key_id":   "ak_abc123",
		"key_name": "ci-runner",
	})

	got := readAuditFile(t, logPath)
	for _, want := range []string{EventAPIKeyCreate, "user-42", "sess-7", "ak_abc123", "ci-runner"} {
		if !strings.Contains(got, want) {
			t.Errorf("audit log does not contain %q.\nlog contents:\n%s", want, got)
		}
	}
}

// TestAuthAuditCarriesIPAddressIntoMetadata pins the one field of the old
// signature that has no home on the audit record, so a future refactor cannot
// drop it silently.
func TestAuthAuditCarriesIPAddressIntoMetadata(t *testing.T) {
	al, logPath := newTestAuthAudit(t)

	al.LogEvent(EventAPIKeyRevoke, "user-1", "", "192.0.2.44", true, map[string]string{"key_id": "ak_x"})

	got := readAuditFile(t, logPath)
	if !strings.Contains(got, "192.0.2.44") {
		t.Errorf("ip address was dropped; the record must carry it under metadata \"ip\".\nlog contents:\n%s", got)
	}
}

// TestAuthAuditDoesNotMutateTheCallersMetadata guards the copy in LogEvent.
// Writing "ip" straight into the caller's map would corrupt a map a caller
// reuses across events, which is the kind of aliasing bug that only shows up
// under load.
func TestAuthAuditDoesNotMutateTheCallersMetadata(t *testing.T) {
	al, _ := newTestAuthAudit(t)

	md := map[string]string{"key_id": "ak_1"}
	al.LogEvent(EventAPIKeyCreate, "u", "", "203.0.113.5", true, md)

	if _, injected := md["ip"]; injected {
		t.Errorf("LogEvent mutated the caller's metadata map: %v", md)
	}
	if len(md) != 1 {
		t.Errorf("caller's metadata map changed size: %v", md)
	}
}

// TestNewAuthAuditLoggerFailsClosedOnNilSink is the fail-closed test.
//
// The removed constructor took any *log.Logger and could not fail; the one
// value it was actually given in production sent audit records to stderr. A
// constructor that cannot refuse is how that survived, so refusing is the
// behaviour under test.
func TestNewAuthAuditLoggerFailsClosedOnNilSink(t *testing.T) {
	al, err := NewAuthAuditLogger(nil)
	if err == nil {
		t.Fatal("NewAuthAuditLogger(nil) returned no error; an auth audit logger with nowhere to write must fail closed, not degrade to a no-op")
	}
	if al != nil {
		t.Errorf("NewAuthAuditLogger(nil) returned a usable logger alongside its error: %#v", al)
	}
	// The message has to name the remedy, or the only available response to it
	// is to pass something -- anything -- to make it stop.
	if !strings.Contains(err.Error(), "process audit logger") {
		t.Errorf("error does not explain what is required; got: %v", err)
	}
}

// TestAPIKeyLifecycleIsAudited is the end-to-end case: the two live call sites
// in apikeys.go are the entire reason this adapter still exists, so they are
// exercised through the store rather than by calling LogEvent directly.
func TestAPIKeyLifecycleIsAudited(t *testing.T) {
	al, logPath := newTestAuthAudit(t)

	dir := t.TempDir()
	store := NewAPIKeyStore(filepath.Join(dir, "apikeys.json"), []byte("test-hmac-key-32-bytes-long!!!!!"), al)

	created, err := store.CreateKey("user-99", "release-bot", nil, time.Time{})
	if err != nil {
		t.Fatalf("CreateKey: %v", err)
	}
	if err := store.RevokeKey(created.KeyInfo.ID, "user-99"); err != nil {
		t.Fatalf("RevokeKey: %v", err)
	}

	got := readAuditFile(t, logPath)
	for _, want := range []string{EventAPIKeyCreate, EventAPIKeyRevoke, "user-99", created.KeyInfo.ID} {
		if !strings.Contains(got, want) {
			t.Errorf("audit log is missing %q after a create/revoke cycle.\nlog contents:\n%s", want, got)
		}
	}
}
