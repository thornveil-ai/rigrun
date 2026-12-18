// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_key_ring.go - AU-9: the retired audit HMAC keys, kept across restarts.
//
// P0-28. VerifyLogIntegrity recomputed every entry's ChainHash with the CURRENT
// key, so on a machine whose .audit_hmac_key had been rotated, every entry
// written before the rotation reported "invalid chain hash" -- legitimate,
// untouched evidence failing its own tamper check. On the development machine
// that read ok=false, issues=60.
//
// The line path (verifyLine) already had the shape of the answer: try the key
// RING -- the current key plus the keys this install has rotated away from --
// and accept a hash that matches any of them. Making VerifyLogIntegrity do the
// same is half the fix, and on its own it changes nothing in production,
// because the ring was a field on AuditHMACKeyManager that only RotateKey ever
// appended to. It lived in the memory of the process that performed the
// rotation and died with it. Every later process -- and verification always
// happens in a later process -- loaded exactly one key and had no way to tell a
// rotation from a forgery.
//
// So the ring has to survive the process. That is what this file adds: a small
// owner-only file next to the key holding the keys that have been retired,
// written as PART of rotation rather than after it.
//
// WHY KEEPING OLD KEYS IS NOT A WEAKENING. The retired keys verify; they never
// sign. An attacker who steals this file can forge a chain that looks old --
// but the same attacker holding .audit_hmac_key can forge one that looks
// current, which is strictly more useful, and both files sit in the same
// directory under the same owner-only DACL. Nothing here is reachable that was
// not already reachable. What it buys is the ability to tell "signed under a
// key this install used to use" apart from "signed under no key this install
// has ever had", and only the second of those means tampering.
//
// WHY NOT JUST RE-SIGN THE CHAIN ON ROTATION. RotateKey can already do that
// (resignEntries), and it is not sufficient: it rewrites hashes that were
// computed over evidence, so a verifier can no longer tell an entry signed at
// the time it happened from one re-signed later, and it does nothing at all for
// an install that has ALREADY rotated. Retention is additive; re-signing
// overwrites.
//
// FAILS CLOSED, in both directions:
//   - A rotation that cannot persist the outgoing key is aborted BEFORE the key
//     changes. Rotating anyway would silently orphan the entire history.
//   - A ring file that exists but cannot be read or parsed is a hard error at
//     key load. Continuing with an empty ring would report legitimate history
//     as tampered, which is the defect this file exists to remove.

package security

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/thornveil-ai/rigrun/internal/util"
)

// RetiredAuditKeysFileName is the ring of keys this install has rotated away
// from, stored beside HMACKeyFileName in the audit directory.
const RetiredAuditKeysFileName = ".audit_retired_keys.json"

// maxRetiredAuditKeys bounds the ring.
//
// A sanity bound, not a retention policy: a key is 32 bytes and audit records
// are kept for seven years, so dropping a key means permanently losing the
// ability to verify everything signed under it. The limit exists so a bug that
// rotates in a loop cannot grow the file without bound, and it is enforced by
// REFUSING the rotation rather than by evicting the oldest key -- discarding
// evidence to make room is the wrong half to give up.
const maxRetiredAuditKeys = 64

// retiredAuditKey is one key the install no longer signs with.
type retiredAuditKey struct {
	// Fingerprint is the same short SHA-256 form the key metadata file uses, so
	// a rotation record and a ring entry can be matched up by eye.
	Fingerprint string `json:"fingerprint"`
	// RetiredAt is when the key stopped being used for signing.
	RetiredAt time.Time `json:"retired_at"`
	// Key is the key material, hex. This file IS key material: it is written
	// through SecureKeyFile and it is listed in RigrunSecretNames.
	Key string `json:"key"`
}

// retiredAuditKeyRing is the on-disk shape.
type retiredAuditKeyRing struct {
	Keys []retiredAuditKey `json:"keys"`
}

// retiredKeyPath is where the ring lives for this key directory.
func (m *AuditHMACKeyManager) retiredKeyPath() string {
	return filepath.Join(m.keyDir, RetiredAuditKeysFileName)
}

