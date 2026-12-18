// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"crypto/rand"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// seedFileBackedAuditKey puts a real 32-byte key file in dir and makes sure the
// environment does not shadow it.
//
// File-backed rather than env-backed on purpose. RotateKey writes the new key
// to the key FILE, and LoadKey prefers the environment variable over it -- so a
// test that sets RIGRUN_AUDIT_HMAC_KEY would rotate on disk and then reload the
// pre-rotation key from the environment, which is not the situation a machine
// is ever in and would make the assertions below meaningless.
func seedFileBackedAuditKey(t *testing.T, dir string) {
	t.Helper()

	// Cleared, not merely ignored: the package's other tests set this via
	// os.Setenv, and Go runs tests in one process.
	t.Setenv(AuditHMACKeyEnvVar, "")
	t.Setenv(AuditHMACKeyFileEnvVar, "")

	key := make([]byte, MinHMACKeyLength)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		t.Fatalf("generating an audit key: %v", err)
	}
	path := filepath.Join(dir, HMACKeyFileName)
	if err := os.WriteFile(path, key, 0600); err != nil {
		t.Fatalf("writing %s: %v", path, err)
	}
	if err := SecureKeyFile(path); err != nil {
		t.Fatalf("securing %s: %v", path, err)
	}
}

// signRealEvents drives the real write path -- AuditLogger.Log with a protector
// attached -- so the chain under test is built the way production builds it,
// not by calling SignLogEntry directly.
func signRealEvents(t *testing.T, logPath string, n int, eventType string) {
	t.Helper()

	lg, err := NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	pr, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	lg.WithProtector(pr)
	for i := 0; i < n; i++ {
		if err := lg.Log(AuditEvent{
			Timestamp: time.Now(),
			EventType: eventType,
			SessionID: "session",
			Success:   true,
			Metadata:  map[string]string{"seq": string(rune('a' + i))},
		}); err != nil {
			t.Fatalf("Log %d: %v", i, err)
		}
	}
	if err := lg.Close(); err != nil {
		t.Fatalf("closing logger: %v", err)
	}
}

// TestAuditChainVerifiesAfterAKeyRotationInALaterProcess is the P0-28
// regression, and the restart is the whole test.
//
// The live failure was ok=false, issues=60 against ~/.rigrun: sixty entries of
// real, untouched audit history reporting themselves as tampered because
// .audit_hmac_key had been rotated and VerifyLogIntegrity recomputed every
// ChainHash with the current key only.
//
// Two things had to be true to fix that, and this test fails if either is
// missing, which is why it is one test and not two:
//
//   - VerifyLogIntegrity has to try the key RING rather than one key.
//   - The ring has to survive the process. Before P0-28 the retired key was
//     appended to a slice on the key manager and nothing else, so it existed
//     only inside the process that performed the rotation -- and verification
//     always happens later, in a different one.
//
// The "later process" here is a second AuditProtector constructed over the same
// directory: a fresh key manager, a chain read back off disk, and no memory of
// the rotation beyond what was written down. That is exactly what a restart is.
func TestAuditChainVerifiesAfterAKeyRotationInALaterProcess(t *testing.T) {
	// NOT parallel: manipulates the audit key environment variables.
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	seedFileBackedAuditKey(t, dir)

	signRealEvents(t, logPath, 3, "PRE_ROTATE")

	// Rotate. resignEntries is false on purpose: re-signing would rewrite the
	// pre-rotation hashes and hide the very thing under test.
	rotator, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector before rotation: %v", err)
	}
	if _, err := rotator.RotateKey(false); err != nil {
		t.Fatalf("RotateKey: %v", err)
	}

	// Records written after the rotation, under the new key. The chain now
	// spans two keys, which is the state every rotated install is in.
	signRealEvents(t, logPath, 2, "POST_ROTATE")

	// The restart.
	restarted, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector after restart: %v", err)
	}
	ok, issues, err := restarted.VerifyLogIntegrity()
	if err != nil {
		t.Fatalf("VerifyLogIntegrity: %v", err)
	}
	if !ok {
		t.Fatalf("a chain spanning one legitimate key rotation reported %d issue(s) after restart; rotation is being reported as tampering:\n  %s",
			len(issues), strings.Join(issues, "\n  "))
	}

	// The ring is key material and must not be world-readable.
	ringPath := filepath.Join(dir, RetiredAuditKeysFileName)
	if _, statErr := os.Stat(ringPath); statErr != nil {
		t.Fatalf("rotation did not persist a retired key ring at %s: %v", ringPath, statErr)
	}
	assertOwnerOnly(t, ringPath, "the retired audit key ring")
}

