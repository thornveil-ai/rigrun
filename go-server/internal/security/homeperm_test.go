// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// assertOwnerOnlyDir is assertOwnerOnly (audit_fileperm_test.go) for a
// container, and it is stated twice for the same reason.
//
// The mode assertion is the literal requirement and is the half that carries
// weight on Linux. It is INERT on Windows, where os.Stat synthesises 0777 for a
// directory no matter what the NTFS ACL says, so it is skipped there rather
// than allowed to pass vacuously. VerifyDirSecurity is the half that holds on
// both: mode on Unix, DACL on Windows -- protected against inheritance, no
// principal outside owner/SYSTEM/Administrators, and at least one inheritable
// grant so files created here later are owner-only without anyone hardening
// them.
func assertOwnerOnlyDir(t *testing.T, path, what string) {
	t.Helper()

	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat %s: %v", what, err)
		}
		if perm := info.Mode().Perm(); perm != 0700 {
			t.Errorf("%s is mode %04o on disk, want 0700", what, perm)
		}
	}

	if err := auditfile.VerifyDirSecurity(path); err != nil {
		t.Errorf("%s is not owner-only: %v", what, err)
	}
}

// seedLooseSecret writes a secret the way a umask-022 process does: readable by
// every account on the machine. This is the state all seven key files under
// ~/.rigrun were actually found in on the development machine.
func seedLooseSecret(t *testing.T, path string, size int) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatalf("seeding directory for %s: %v", path, err)
	}
	// The parent's mode is masked by the umask too, and a strict umask would
	// hand the test a 0700 directory and make the tightening unobservable.
	if err := os.Chmod(filepath.Dir(path), 0755); err != nil {
		t.Fatalf("loosening directory for %s: %v", path, err)
	}

	body := make([]byte, size)
	for i := range body {
		body[i] = byte(i % 251)
	}
	if err := os.WriteFile(path, body, 0644); err != nil {
		t.Fatalf("seeding %s: %v", path, err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatalf("loosening %s: %v", path, err)
	}
}

