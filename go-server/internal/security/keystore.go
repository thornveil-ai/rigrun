// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package security provides platform-agnostic key storage interface.
//
// This file defines the KeyStore interface and provides the factory function
// that returns the appropriate implementation based on the platform.
package security

import (
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// KEYSTORE INTERFACE

// KeyStore defines the interface for secure key storage.
// Implementations provide platform-specific secure storage:
// - Windows: DPAPI (Data Protection API)
// - macOS: Keychain
// - Linux: libsecret or encrypted file fallback
type KeyStore interface {
	// Store securely stores the encryption key.
	Store(key []byte) error
	// Retrieve retrieves the encryption key from secure storage.
	Retrieve() ([]byte, error)
	// Delete removes the key from secure storage.
	Delete() error
	// Exists checks if a key is stored.
	Exists() bool
}

// FILE-BASED KEYSTORE (FALLBACK)

// FileKeyStore provides a file-based key storage implementation.
// This is used as a fallback when platform-specific secure storage is not available.
// The key file is stored with restricted permissions (0600).
type FileKeyStore struct {
	path string
}

// NewFileKeyStore creates a new file-based key store.
func NewFileKeyStore(path string) *FileKeyStore {
	return &FileKeyStore{path: path}
}

// Store saves the key to a file with restricted permissions.
// RELIABILITY: Atomic write with fsync prevents data loss on crash
func (f *FileKeyStore) Store(key []byte) error {
	// Ensure directory exists with restricted permissions
	dir := filepath.Dir(f.path)
	if err := SecureStateDir(dir); err != nil {
		return fmt.Errorf("failed to create key directory: %w", err)
	}

	// RELIABILITY: Atomic write with fsync prevents data loss on crash
	// Write key with restricted permissions (owner read/write only)
	if err := util.AtomicWriteFile(f.path, key, 0600); err != nil {
		return fmt.Errorf("failed to write key file: %w", err)
	}

	// The 0600 above is a request, not a result: it is masked by the umask, it
	// is ignored entirely when the path already exists, and on Windows it does
	// not touch the DACL that actually controls access. Harden and prove it.
	if err := SecureKeyFile(f.path); err != nil {
		return err
	}

	return nil
}

// Retrieve reads the key from the file.
func (f *FileKeyStore) Retrieve() ([]byte, error) {
	key, err := os.ReadFile(f.path)
	if err != nil {
		return nil, fmt.Errorf("failed to read key file: %w", err)
	}
	return key, nil
}

// Delete removes the key file.
func (f *FileKeyStore) Delete() error {
	if err := os.Remove(f.path); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("failed to delete key file: %w", err)
	}
	return nil
}

// Exists checks if the key file exists.
func (f *FileKeyStore) Exists() bool {
	_, err := os.Stat(f.path)
	return err == nil
}

// HELPER FUNCTIONS

// defaultKeyStorePath returns the default path for key storage.
//
// P1-31. This used to fall back to ./.rigrun/master.key when the home
// directory could not be resolved, which is a different exposure class from
// the problem it was avoiding. A CWD-relative master key is created wherever
// the process happens to be standing -- a git checkout, a temp directory, a
// mounted network share -- and the key that unseals every conversation on the
// machine ends up somewhere nobody is guarding, quite possibly somewhere it
// gets committed. "Unable to find the key" is a failure the operator sees and
// fixes. "Key silently written next to the source tree" is one nobody sees at
// all.
//
// So it fails closed and says why. There is no second-choice location for a
// secret.
func defaultKeyStorePath() (string, error) {
	return MasterKeyPath()
}

// MasterKeyFileName is the master key's name inside the data directory.
const MasterKeyFileName = "master.key"

// legacyChatDirName is the chat store's directory inside the data directory.
//
// Named here only so guardLegacyMasterKey can tell an EXISTING profile from a
// fresh one, which is the difference between "this key seals data you still
// have" and "nothing here has ever been sealed". internal/chat owns the real
// definition; this package must not import it (internal/chat imports this one).
const legacyChatDirName = "chat"