// TestAuditChainStillFailsOnAnEditedEntryAfterRotation is the other half of
// P0-28, and without it the first test is satisfied by deleting the check.
//
// Same rotated, restarted chain -- so the key ring is in play and the pass
// above is live -- with one entry's bytes changed the way an attacker rewriting
// history would change them. The ring must not rescue it: a retired key
// verifies the entries that were signed with it, and an edited entry was signed
// with nothing.
func TestAuditChainStillFailsOnAnEditedEntryAfterRotation(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	chainPath := filepath.Join(dir, "audit_chain.json")
	seedFileBackedAuditKey(t, dir)

	signRealEvents(t, logPath, 3, "PRE_ROTATE")

	rotator, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector before rotation: %v", err)
	}
	if _, err := rotator.RotateKey(false); err != nil {
		t.Fatalf("RotateKey: %v", err)
	}
	signRealEvents(t, logPath, 2, "POST_ROTATE")

	// Confirm the baseline is clean, so a failure below is the edit and not
	// the rotation.
	clean, issues, err := mustVerify(t, logPath)
	if err != nil {
		t.Fatalf("baseline VerifyLogIntegrity: %v", err)
	}
	if !clean {
		t.Fatalf("baseline chain was not clean before the edit: %v", issues)
	}

	// Edit a pre-rotation entry -- the ones the ring now vouches for, which is
	// where a relaxation of the check would hide.
	raw, err := os.ReadFile(chainPath)
	if err != nil {
		t.Fatalf("reading %s: %v", chainPath, err)
	}
	var chain []LogChainEntry
	if err := json.Unmarshal(raw, &chain); err != nil {
		t.Fatalf("decoding %s: %v", chainPath, err)
	}
	if len(chain) < 4 {
		t.Fatalf("expected at least 4 chain entries, got %d", len(chain))
	}
	chain[1].EventHash = strings.Repeat("0", len(chain[1].EventHash))
	edited, err := json.MarshalIndent(chain, "", "  ")
	if err != nil {
		t.Fatalf("re-encoding the chain: %v", err)
	}
	if err := os.WriteFile(chainPath, edited, 0600); err != nil {
		t.Fatalf("writing the edited chain: %v", err)
	}

	ok, issues, err := mustVerify(t, logPath)
	if err != nil {
		t.Fatalf("VerifyLogIntegrity after the edit: %v", err)
	}
	if ok {
		t.Fatal("an audit chain entry whose EventHash was overwritten verified clean; the key ring is being used to excuse a bad hash rather than to identify the key that signed it")
	}
	if !containsSubstring(issues, "Entry 1 has invalid chain hash") {
		t.Errorf("the edited entry was not the one reported. issues:\n  %s", strings.Join(issues, "\n  "))
	}
}

// TestAuditKeyRotationRefusesWhenTheOutgoingKeyCannotBeRetained pins the
// fail-closed ordering.
//
// Retention has to happen before the key changes. If a rotation can complete
// while failing to write down the key it just stopped using, then the very
// first rotation on a machine with a read-only state directory silently
// destroys the ability to verify everything already in the chain -- P0-28
// again, permanently, with no way back.
func TestAuditKeyRotationRefusesWhenTheOutgoingKeyCannotBeRetained(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	seedFileBackedAuditKey(t, dir)

	signRealEvents(t, logPath, 2, "PRE_ROTATE")

	pr, err := NewAuditProtector(logPath)
	if err != nil {
		t.Fatalf("NewAuditProtector: %v", err)
	}
	before, err := os.ReadFile(filepath.Join(dir, HMACKeyFileName))
	if err != nil {
		t.Fatalf("reading the key file: %v", err)
	}

	// A directory where the ring file must live makes the ring unwritable
	// without touching anything else, and works the same on Windows and Unix
	// (a chmod-based block does not).
	ringPath := filepath.Join(dir, RetiredAuditKeysFileName)
	if err := os.Mkdir(ringPath, 0700); err != nil {
		t.Fatalf("blocking the ring path: %v", err)
	}

	if _, err := pr.RotateKey(false); err == nil {
		t.Fatal("RotateKey succeeded even though the outgoing key could not be retained; the chain signed under that key is now unverifiable forever")
	}

	after, err := os.ReadFile(filepath.Join(dir, HMACKeyFileName))
	if err != nil {
		t.Fatalf("reading the key file after the refused rotation: %v", err)
	}
	if string(before) != string(after) {
		t.Error("the refused rotation still replaced the key file on disk; retention must happen before the key changes, not after")
	}
}

// TestAuditKeyLoadFailsClosedOnACorruptRetiredRing covers the read side.
//
// An unreadable ring is not a missing ring. Skipping past it would start the
// process with one key and report every pre-rotation entry as tampered, which
// is the original defect wearing a different hat -- so it is a hard failure at
// load, before anything signs.
func TestAuditKeyLoadFailsClosedOnACorruptRetiredRing(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "audit.log")
	seedFileBackedAuditKey(t, dir)

	if err := os.WriteFile(filepath.Join(dir, RetiredAuditKeysFileName), []byte("{not json"), 0600); err != nil {
		t.Fatalf("seeding a corrupt ring: %v", err)
	}

	if _, err := NewAuditProtector(logPath); err == nil {
		t.Fatal("NewAuditProtector started with an unreadable retired key ring; it would report every pre-rotation chain entry as tampered")
	}
}

// mustVerify constructs a fresh protector over the log -- a restart -- and
// verifies. Fresh every time on purpose: verifying through the same instance
// that did the signing proves nothing about what is on disk.
func mustVerify(t *testing.T, logPath string) (bool, []string, error) {
	t.Helper()
	pr, err := NewAuditProtector(logPath)
	if err != nil {
		return false, nil, err
	}
	return pr.VerifyLogIntegrity()
}

// containsSubstring reports whether any issue contains needle.
func containsSubstring(issues []string, needle string) bool {
	for _, s := range issues {
		if strings.Contains(s, needle) {
			return true
		}
	}
	return false
}
