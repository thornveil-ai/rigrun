// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package localowner

import (
	"os"
	"path/filepath"
	"testing"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// P1-30. local-credential.json must be owner-only the moment it is written.
//
// The file holds a plaintext password for an ADMIN account on the local
// server, so anyone who can read it can read every conversation. write() did
// call auditfile.SecureFile on the file itself, which is the harder half; what
// it did not do is secure the directory the file lives in.
//
// That gap is not cosmetic on Windows. A file's DACL is inherited from its
// parent unless something protects it, and it is the parent that decides who
// may list, replace or delete the entries inside. A protected file inside a
// group-writable directory can simply be deleted and re-created by another
// local account, and the next Ensure() would happily write a fresh password
// into a file that account controls.
//
// Nor was the startup sweep a backstop: security.RigrunSecretNames -- the list
// HardenStateDir walks -- does not contain "local-credential.json" at all, so
// on the current code nothing hardens the container, ever.

// hostileHome is the state a real machine is in: a ~/.rigrun that already
// exists at open permissions, created by an older build. os.MkdirAll against an
// existing directory returns nil having changed nothing, so nothing downstream
// tightens it by accident.
func hostileHome(t *testing.T) string {
	t.Helper()

	home := filepath.Join(t.TempDir(), ".rigrun")
	if err := os.MkdirAll(home, 0777); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.Chmod(home, 0777); err != nil {
		t.Fatalf("Chmod: %v", err)
	}
	return home
}

// TestEnsureHardensCredentialAndItsDirectoryOnFirstWrite is the ledger item:
// look at the file the instant Ensure returns, with no sweep in between.
func TestEnsureHardensCredentialAndItsDirectoryOnFirstWrite(t *testing.T) {
	home := hostileHome(t)

	cred, err := Ensure(home)
	if err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	if cred.Password == "" {
		t.Fatalf("Ensure returned a credential with no password")
	}

	path := Path(home)
	if err := auditfile.VerifyFileSecurity(path); err != nil {
		t.Fatalf("the desktop auto-login password is not owner-only immediately after being written: %v", err)
	}
	if err := auditfile.VerifyDirSecurity(home); err != nil {
		t.Fatalf("the directory holding the auto-login password is not owner-only, so another local account can replace the file: %v", err)
	}
}

// TestEnsureHardensOnTheHappyPathToo covers the second call.
//
// Ensure returns early when the file already parses, and that early return is
// the path a running install takes on every single start after the first. It
// re-asserts the file; it must re-assert the container as well, or a directory
// widened after installation stays widened for the life of the machine.
func TestEnsureHardensOnTheHappyPathToo(t *testing.T) {
	home := hostileHome(t)

	if _, err := Ensure(home); err != nil {
		t.Fatalf("first Ensure: %v", err)
	}

	// Something widens the container after the fact: a restore from backup, an
	// installer, or a user running icacls. The next start must fix it.
	if err := os.Chmod(home, 0777); err != nil {
		t.Fatalf("Chmod: %v", err)
	}

	if _, err := Ensure(home); err != nil {
		t.Fatalf("second Ensure: %v", err)
	}

	if err := auditfile.VerifyFileSecurity(Path(home)); err != nil {
		t.Fatalf("credential not owner-only after the second Ensure: %v", err)
	}
	if err := auditfile.VerifyDirSecurity(home); err != nil {
		t.Fatalf("the credential directory was left wide open by the happy path: %v", err)
	}
}