// seedRealisticRigrunHome builds a copy of what a machine that has been running
// this server for months actually has: a 0755 ~/.rigrun holding every key file,
// each one group- and other-readable.
//
// It returns the home root (the parent of .rigrun) and the .rigrun path.
func seedRealisticRigrunHome(t *testing.T) (string, string) {
	t.Helper()

	// Not t.TempDir: the process-global audit logger opens
	// $HOME/.rigrun/audit.log on first use and holds the handle for the life of
	// the process, and on Windows t.TempDir's cleanup fails the test when it
	// cannot delete an open file. A leaked temp directory is not a test result.
	home, err := os.MkdirTemp("", "rigrun-homeperm-")
	if err != nil {
		t.Fatalf("temp home: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(home) })

	rigrun := filepath.Join(home, ".rigrun")
	if err := os.MkdirAll(rigrun, 0755); err != nil {
		t.Fatalf("seeding %s: %v", rigrun, err)
	}
	if err := os.Chmod(rigrun, 0755); err != nil {
		t.Fatalf("loosening %s: %v", rigrun, err)
	}

	for _, name := range RigrunSecretNames {
		seedLooseSecret(t, filepath.Join(rigrun, name), 32)
	}

	return home, rigrun
}

// TestStartupHardensEveryKeyFileUnderTheRigrunHome is the regression for P0-21.
//
// Every one of these files was written with a 0600 argument and every one of
// them was wrong on disk anyway: os.WriteFile applies its mode only when the
// file is created and only after the umask, and on Windows the mode never
// touches the DACL, which is simply inherited from ~/.rigrun. That inheritance
// is the root cause -- fix the seven files known today and the eighth one
// somebody adds next month is born wrong again -- so the directory is hardened
// first and the files second.
//
// This drives the REAL entry point: NewAuditLogger, which is the first thing
// cmd/serve/main.go constructs (main.go:100) and whose directory IS ~/.rigrun.
// It is not a call to the permission helper.
//
// What each of these keys buys an attacker who can read it, since "key file" is
// easy to skim past: master.key unseals the entire chat history; .rbac_hmac_key
// lets a forged rbac_roles.json granting admin pass its own integrity check;
// .baseline_key re-signs an integrity baseline that blesses tampered binaries;
// mfa.key decrypts the TOTP seeds, so the second factor stops being one;
// session_hmac.key mints a signed session for any user ID; users.json holds
// every password hash; login_history.json.key rewrites the "last logon" record
// the user would otherwise use to notice their account was used without them.
func TestStartupHardensEveryKeyFileUnderTheRigrunHome(t *testing.T) {
	// NOT parallel: this redirects HOME and the audit HMAC key env var.
	cleanup := setupTestHMACKey(t)
	defer cleanup()

	home, rigrun := seedRealisticRigrunHome(t)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	logger, err := NewAuditLogger(filepath.Join(rigrun, "audit.log"))
	if err != nil {
		t.Fatalf("NewAuditLogger against a realistic ~/.rigrun: %v", err)
	}
	defer logger.Close()

	assertOwnerOnlyDir(t, rigrun, "the ~/.rigrun home directory")
	assertOwnerOnlyDir(t, filepath.Join(rigrun, "auth"), "the ~/.rigrun/auth directory")

	for _, name := range RigrunSecretNames {
		assertOwnerOnly(t, filepath.Join(rigrun, name), "~/.rigrun/"+filepath.ToSlash(name))
	}
}

// TestNewMasterKeyIsOwnerOnlyWhenWritten covers the creation site rather than
// the startup sweep, for the file whose exposure is worst.
//
// master.key is the at-rest key for 1,555 conversations. The store is driven
// through NewKeyStore() -- the real platform keystore, DPAPI on Windows and a
// plain file on Unix -- with a pre-existing loose master.key in place, because
// that is the case the 0600 argument silently fails to handle: OpenFile and
// WriteFile ignore the mode entirely when the path already exists, so a key
// first created at 0644 stays 0644 through every subsequent rewrite.
//
// It also asserts the key is still LOADABLE afterwards. Hardening that made the
// master key unreadable would not be a security fix, it would be the loss of
// every conversation on the machine.
func TestNewMasterKeyIsOwnerOnlyWhenWritten(t *testing.T) {
	home, rigrun := seedRealisticRigrunHome(t)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	keyPath := filepath.Join(rigrun, "master.key")

	store, err := NewKeyStore()
	if err != nil {
		t.Fatalf("NewKeyStore: %v", err)
	}
	key, err := GenerateMasterKey()
	if err != nil {
		t.Fatalf("GenerateMasterKey: %v", err)
	}
	if err := store.Store(key); err != nil {
		t.Fatalf("KeyStore.Store over a pre-existing 0644 master.key: %v", err)
	}

	assertOwnerOnlyDir(t, rigrun, "the ~/.rigrun home directory after storing the master key")
	assertOwnerOnly(t, keyPath, "~/.rigrun/master.key")

	// Data-loss guard: the hardening must not have made the key unreadable.
	got, err := store.Retrieve()
	if err != nil {
		t.Fatalf("master.key is no longer loadable after hardening -- that is data loss, not a fix: %v", err)
	}
	if len(got) != len(key) {
		t.Fatalf("retrieved master key is %d bytes, stored %d", len(got), len(key))
	}
	for i := range key {
		if got[i] != key[i] {
			t.Fatal("retrieved master key does not match the stored one")
		}
	}
}

// TestNewRBACHMACKeyIsOwnerOnlyWhenGenerated covers the second creation site
// P0-21 calls out as worth doing first.
//
// .rbac_hmac_key is generated on first use, and a freshly created file under a
// umask of 022 lands at 0600 on Linux without anybody hardening it -- which is
// exactly the trap that makes a naive version of this test pass against broken
// code. So the assertion that carries on Linux here is the CONTAINER: the key
// is generated into a ~/.rigrun seeded at 0755, and a 0755 directory means any
// account can traverse in and replace the key regardless of the key's own mode.
// On Windows the file assertion carries instead, because a newly created file
// there inherits the directory's DACL and is not protected against it.
func TestNewRBACHMACKeyIsOwnerOnlyWhenGenerated(t *testing.T) {
	home, rigrun := seedRealisticRigrunHome(t)

	// Force the process-global audit logger to initialise BEFORE HOME is
	// redirected, and this is load-bearing rather than tidiness.
	//
	// NewRBACManager reads GlobalAuditLogger() while building its struct, and
	// that getter lazily constructs a logger at $HOME/.rigrun/audit.log -- which
	// runs the startup sweep and hardens the seeded home as a side effect. With
	// that happening inside the test, the assertions below passed even with the
	// RBAC hardening removed: the sweep had already done the work, and the test
	// certified broken code. Pinning the global logger to the package's own test
	// home first leaves the RBAC key generation path as the only thing that can
	// harden the directory it writes into.
	_ = GlobalAuditLogger()

	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	keyPath := filepath.Join(rigrun, ".rbac_hmac_key")
	// Generation path, not the load path: remove the seeded key so the manager
	// mints a new one through the code that writes it.
	if err := os.Remove(keyPath); err != nil {
		t.Fatalf("removing seeded key: %v", err)
	}
	// Restore the loose container the seeded write left behind.
	if err := os.Chmod(rigrun, 0755); err != nil {
		t.Fatalf("loosening %s: %v", rigrun, err)
	}

	mgr, err := NewRBACManager(WithRBACStoragePath(filepath.Join(rigrun, "rbac_roles.json")))
	if err != nil {
		t.Fatalf("NewRBACManager: %v", err)
	}
	defer mgr.Close()

	if _, err := os.Stat(keyPath); err != nil {
		t.Fatalf("NewRBACManager did not generate %s: %v", keyPath, err)
	}

	assertOwnerOnlyDir(t, rigrun, "the ~/.rigrun home directory after generating the RBAC HMAC key")
	assertOwnerOnly(t, keyPath, "~/.rigrun/.rbac_hmac_key")
}

// TestFutureSecretsInheritOwnerOnlyFromTheHardenedHome is the claim that makes
// fixing the directory worth more than fixing seven files.
//
// The point of hardening the container is that it is PROSPECTIVE: a secret
// written next month by code that never heard of this package should be
// owner-only because of where it lives. This writes a file nobody hardened,
// with a deliberately sloppy 0666, into an already-hardened ~/.rigrun and
// checks who can read it.
//
// The two platforms prove it differently, so both are asserted rather than one
// being skipped: on Unix the file itself really is 0666 and the protection is
// the 0700 directory nobody can traverse; on Windows the file inherits the
// directory's protected owner-only DACL at creation, so its own ACL is already
// closed to everyone but owner, SYSTEM, and Administrators.
func TestFutureSecretsInheritOwnerOnlyFromTheHardenedHome(t *testing.T) {
	home, rigrun := seedRealisticRigrunHome(t)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	if err := HardenStateDir(rigrun); err != nil {
		t.Fatalf("HardenStateDir: %v", err)
	}

	future := filepath.Join(rigrun, "some_future_subsystem.key")
	if err := os.WriteFile(future, []byte("nobody hardened me"), 0666); err != nil {
		t.Fatalf("writing the unhardened future secret: %v", err)
	}

	if runtime.GOOS == "windows" {
		// The child was stamped from the container's inheritable ACL, so it is
		// owner-only without anybody asking. It is NOT protected -- that is the
		// difference between inheriting the right answer and asserting it --
		// which is why the seven named secrets still get SecureFile of their
		// own. Any complaint OTHER than "inherited" means a principal we do not
		// allow can reach the file, and that is a real failure.
		err := auditfile.VerifyFileSecurity(future)
		if err == nil {
			t.Error("an inherited DACL passed the protected-DACL check; VerifyFileSecurity is not checking SE_DACL_PROTECTED")
		} else if !strings.Contains(err.Error(), "inherited") {
			t.Errorf("a file created in the hardened home is open to someone it should not be: %v", err)
		}
		return
	}

	info, err := os.Stat(future)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if perm := info.Mode().Perm(); perm&0077 == 0 {
		t.Fatalf("the probe file is %04o, so this test is not proving anything about the directory; it must be group/other-readable", perm)
	}
	// The container is the only thing standing between that 0666 file and every
	// account on the machine.
	assertOwnerOnlyDir(t, rigrun, "the hardened home protecting an unhardened file inside it")
}

// TestStartupFailsClosedWhenTheHomeCannotBeSecured is the fail-closed half.
//
// Tightening permissions is only half a control. If the container holding every
// secret cannot be made owner-only, the correct behaviour is to refuse to start
// and say which path it was, not to carry on and let a clean startup be read as
// success. There is deliberately no "warn and continue" path: from the outside
// that is indistinguishable from the control working.
//
// The unprotectable state used here is a regular file sitting where ~/.rigrun
// belongs, which is the one cause reachable without root on both platforms. A
// chmod or DACL write refused for any other reason takes the same return path.
func TestStartupFailsClosedWhenTheHomeCannotBeSecured(t *testing.T) {
	cleanup := setupTestHMACKey(t)
	defer cleanup()

	home, err := os.MkdirTemp("", "rigrun-failclosed-")
	if err != nil {
		t.Fatalf("temp home: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(home) })
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	rigrun := filepath.Join(home, ".rigrun")
	if err := os.WriteFile(rigrun, []byte("not a directory"), 0644); err != nil {
		t.Fatalf("planting a file where the RigRun home belongs: %v", err)
	}

	logger, err := NewAuditLogger(filepath.Join(rigrun, "audit.log"))
	if err == nil {
		logger.Close()
		t.Fatal("startup succeeded against a RigRun home it could not secure; the sweep is not failing closed")
	}
	if !strings.Contains(err.Error(), ".rigrun") {
		t.Errorf("the failure does not name the path that could not be secured: %v", err)
	}
}

// TestStartupFailsClosedOnASecretItCannotInspect covers the per-secret branch
// of the same rule: a secret that is PRESENT but cannot be evaluated stops the
// server rather than being quietly skipped. Absent secrets are skipped, because
// a fresh install has almost none of these and each write site hardens its own
// file on creation -- so "cannot stat" must not be collapsed into "not there".
//
// Unix only. The unprotectable state is a symlink loop, which is the cheapest
// way to make os.Stat fail with something that is not ErrNotExist; Windows maps
// most equivalents (including a file standing in for a parent directory) onto
// ErrNotExist, where skipping really is the right answer.
func TestStartupFailsClosedOnASecretItCannotInspect(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("cannot construct a non-ErrNotExist stat failure on Windows without elevation")
	}

	cleanup := setupTestHMACKey(t)
	defer cleanup()

	home, rigrun := seedRealisticRigrunHome(t)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	keyPath := filepath.Join(rigrun, "master.key")
	loop := filepath.Join(rigrun, "master.key.loop")
	if err := os.Remove(keyPath); err != nil {
		t.Fatalf("clearing the seeded key: %v", err)
	}
	if err := os.Symlink(loop, keyPath); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := os.Symlink(keyPath, loop); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	logger, err := NewAuditLogger(filepath.Join(rigrun, "audit.log"))
	if err == nil {
		logger.Close()
		t.Fatal("startup succeeded with a secret it could not even inspect; an unreadable secret was silently treated as absent")
	}
	if !strings.Contains(err.Error(), "master.key") {
		t.Errorf("the failure does not name the artifact it could not inspect: %v", err)
	}
}

// TestEverySweptSecretNameIsOneSomethingActuallyWrites guards a failure mode
// that is invisible from the outside: a name in RigrunSecretNames that no code
// path ever produces.
//
// The sweep skips absent files by design, so a misspelled entry does not error
// and does not warn. It just never matches, and a run that protected nothing
// reads exactly like a run that found nothing wrong. This caught a real one --
// "audit_hmac.key" where the constant is ".audit_hmac_key" -- which would have
// left the key that signs the audit chain out of the sweep entirely while the
// list looked complete.
//
// The check is a literal search of the module source for each base name. Names
// derived from an exported constant are already tied to their writer by the
// compiler; this covers the hand-typed ones.
func TestEverySweptSecretNameIsOneSomethingActuallyWrites(t *testing.T) {
	root, err := moduleRoot()
	if err != nil {
		t.Skipf("module root not reachable from the test working directory: %v", err)
	}

	// Some names are composed at runtime -- keyPath + ".salt", LoginHistoryFile +
	// ".key", persistPath + ".key" -- so the full string never appears in source
	// even though the writer and this list are the same expression. Match the
	// fragments instead of weakening the check for everything else.
	composed := map[string][]string{
		"master.key.salt":        {`"master.key"`, `".salt"`},
		"login_history.json.key": {`LoginHistoryFile+".key"`},
		"lockout_state.json.key": {`LockoutStateFile`, `persistPath + ".key"`},
	}

	for _, name := range RigrunSecretNames {
		base := filepath.Base(name)

		needles := []string{`"` + base + `"`}
		if frags, ok := composed[base]; ok {
			needles = frags
		}

		for _, needle := range needles {
			found, err := sourceContains(root, needle)
			if err != nil {
				t.Fatalf("scanning source for %s: %v", needle, err)
			}
			if !found {
				t.Errorf("RigrunSecretNames contains %q but no source file writes %s; the sweep silently matches nothing for this entry", name, needle)
			}
		}
	}
}

// moduleRoot walks up from the working directory to the directory holding
// go.mod.
func moduleRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", os.ErrNotExist
		}
		dir = parent
	}
}