// readRetiredRing reads and decodes the ring, validating every entry.
//
// A missing file is an empty ring -- the overwhelmingly common case, an install
// that has never rotated. A file that exists but cannot be read or decoded is
// an error; see the fail-closed note at the top of this file.
func (m *AuditHMACKeyManager) readRetiredRing() (retiredAuditKeyRing, error) {
	var ring retiredAuditKeyRing

	path := m.retiredKeyPath()
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return ring, nil
		}
		return retiredAuditKeyRing{}, fmt.Errorf("AU-9: retired audit key ring %s exists but cannot be read: %w", path, err)
	}
	if err := json.Unmarshal(data, &ring); err != nil {
		return retiredAuditKeyRing{}, fmt.Errorf("AU-9: retired audit key ring %s cannot be decoded (%w); audit history signed under a rotated key cannot be verified until it is restored", path, err)
	}
	for i, k := range ring.Keys {
		raw, decErr := hex.DecodeString(k.Key)
		if decErr != nil {
			return retiredAuditKeyRing{}, fmt.Errorf("AU-9: retired audit key %d in %s is not valid hex: %w", i, path, decErr)
		}
		if len(raw) < MinHMACKeyLength {
			return retiredAuditKeyRing{}, fmt.Errorf("AU-9: retired audit key %d in %s is %d bytes, under the %d-byte minimum; the ring has been altered", i, path, len(raw), MinHMACKeyLength)
		}
	}
	return ring, nil
}

// loadRetiredKeysLocked populates m.previousKeys from disk. Caller holds m.mu.
//
// Called from LoadKey rather than from the constructor so the ring is
// established at exactly the moment the current key is, and so a process that
// never loads a key never reads key material it will not use.
func (m *AuditHMACKeyManager) loadRetiredKeysLocked() error {
	ring, err := m.readRetiredRing()
	if err != nil {
		return err
	}

	keys := make([][]byte, 0, len(ring.Keys))
	for _, k := range ring.Keys {
		raw, decErr := hex.DecodeString(k.Key)
		if decErr != nil {
			// readRetiredRing validated every entry already; reaching here
			// would mean the file changed underneath the read.
			return fmt.Errorf("AU-9: retired audit key ring changed while being read: %w", decErr)
		}
		keys = append(keys, raw)
	}

	// Replace rather than append. LoadKey may be called more than once on the
	// same manager, and appending would grow the ring with copies of itself.
	for i := range m.previousKeys {
		if m.previousKeys[i] != nil {
			ZeroBytes(m.previousKeys[i])
		}
	}
	m.previousKeys = keys
	return nil
}

// retainRetiredKeyLocked adds key to the on-disk ring and to m.previousKeys.
// Caller holds m.mu.
//
// Writes the file BEFORE the caller switches keys, and returns an error the
// caller is expected to treat as fatal to the rotation. The other ordering --
// rotate, then try to save the outgoing key -- produces exactly the state this
// file exists to prevent, on the day the save fails.
func (m *AuditHMACKeyManager) retainRetiredKeyLocked(key []byte) error {
	if len(key) == 0 {
		return fmt.Errorf("AU-9: refusing to retire an empty audit HMAC key")
	}

	ring, err := m.readRetiredRing()
	if err != nil {
		return err
	}

	encoded := hex.EncodeToString(key)
	for _, existing := range ring.Keys {
		if existing.Key == encoded {
			// Already retained. Rotating back onto a key that was previously
			// retired is not expected, but re-adding it would duplicate an
			// entry and make the ring's count meaningless.
			return nil
		}
	}

	if len(ring.Keys)+1 > maxRetiredAuditKeys {
		return fmt.Errorf("AU-9: %s already holds %d retired audit keys (limit %d); refusing to rotate, because dropping one would make everything signed under it permanently unverifiable",
			m.retiredKeyPath(), len(ring.Keys), maxRetiredAuditKeys)
	}

	ring.Keys = append(ring.Keys, retiredAuditKey{
		Fingerprint: computeKeyFingerprint(key),
		RetiredAt:   time.Now(),
		Key:         encoded,
	})

	data, err := json.MarshalIndent(ring, "", "  ")
	if err != nil {
		return fmt.Errorf("AU-9: cannot encode the retired audit key ring: %w", err)
	}

	path := m.retiredKeyPath()
	if err := util.AtomicWriteFile(path, data, 0600); err != nil {
		return fmt.Errorf("AU-9: cannot write the retired audit key ring %s: %w", path, err)
	}
	// The 0600 above is a request. It applies only on creation and only after
	// the umask, and on Windows it never touches the DACL -- the same reasoning
	// as every other secret under ~/.rigrun. Prove it instead.
	if err := SecureKeyFile(path); err != nil {
		return fmt.Errorf("AU-9: retired audit key ring %s cannot be made owner-only: %w", path, err)
	}

	retained := make([]byte, len(key))
	copy(retained, key)
	m.previousKeys = append(m.previousKeys, retained)
	return nil
}
