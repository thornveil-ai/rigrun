// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// homeperm.go - owner-only enforcement for the RigRun home and the secrets in
// it.
//
// ~/.rigrun holds every long-lived secret the product has: the master key that
// unseals the chat history, the HMAC keys that make RBAC assignments, integrity
// baselines, login history, and the audit chain tamper-evident, and the local
// account file. Each of those was written with a 0600 argument, and each of
// them was wrong on disk anyway, for two reasons that are worth stating because
// they keep recurring:
//
//   - os.WriteFile / os.OpenFile apply their mode ONLY when the file is created
//     and only after the umask. A key first written by a umask-022 process is
//     0644 and stays 0644 forever, because every later write to the existing
//     path silently ignores the mode.
//   - On Windows the mode argument is nearly meaningless -- Go maps it to the
//     read-only attribute -- and the real access control, the NTFS DACL, is
//     simply inherited from the parent directory.
//
// The second bullet is why the directory is the root cause rather than one more
// item on the list. Every inherited DACL under ~/.rigrun is inherited from
// ~/.rigrun. Hardening the seven secrets known today and leaving the container
// inheriting means the eighth secret someone adds next month is born wrong, and
// nothing in the codebase would notice.
//
// So the fix is stated in that order: secure the DIRECTORY first, which makes
// future files owner-only by default (inheritable protected DACL on Windows,
// 0700 -- no traversal for anyone else -- on Unix), and then secure each known
// secret so it is owner-only AND non-inheriting in its own right rather than
// only by grace of its parent.
//
// Everything here fails closed. A secret that cannot be made owner-only is
// reported to the caller, which is expected to refuse to proceed. There is no
// "warn and carry on" path: that is indistinguishable, from the outside, from
// the control working.
package security

import (
	"fmt"
	"os"
	"path/filepath"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
)

// RigrunHomeDir returns ~/.rigrun, the directory holding the product's secrets
// and state.
func RigrunHomeDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("cannot locate the home directory: %w", err)
	}
	return filepath.Join(home, ".rigrun"), nil
}

// SecureStateDir creates dir if needed and makes it owner-only, proving the
// result by reading it back.
//
// This is the call that replaces a bare os.MkdirAll(dir, 0700). MkdirAll's mode
// applies only when the directory is created, so against a directory that
// already exists at 0755 -- which is what ~/.rigrun/chat actually was -- it
// returns nil having changed nothing, and the caller believes it asked for
// 0700 and got it.
func SecureStateDir(dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return fmt.Errorf("cannot create %s: %w", dir, err)
	}
	if err := auditfile.SecureDir(dir); err != nil {
		return fmt.Errorf("%s cannot be made owner-only: %w", dir, err)
	}
	return nil
}

// SecureKeyFile hardens a secret at rest AND the directory holding it.
//
// Both halves, in that order, on purpose. Securing the file alone leaves a
// container another principal can list, replace files in, or delete from;
// securing the directory alone leaves a file whose own DACL is inherited, so it
// widens the moment anything above it does. The directory pass also means the
// call is prospective: the sibling secret nobody has written yet lands
// owner-only because the container it is created in says so.
//
// The file must already exist. Callers harden immediately after the write that
// creates it, not before.
func SecureKeyFile(path string) error {
	if err := SecureStateDir(filepath.Dir(path)); err != nil {
		return err
	}
	if err := auditfile.SecureFile(path); err != nil {
		return fmt.Errorf("secret %s cannot be made owner-only: %w", path, err)
	}
	return nil
}

