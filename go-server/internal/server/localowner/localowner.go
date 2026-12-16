// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package localowner provisions the credential a desktop install uses to talk
// to its own server.
//
// The problem it solves: RigRun shipped with authentication off. DefaultAuthConfig
// is Enabled:false and nothing ever called WithAuth(true), so every install served
// an unauthenticated API — verified live, GET /api/v1/conversations returned real
// chat history to an anonymous caller. Turning authentication on is the fix, but a
// local-first desktop app that greets its owner with a login form for a server
// running on their own machine is a worse product, and "nothing is finished until
// configuration is easy" is a standing requirement here.
//
// So the server provisions its own owner on first run: a real account with a
// random 32-byte password, written to a file only that user can read. The desktop
// app reads it and logs in through the ordinary login endpoint. The user sees
// nothing.
//
// The deliberate choice is that this is a REAL ACCOUNT going through the REAL
// LOGIN, not a side-channel bearer token that bypasses authentication. A second
// credential path would be a second thing to get wrong, it would not produce a
// session, and it would leave the compliance surface reporting on machinery no
// request actually uses. Because it is a normal login, everything downstream —
// JWT verification, session idle timeout, refresh rotation, revocation, and MFA
// if the owner enrols — applies to it unchanged.
package localowner

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/google/uuid"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// Username is the account the desktop app logs in as.
const Username = "local-owner"

// Credential is what gets written to disk for the local client to read.
type Credential struct {
	// UserID is persisted, not minted per boot. UserStore lives in memory and is
	// repopulated on every start, so an account created with a fresh UUID each
	// time would own nothing it saved yesterday -- conversations are keyed to
	// UserID, so the owner would open the app to an empty history after a
	// restart.
	UserID   string `json:"user_id"`
	Username string `json:"username"`
	Password string `json:"password"`
	// Note explains the file to whoever opens it, because a file full of
	// secrets with no explanation invites someone to delete it or paste it
	// somewhere.
	Note string `json:"note"`
}

const credentialNote = "RigRun created this so the desktop app can sign in to the server on this machine. " +
	"Anyone who can read this file can read your conversations. Do not share it or copy it off this machine. " +
	"Delete it and restart RigRun to issue a new one."

// Path returns the credential's location inside the RigRun home directory.
func Path(home string) string { return filepath.Join(home, "local-credential.json") }

// Ensure returns the local owner credential, creating the file if this is the
// first run.
//
// It deliberately does not create the account. The store that login consults is
// in memory and starts empty on every boot, so the account has to be registered
// each time the server starts, while the password must survive restarts or the
// desktop app would be locked out of its own server after a reboot. Separating
// the two makes that asymmetry explicit: this owns the durable secret, the
// caller registers the account from it on every startup.
//
// Safe to call repeatedly. When the file already exists and parses, the existing
// credential is returned untouched — re-minting on each boot would invalidate a
// credential the user may already have paired a phone with.
func Ensure(home string) (*Credential, error) {
	path := Path(home)

	if existing, backfilled, err := load(path); err == nil {
		// Re-assert the permissions even on the happy path. The file may predate
		// this check, or have been restored from a backup that flattened its mode.
		if err := security.SecureKeyFile(path); err != nil {
			return nil, fmt.Errorf("local credential %s could not be secured: %w", path, err)
		}
		if backfilled {
			// load() minted an ID for a file that predates the field; persist it
			// now, or the next boot mints a different one and the owner loses
			// sight of everything saved in between.
			if err := write(path, existing); err != nil {
				return nil, err
			}
		}
		return existing, nil
	} else if !os.IsNotExist(err) {
		// A corrupt or unreadable credential is not something to paper over by
		// minting a new one: a phone may already be paired with the old secret,
		// and silently rotating it would break that pairing with no explanation.
		// Say what is wrong and how to reissue deliberately.
		return nil, fmt.Errorf("local credential %s exists but could not be read (delete it to reissue): %w", path, err)
	}

	password, err := newPassword()
	if err != nil {
		return nil, fmt.Errorf("generating local credential: %w", err)
	}

	cred := &Credential{
		UserID:   uuid.New().String(),
		Username: Username,
		Password: password,
		Note:     credentialNote,
	}

	if err := write(path, cred); err != nil {
		return nil, err
	}
	return cred, nil
}

// newPassword mints 32 bytes of randomness.
//
// It is never typed by a human, so it is sized for an attacker rather than for
// a keyboard, and it must satisfy whatever complexity rule the user store
// enforces — hence the fixed suffix, which costs nothing against 256 bits of
// entropy but guarantees an upper, lower, digit and symbol are present.
func newPassword() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b) + "aA1!", nil
}

func load(path string) (*Credential, bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, false, err
	}
	var c Credential
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, false, err
	}
	if c.Username == "" || c.Password == "" {
		return nil, false, fmt.Errorf("credential file is missing a username or password")
	}
	backfilled := false
	if c.UserID == "" {
		// Written by a build that predates the persisted ID. Minting one here
		// rather than failing keeps that install working, and Adopt then claims
		// whatever it already owned.
		c.UserID = uuid.New().String()
		backfilled = true
	}
	return &c, backfilled, nil
}

// write persists the credential and then proves it is owner-only.
//
// SecureKeyFile enforces the permission and re-reads it to confirm, and on
// Windows writes a protected DACL rather than relying on a mode bit the platform
// does not model. Failing here is fatal to startup by design — a world-readable
// password to an admin account is the same exposure this whole change exists to
// close.
//
// P1-30: it hardens the DIRECTORY as well as the file, which securing the file
// alone did not. On Windows a file's DACL is inherited from its parent unless
// something protects it, and it is the parent that decides who may replace or
// delete the entries inside — so a protected credential sitting in a
// group-writable ~/.rigrun can be deleted and re-created by another local
// account, and the next Ensure() writes a fresh password into a file that
// account controls. Hardening here rather than only in the startup sweep also
// matters because the sweep never covered this file: it walks
// security.RigrunSecretNames, which does not list local-credential.json.
func write(path string, c *Credential) error {
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	// Harden the container BEFORE the write, so the file is born inheriting a
	// protected DACL rather than spending the interval between creation and
	// SecureKeyFile readable by whoever the old directory admitted.
	if err := security.SecureStateDir(filepath.Dir(path)); err != nil {
		return fmt.Errorf("local credential directory could not be secured: %w", err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		return fmt.Errorf("writing local credential: %w", err)
	}
	if err := security.SecureKeyFile(path); err != nil {
		return fmt.Errorf("local credential %s could not be secured: %w", path, err)
	}
	return nil
}