// MasterKeyPath returns the master key's path: <data dir>/master.key.
//
// P0-115. This used to be os.UserHomeDir()/.rigrun/master.key -- resolved twice,
// once here and once in encrypt.go's DefaultKeyPath -- while the chat store the
// key SEALS lives under envutil.DataDir(). Two consequences, opposite
// directions, both bad:
//
//   - A profile redirected with RIGRUN_DATA_DIR could not decrypt its own
//     history, because its conversations were sealed under one root and the key
//     that opens them lived under another. That is not hypothetical: it is how
//     cmd/serve's first end-to-end desktop-launch run failed, logging
//     "CHAT_ADOPT | adopted=0 skipped=1 (unreadable, left untouched)" and
//     reading like broken adoption rather than a misplaced key. And in the
//     production container (docker-compose.production.yml sets
//     RIGRUN_DATA_DIR=/data) the key was written to a home directory OUTSIDE
//     the mounted volume, so every restart minted a new one and orphaned the
//     conversations on the volume.
//   - Two profiles sharing one home silently shared a key, which defeats the
//     isolation RIGRUN_DATA_DIR exists to provide.
//
// P0-112 sharpened both: adoption now runs on first authenticated launch, so a
// key mismatch no longer merely fails a read -- it silently skips conversations
// during a ONE-WAY migration.
//
// When RIGRUN_DATA_DIR is unset -- the normal desktop install, and what the
// Electron app passes explicitly -- this resolves to <home>/.rigrun/master.key,
// byte-identical to the old answer. The path only moves where the old answer
// was already wrong.
func MasterKeyPath() (string, error) {
	dir, err := envutil.DataDir()
	if err != nil {
		return "", fmt.Errorf("refusing to place the master key: %w; set HOME (or USERPROFILE on Windows) to a directory only you can read, or set %s", err, envutil.DataDirEnvVar)
	}
	path := filepath.Join(dir, MasterKeyFileName)
	if err := guardLegacyMasterKey(dir, path); err != nil {
		return "", err
	}
	return path, nil
}

// guardLegacyMasterKey refuses, loudly, rather than minting a second key over
// an existing profile whose key is still at the old location.
//
// THE CASE IT EXISTS FOR. An install that already set RIGRUN_DATA_DIR before
// this fix has its conversations under the data directory and its key under
// ~/.rigrun. Moving the resolver without this check would find no key at the
// new path, mint a fresh one, and seal everything from then on with a key that
// cannot open a single existing conversation -- the precise silent, one-way
// loss P0-120 is about, arriving through the front door instead of a race.
//
// It refuses instead of adopting the old key automatically. Copying a master
// key is not a step a program should take on a user's behalf without saying so,
// and the operator's own answer -- move it, or point somewhere else -- depends
// on facts this process does not have. Refusing is recoverable in one command
// and is visible; adopting silently is neither.
//
// It stays quiet when there is nothing at stake: no legacy key, the same
// directory (the common case), or a data directory with no sealed conversations
// in it. A FRESH redirected profile mints its own key, which is exactly the
// isolation the second half of P0-115 asks for.
func guardLegacyMasterKey(dir, path string) error {
	if _, err := os.Stat(path); err == nil {
		return nil // the key is already where it belongs
	}

	home, err := RigrunHomeDir()
	if err != nil {
		return nil // no home to have left a key in
	}
	legacy := filepath.Join(home, MasterKeyFileName)
	if legacy == path {
		return nil
	}
	if _, err := os.Stat(legacy); err != nil {
		return nil // nothing was left behind
	}
	if !hasSealedConversations(dir) {
		// Nothing here needs that key: either a fresh profile, or one holding
		// only PLAINTEXT legacy conversations, which is the ordinary upgrade
		// shape and precisely what the adoption pass is for. Either way this
		// profile mints its own key, which is the isolation the second half of
		// P0-115 asks for.
		return nil
	}

	return fmt.Errorf(
		"refusing to mint a second master key: %s holds conversations, but the key that seals them is still at %s (%s moved the key beside its store; see FINISH.md P0-115). Move it -- `mv %s %s` -- or point %s at the profile that owns that key. Minting a new key here would leave every existing conversation permanently unreadable",
		dir, legacy, MasterKeyFileName, legacy, path, envutil.DataDirEnvVar)
}

// hasSealedConversations reports whether dir holds a chat store with at least
// one ENCRYPTED conversation in it -- i.e. whether some key still has something
// to open here.
//
// THE "ENCRYPTED" PART IS LOAD-BEARING, and it cost a failed end-to-end run to
// see. A first cut counted any conversation file, which refused on a profile
// holding only PLAINTEXT legacy conversations -- and that is the ordinary
// upgrade shape, the one P0-16/P0-17 adoption exists to handle, i.e. the single
// most important path in the product. Plaintext needs no key and cannot be
// stranded by minting one, so it is not evidence of anything.
//
// Only the FIRST such file is needed, and the prefix is a 4-byte read, so this
// stops at the first hit rather than walking a store that can hold 1,500 files.
// It runs at most once per profile: the key exists ever after.
//
// Any read error answers false. This decides whether to REFUSE, and refusing
// because a directory or a file could not be read would brick an install over
// an unrelated permissions problem.
func hasSealedConversations(dir string) bool {
	chatDir := filepath.Join(dir, legacyChatDirName)
	entries, err := os.ReadDir(chatDir)
	if err != nil {
		return false
	}
	prefix := make([]byte, len(EncryptedPrefix))
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".json" {
			continue
		}
		f, openErr := os.Open(filepath.Join(chatDir, e.Name()))
		if openErr != nil {
			continue
		}
		n, readErr := io.ReadFull(f, prefix)
		_ = f.Close()
		if readErr == nil && n == len(prefix) && string(prefix) == EncryptedPrefix {
			return true
		}
	}
	return false
}
