// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// TestLockoutStateIsOwnerOnlyAfterAWrite is the regression for P0-19.
//
// ~/.rigrun/lockout_state.json was 0644. It records which accounts are locked
// and how close every other account is to locking, next to the HMAC key that
// signs it -- and the file is not merely readable but writable, so another
// principal on the host can clear their own lockout between attempts and
// brute-force freely. That is the attack AC-7 exists to stop, defeated by the
// file the control persists itself in.
//
// The 0600 passed to the write was never enough: os.CreateTemp then Chmod
// applies mode bits that Windows does not use for access control at all, and
// the rename carried the parent directory's inherited DACL onto the published
// file. This drives NewLockoutManager and RecordAttempt, the real entry points.
func TestLockoutStateIsOwnerOnlyAfterAWrite(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, LockoutStateFile)

	// A state file left behind by an earlier run, group/other-readable. Its
	// contents do not verify, which is correct: the manager enters paranoid
	// mode and rewrites it. What matters is the permissions it publishes.
	if err := os.WriteFile(statePath, []byte("stale, unsigned, and world readable"), 0644); err != nil {
		t.Fatalf("seeding the state file: %v", err)
	}
	if err := os.Chmod(statePath, 0644); err != nil {
		t.Fatalf("loosening the state file: %v", err)
	}

	lm := NewLockoutManager(WithPersistPath(statePath))
	if lm.persistPath != statePath {
		t.Fatalf("manager is persisting to %q, not the path under test", lm.persistPath)
	}

	// A failed attempt is what actually writes the file.
	_ = lm.RecordAttempt("p0-19-user", false)

	if _, err := os.Stat(statePath); err != nil {
		t.Fatalf("RecordAttempt did not write the state file: %v", err)
	}
	assertOwnerOnly(t, statePath, "the lockout state file")

	// The HMAC key that signs the state sits next to it and is worth more: a
	// principal who can read it can forge a state file claiming their own
	// account is clean, and the integrity check will bless it.
	assertOwnerOnly(t, statePath+".key", "the lockout integrity key file")

	// No staging file may be left behind holding the same contents.
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("reading the state directory: %v", err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Errorf("atomicWriteFile left a staging file behind: %s", e.Name())
		}
	}
}

// TestLockoutTightensPreExistingStateAndKeyAtStartup covers the half of P0-19
// that a Unix run can see.
//
// The write path was already producing 0600 on Unix, because os.CreateTemp
// creates the staging file at 0600 and the rename carries that forward -- the
// state file's exposure on the development machine was a Windows DACL problem,
// where the same rename carries the parent directory's INHERITED DACL instead.
// The load path was wrong on both platforms and in the same way: a state file
// and an integrity key left behind by an earlier run were read and used exactly
// as found, so on a host where nobody ever fails a login they stayed open
// forever. Nothing on the write path can fix that, because nothing writes.
//
// This drives NewLockoutManager alone -- no RecordAttempt -- so only the
// startup path is under test.
func TestLockoutTightensPreExistingStateAndKeyAtStartup(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, LockoutStateFile)
	keyPath := statePath + ".key"

	// Seed both the way an earlier run under umask 022 left them. The state
	// contents do not have to verify; the permissions are the subject.
	seedOpenFile(t, statePath, "stale state from an earlier run")
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i)
	}
	if err := os.WriteFile(keyPath, key, 0644); err != nil {
		t.Fatalf("seeding the integrity key: %v", err)
	}
	if err := os.Chmod(keyPath, 0644); err != nil {
		t.Fatalf("loosening the integrity key: %v", err)
	}

	lm := NewLockoutManager(WithPersistPath(statePath))
	if lm.persistPath == "" {
		t.Fatal("the manager disabled persistence for files it could have tightened")
	}

	assertOwnerOnly(t, statePath, "a pre-existing lockout state file, at startup")
	assertOwnerOnly(t, keyPath, "a pre-existing lockout integrity key, at startup")
}

// TestLockoutSaveFailsClosedWhenStateCannotBeSecured is the fail-closed half.
// Persisting AC-7 state that another principal can rewrite while reporting
// success is worse than not persisting it: the control reads as enforced.
//
// Unix only. The failure is provoked with a directory mode, which is not how
// NTFS permission failures present, and which root bypasses.
func TestLockoutSaveFailsClosedWhenStateCannotBeSecured(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("directory mode is not the access control on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("running as root; root bypasses the directory mode this test relies on")
	}

	dir := t.TempDir()
	// Point the manager at a path that can be written but can never be proven
	// owner-only: a directory. os.Chmod succeeds on it, the read back does not
	// certify it, so SecureFile must refuse and SaveState must surface that.
	statePath := filepath.Join(dir, "state-as-a-directory")
	if err := os.MkdirAll(statePath, 0755); err != nil {
		t.Fatalf("making the decoy: %v", err)
	}

	lm := NewLockoutManager(WithPersistPath(statePath))
	if err := lm.SaveState(); err == nil {
		t.Error("SaveState reported success for lockout state it cannot make owner-only")
	}
}