// sourceContains reports whether any non-test .go file under root contains the
// given literal.
func sourceContains(root, needle string) (bool, error) {
	found := false
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || found {
			return nil
		}
		if d.IsDir() {
			if name := d.Name(); name == ".git" || name == "node_modules" || name == "vendor" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		// Skip the file that declares the list. Without this the scan is
		// self-satisfying: every name trivially "appears in source" because it
		// appears in RigrunSecretNames, and the guard passes for a name nothing
		// else writes -- which is the exact bug it exists to catch.
		if filepath.Base(path) == "homeperm.go" {
			return nil
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return nil
		}
		if strings.Contains(string(data), needle) {
			found = true
		}
		return nil
	})
	return found, err
}

// TestStartupClosesTheSecretsTheSweepUsedToMiss is the P0-27 regression.
//
// It names its three files as literals rather than ranging over
// RigrunSecretNames, and that is the whole point of it. The sweep test above
// ranges over the list, so it can only ever assert that the sweep covers what
// the sweep says it covers -- it passed, green, on a machine where the desktop
// app's admin password sat in a 0644 file, because the list did not mention it.
// A completeness check has to name the thing from outside the list or it is
// checking the list against itself.
//
// These three were the omissions found on the development machine:
//
//   - local-credential.json is the desktop auto-login credential. It holds the
//     PLAINTEXT password of local-owner, an admin account. Reading it is
//     logging in as the owner, from any other account on the box.
//   - auth/apikeys.json holds the API key records for programmatic access.
//   - auth/apikey_store.key is the key that seals that store.
//
// The entry point driven here is the real one: NewAuditLogger, the first thing
// cmd/serve/main.go constructs, whose directory is ~/.rigrun and whose startup
// sweep is HardenStateDir. Calling HardenStateDir directly would prove less --
// the defect was never that the helper misbehaved, it was that nothing ever
// handed it these names.
func TestStartupClosesTheSecretsTheSweepUsedToMiss(t *testing.T) {
	// NOT parallel: this redirects HOME and the audit HMAC key env var.
	cleanup := setupTestHMACKey(t)
	defer cleanup()

	home, rigrun := seedRealisticRigrunHome(t)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	// Seeded by literal name, independent of RigrunSecretNames, so reverting
	// the list leaves these files on disk wide open and the assertions below
	// fail instead of quietly testing nothing.
	missed := []string{
		"local-credential.json",
		filepath.Join("auth", "apikeys.json"),
		filepath.Join("auth", "apikey_store.key"),
	}
	for _, name := range missed {
		seedLooseSecret(t, filepath.Join(rigrun, name), 64)
	}

	logger, err := NewAuditLogger(filepath.Join(rigrun, "audit.log"))
	if err != nil {
		t.Fatalf("NewAuditLogger against a realistic ~/.rigrun: %v", err)
	}
	defer logger.Close()

	for _, name := range missed {
		assertOwnerOnly(t, filepath.Join(rigrun, name), "~/.rigrun/"+filepath.ToSlash(name))
	}
}