// RigrunSecretNames lists the secrets that live directly in ~/.rigrun, relative
// to it.
//
// This exists for the startup sweep and for the tests that assert the sweep is
// complete. It is deliberately a list of names rather than a glob: a glob over
// ~/.rigrun would sweep in the user's config and cache too, and quietly
// changing the permissions on files this package does not own is a different
// and worse behaviour than fixing the ones it does.
// Each entry is spelled from the constant or literal that produces it, not from
// memory: an entry that never matches a real filename is a sweep that silently
// does nothing, which reads exactly like a sweep that found nothing wrong.
var RigrunSecretNames = []string{
	"master.key",                            // encrypt.go DefaultKeyPath
	"master.key.salt",                       // encrypt.go InitializeWithPassword
	".rbac_hmac_key",                        // rbac.go rbacHMACKeyPath
	BaselineKeyFile,                         // integrity.go, ".baseline_key"
	"mfa.key",                               // mfa_store.go DefaultMFAStore
	"session_hmac.key",                      // internal/auth session_store.go
	LoginHistoryFile + ".key",               // previous_logon.go, "login_history.json.key"
	HMACKeyFileName,                         // audit_hmac_key.go, ".audit_hmac_key"
	RetiredAuditKeysFileName,                // audit_key_ring.go, ".audit_retired_keys.json"
	LockoutStateFile + ".key",               // lockout.go, "lockout_state.json.key"
	filepath.Join("auth", "users.json"),     // cmd/serve persistable user store
	filepath.Join("auth", "user_store.key"), // internal/auth user_store.go
	filepath.Join("auth", "consent.key"),    // internal/cli consent.go

	// P0-27. The three below held live credentials on the development machine
	// and the sweep had never touched any of them, because the list was
	// assembled from the files that call themselves keys.
	//
	// That is the wrong membership test. What decides whether a file belongs
	// here is whether reading it gets you in, not whether its name ends in
	// ".key" -- and the worst of the three is the one that looks least like a
	// secret. local-credential.json is a JSON document with a "note" field
	// explaining itself in prose, and it carries the plaintext password of the
	// local-owner ADMIN account the desktop app signs in with. Any other
	// account on the box could read it out of a 0644 file and log in as the
	// owner. apikeys.json holds the API key records for programmatic access,
	// and apikey_store.key is the key that seals them.
	//
	// Spelled as literals rather than imported constants on purpose:
	// internal/server/localowner and internal/auth both import this package, so
	// referencing their constants would be an import cycle. The names are
	// copied from the expressions that produce them (localowner.Path,
	// cmd/serve/main.go's apiKeyStorePath, internal/auth apikeys.go
	// storeKeyPath), and TestEverySweptSecretNameIsOneSomethingActuallyWrites
	// fails if a name here stops matching a real writer.
	"local-credential.json",                   // internal/server/localowner localowner.go Path()
	filepath.Join("auth", "apikeys.json"),     // cmd/serve/main.go apiKeyStorePath
	filepath.Join("auth", "apikey_store.key"), // internal/auth apikeys.go storeKeyPath
}

// HardenStateDir makes a RigRun state directory owner-only and non-inheriting,
// then does the same for every known secret inside it that exists.
//
// Pointed at ~/.rigrun -- which is what the audit logger does on every start,
// because that is where the audit log lives -- this is the whole-home sweep.
// Pointed anywhere else it degrades to securing just the directory, because
// none of the named secrets are there.
//
// It is the retroactive half. SecureKeyFile at each write site fixes secrets as
// they are created or rewritten, but a machine that has been running for months
// already has all of them on disk at whatever mode the umask handed out the
// first time, and several are only rewritten on rotation -- which may be never.
// Grandfathering those in would leave the control permanently unenforceable for
// anyone who has ever run the server, which is the same mistake as declaring an
// audit log fixed while its rotations stay world-readable.
//
// Absent files are not an error: a fresh install has almost none of these, and
// each write site hardens its own file on creation.
//
// Fails closed, and names the specific artifact it could not protect. If this
// returns an error the correct response is to stop, not to continue with
// secrets other local accounts can read.
func HardenStateDir(rigrunHome string) error {
	if err := SecureStateDir(rigrunHome); err != nil {
		return err
	}

	for _, name := range RigrunSecretNames {
		path := filepath.Join(rigrunHome, name)
		if _, err := os.Stat(path); err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return fmt.Errorf("cannot inspect secret %s: %w", path, err)
		}
		if err := SecureKeyFile(path); err != nil {
			return err
		}
	}
	return nil
}
