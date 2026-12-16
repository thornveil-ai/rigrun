// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

//go:build windows
// +build windows

package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// grantTo replaces path's DACL with a protected ACL granting full control to
// the file's owner and to one extra principal.
//
// The DACL is written PROTECTED so the extra principal is an explicit ACE on
// the file itself, which is the shape an installer, a group-policy fixup, or a
// restore-from-backup produces -- and the shape the old blocklist walked with
// GetExplicitEntriesFromAcl.
func grantTo(t *testing.T, path string, extra *windows.SID) {
	t.Helper()

	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("reading owner of %s: %v", path, err)
	}
	owner, _, err := sd.Owner()
	if err != nil {
		t.Fatalf("owner of %s: %v", path, err)
	}

	full := func(sid *windows.SID) windows.EXPLICIT_ACCESS {
		return windows.EXPLICIT_ACCESS{
			AccessPermissions: windows.GENERIC_ALL,
			AccessMode:        windows.GRANT_ACCESS,
			Inheritance:       windows.NO_INHERITANCE,
			Trustee: windows.TRUSTEE{
				TrusteeForm:  windows.TRUSTEE_IS_SID,
				TrusteeType:  windows.TRUSTEE_IS_UNKNOWN,
				TrusteeValue: windows.TrusteeValueFromSID(sid),
			},
		}
	}

	acl, err := windows.ACLFromEntries([]windows.EXPLICIT_ACCESS{full(owner), full(extra)}, nil)
	if err != nil {
		t.Fatalf("building ACL: %v", err)
	}
	err = windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, acl, nil,
	)
	if err != nil {
		t.Fatalf("writing ACL on %s: %v", path, err)
	}
}

// daclGrants reports whether path's DACL holds an allow-ACE for sid.
func daclGrants(t *testing.T, path string, sid *windows.SID) bool {
	t.Helper()

	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("reading DACL of %s: %v", path, err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatalf("DACL of %s: %v", path, err)
	}
	if dacl == nil {
		// A NULL DACL grants everyone everything, so it certainly grants sid.
		return true
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			t.Fatalf("reading ACE %d of %s: %v", i, path, err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			continue
		}
		if (*windows.SID)(unsafe.Pointer(&ace.SidStart)).Equals(sid) {
			return true
		}
	}
	return false
}

// TestKeyFileWithUnenumeratedPrincipalIsRejected is the heart of P0-15.
//
// isACLSecure was a blocklist: it failed the file only when Everyone, Users, or
// Authenticated Users held an explicit ACE. Guests is none of those, so a key
// file shared with Guests -- or with INTERACTIVE, or a domain group, or any
// named account an installer added -- was reported SECURE and the audit HMAC
// key was handed out. A blocklist answers "is this one of the bad principals I
// listed", which is not a property AU-9 can be built on: the set of principals
// nobody enumerated is unbounded.
//
// Two assertions, because either alone can be satisfied by broken code:
//
//  1. The verifier must report the file insecure. Guests must not be admitted
//     merely because nobody wrote it down.
//  2. After LoadKey -- the real startup entry point -- Guests must no longer
//     hold an ACE. Under the blocklist, LoadKey returned the key and left the
//     grant in place, which is the exact failure this pins.
func TestKeyFileWithUnenumeratedPrincipalIsRejected(t *testing.T) {
	clearHMACKeyEnv(t)

	guests, err := windows.CreateWellKnownSid(windows.WinBuiltinGuestsSid)
	if err != nil {
		t.Fatalf("resolving the Guests SID: %v", err)
	}

	dir := t.TempDir()
	keyPath := filepath.Join(dir, HMACKeyFileName)
	want := writeOpenKeyFile(t, keyPath)

	grantTo(t, keyPath, guests)

	if !daclGrants(t, keyPath, guests) {
		t.Fatal("the test could not actually grant Guests access, so it proves nothing")
	}
	if err := auditfile.VerifyFileSecurity(keyPath); err == nil {
		t.Error("a key file granting Guests full control was reported owner-only; the check is still a blocklist of principals somebody happened to enumerate")
	}

	mgr := NewAuditHMACKeyManager(dir)
	got, source, err := mgr.LoadKey()
	if err != nil {
		t.Fatalf("LoadKey: %v", err)
	}
	if source != KeySourceFile {
		t.Fatalf("LoadKey used source %q, so the key-file permission path was never reached", source)
	}
	if string(got) != string(want) {
		t.Fatal("LoadKey returned a different key than the file holds")
	}

	if daclGrants(t, keyPath, guests) {
		t.Error("LoadKey handed out the audit HMAC key and left Guests holding an ACE on the key file")
	}
	assertOwnerOnly(t, keyPath, "the key file after LoadKey")
}

// TestChainAndWitnessWithUnenumeratedPrincipalAreReported is the P0-14 half of
// the same property: DetectTampering must notice a chain or witness shared with
// a principal nobody enumerated. The mode.Perm()&0077 test it replaced could
// not notice anything at all on this platform.
func TestChainAndWitnessWithUnenumeratedPrincipalAreReported(t *testing.T) {
	cleanup := setupTestHMACKey(t)
	defer cleanup()

	guests, err := windows.CreateWellKnownSid(windows.WinBuiltinGuestsSid)
	if err != nil {
		t.Fatalf("resolving the Guests SID: %v", err)
	}

	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	chainPath := filepath.Join(dir, "audit_chain.json")
	witnessPath := filepath.Join(dir, "audit_witness.txt")

	protector, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	if err := protector.SignLogEntry(AuditEvent{EventType: "P0_14_ACL", SessionID: "s", Success: true}); err != nil {
		t.Fatalf("SignLogEntry: %v", err)
	}

	for _, path := range []string{chainPath, witnessPath} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("expected %s to exist after SignLogEntry: %v", path, err)
		}
		grantTo(t, path, guests)
	}

	report, err := protector.DetectTampering()
	if err != nil {
		t.Fatalf("DetectTampering: %v", err)
	}
	var sawChain, sawWitness bool
	for _, issue := range report.PermissionIssues {
		if strings.Contains(issue, "Chain file") {
			sawChain = true
		}
		if strings.Contains(issue, "Witness file") {
			sawWitness = true
		}
	}
	if !sawChain {
		t.Errorf("an HMAC chain shared with Guests was certified clean; issues were: %v", report.PermissionIssues)
	}
	if !sawWitness {
		t.Errorf("a witness file shared with Guests was certified clean; issues were: %v", report.PermissionIssues)
	}
}