// TestLockoutStartsAgainstARealInstallStateFile guards the direction that
// breaks a machine rather than a control. lockout_state.json is HMAC-protected
// rather than plain JSON, so a real one is the only faithful input. Point
// RIGRUN_P0SEC_REAL_ARTIFACTS at a directory holding COPIES of
// ~/.rigrun/lockout_state.json and lockout_state.json.key.
func TestLockoutStartsAgainstARealInstallStateFile(t *testing.T) {
	src := os.Getenv(RealArtifactsEnvVar)
	if src == "" {
		t.Skipf("set %s to a directory of copied ~/.rigrun artifacts to run this", RealArtifactsEnvVar)
	}
	state, err := os.ReadFile(filepath.Join(src, LockoutStateFile))
	if err != nil {
		t.Skipf("no %s in %s: %v", LockoutStateFile, src, err)
	}

	dir := t.TempDir()
	statePath := filepath.Join(dir, LockoutStateFile)
	if err := os.WriteFile(statePath, state, 0644); err != nil {
		t.Fatalf("copying the state file: %v", err)
	}
	if err := os.Chmod(statePath, 0644); err != nil {
		t.Fatalf("loosening the copy: %v", err)
	}
	if key, err := os.ReadFile(filepath.Join(src, LockoutStateFile+".key")); err == nil {
		if err := os.WriteFile(statePath+".key", key, 0644); err != nil {
			t.Fatalf("copying the integrity key: %v", err)
		}
		if err := os.Chmod(statePath+".key", 0644); err != nil {
			t.Fatalf("loosening the copied key: %v", err)
		}
	}

	lm := NewLockoutManager(WithPersistPath(statePath))
	if lm == nil {
		t.Fatal("NewLockoutManager returned nil against a real install's state file")
	}
	if lm.persistPath == "" {
		t.Fatal("the manager disabled persistence against a real install's state file; it should have tightened the files and carried on")
	}

	// The real signal: a real login can still be recorded, and the files it
	// writes come out owner-only.
	_ = lm.RecordAttempt("p0-19-real-install", false)
	assertOwnerOnly(t, statePath, "the copied real lockout state file")
	assertOwnerOnly(t, statePath+".key", "the copied real lockout integrity key")
}

// TestLockoutDefaultPathIsHermeticUnderTest is the regression for P1-21.
//
// NewLockoutManager defaulted to ~/.rigrun/lockout_state.json with no test
// awareness, so every `go test` run that reached the global manager wrote real
// failed-attempt counters into the developer's own state file. The authapi
// suite logs in with fixed usernames, so the counters accumulated across runs
// until the third one tripped the AC-7 threshold and TestLogin_InvalidCredentials
// began asserting 401 against a 429. The same write could lock out a real
// account, and the state it left behind then governed the next real login.
//
// This drives NewLockoutManager with no options -- the shape
// GlobalLockoutManager uses -- rather than the path helper.
func TestLockoutDefaultPathIsHermeticUnderTest(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home directory to compare against")
	}
	realState := filepath.Join(home, ".rigrun", LockoutStateFile)

	lm := NewLockoutManager()
	if lm.persistPath == "" {
		t.Fatal("the default manager has no persist path at all, so it is not exercising persistence")
	}
	if lm.persistPath == realState {
		t.Fatalf("a default LockoutManager built under `go test` persists to the real %s; test runs will corrupt it and lock out real accounts", realState)
	}

	// It must still persist somewhere, or the AC-7 persistence paths go
	// untested everywhere and the hermetic default hides real bugs.
	if err := lm.RecordAttempt("p1-21-user", false); err != nil {
		t.Fatalf("RecordAttempt on the default manager: %v", err)
	}
	if _, err := os.Stat(lm.persistPath); err != nil {
		t.Fatalf("the hermetic default did not actually persist to %s: %v", lm.persistPath, err)
	}
	assertOwnerOnly(t, lm.persistPath, "the hermetic default state file")
}

// TestLockoutStateDirEnvVarWins pins the production escape hatch. Containers
// and read-only homes need the state somewhere else, and a test that wants to
// exercise persistence at a known path needs the same lever.
func TestLockoutStateDirEnvVarWins(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(LockoutStateDirEnvVar, dir)

	lm := NewLockoutManager()
	want := filepath.Join(dir, LockoutStateFile)
	if lm.persistPath != want {
		t.Fatalf("%s was ignored: persisting to %q, want %q", LockoutStateDirEnvVar, lm.persistPath, want)
	}
}
