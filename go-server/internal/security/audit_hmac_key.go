// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_hmac_key.go - NIST 800-53 AU-9: Audit HMAC Key Management
//
// Implements secure key management for audit log HMAC signing with support
// for multiple key sources (environment, file) and key rotation.
//
// Key Source Priority:
// 1. Environment variable (RIGRUN_AUDIT_HMAC_KEY) - preferred for production
// 2. File-based key with strict permissions - acceptable with warning
// 3. FAIL - no hardcoded/deterministic fallback keys
//
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	auditfile "github.com/thornveil-ai/rigrun/internal/security/audit"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// CONSTANTS

// AuditHMACKeyEnvVar is the environment variable name for the HMAC key.
const AuditHMACKeyEnvVar = "RIGRUN_AUDIT_HMAC_KEY"

// AuditHMACKeyFileEnvVar is the environment variable for key file path.
const AuditHMACKeyFileEnvVar = "RIGRUN_AUDIT_HMAC_KEY_FILE"

// MinHMACKeyLength is the minimum key length in bytes (256 bits).
const MinHMACKeyLength = 32

// HMACKeyFileName is the default key file name.
const HMACKeyFileName = ".audit_hmac_key"

// KEY SOURCE TYPE

// KeySource identifies where the HMAC key was loaded from.
type KeySource string

const (
	// KeySourceEnv indicates key was loaded from environment variable.
	KeySourceEnv KeySource = "environment"
	// KeySourceFile indicates key was loaded from a file.
	KeySourceFile KeySource = "file"
	// KeySourceNone indicates no key was found.
	KeySourceNone KeySource = "none"
)

// ERRORS

// ErrNoHMACKeyConfigured is returned when no HMAC key is available.
var ErrNoHMACKeyConfigured = fmt.Errorf("no audit HMAC key configured - set %s environment variable or provide key file", AuditHMACKeyEnvVar)

// ErrInvalidHMACKey is returned when the key is invalid (too short, malformed).
var ErrInvalidHMACKey = fmt.Errorf("invalid HMAC key: must be at least %d bytes", MinHMACKeyLength)

// ErrKeyFilePermissions is returned when key file has insecure permissions.
var ErrKeyFilePermissions = fmt.Errorf("key file has insecure permissions - must be 0600 or more restrictive")

// KEY METADATA

// HMACKeyMetadata stores information about a key for rotation tracking.
type HMACKeyMetadata struct {
	KeyID       string    `json:"key_id"`               // Unique identifier for the key
	CreatedAt   time.Time `json:"created_at"`           // When key was generated/loaded
	Source      KeySource `json:"source"`               // Where key came from
	Fingerprint string    `json:"fingerprint"`          // First 8 chars of SHA-256 hash for identification
	Rotated     bool      `json:"rotated"`              // Whether this key has been rotated out
	RotatedAt   time.Time `json:"rotated_at"`           // When key was rotated
}

// HMAC KEY MANAGER

// AuditHMACKeyManager manages HMAC keys for audit log signing.
// Supports multiple key sources and key rotation per NIST 800-53 AU-9.
type AuditHMACKeyManager struct {
	mu              sync.RWMutex
	currentKey      []byte           // Current active key
	currentMetadata *HMACKeyMetadata // Metadata for current key
	previousKeys    [][]byte         // Previous keys for verification during rotation
	keyDir          string           // Directory for key storage
	metadataFile    string           // Path to key metadata file
}

// NewAuditHMACKeyManager creates a new HMAC key manager.
// The keyDir is where key files and metadata are stored.
func NewAuditHMACKeyManager(keyDir string) *AuditHMACKeyManager {
	return &AuditHMACKeyManager{
		keyDir:       keyDir,
		metadataFile: filepath.Join(keyDir, ".audit_key_metadata.json"),
		previousKeys: make([][]byte, 0),
	}
}

// LoadKey loads the HMAC key from available sources in priority order:
// 1. Environment variable (RIGRUN_AUDIT_HMAC_KEY)
// 2. File specified by RIGRUN_AUDIT_HMAC_KEY_FILE
// 3. Default file location in keyDir
// Returns error if no key is configured (no fallback generation).
func (m *AuditHMACKeyManager) LoadKey() ([]byte, KeySource, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	// AU-9 (P0-28): establish the VERIFICATION key ring before establishing the
	// signing key.
	//
	// Order matters for what it says about failure. If the ring cannot be read,
	// this returns before a current key is set, so the caller gets "no usable
	// audit key" rather than a protector that starts, signs, and silently
	// reports every pre-rotation entry in the chain as tampered.
	if err := m.loadRetiredKeysLocked(); err != nil {
		return nil, KeySourceNone, err
	}

	// Priority 1: Environment variable (preferred for production/KMS integration)
	// SECURITY: If the env var is set but invalid, we must fail immediately
	// rather than falling through to file sources. This prevents silent
	// acceptance of weak keys.
	if key, err := m.loadFromEnv(); err == nil {
		keyID, idErr := generateKeyID()
		if idErr != nil {
			return nil, KeySourceNone, idErr
		}
		m.currentKey = key
		m.currentMetadata = &HMACKeyMetadata{
			KeyID:       keyID,
			CreatedAt:   time.Now(),
			Source:      KeySourceEnv,
			Fingerprint: computeKeyFingerprint(key),
		}
		return key, KeySourceEnv, nil
	} else if os.Getenv(AuditHMACKeyEnvVar) != "" {
		// SECURITY: Env var was set but invalid - fail immediately with clear error
		return nil, KeySourceNone, err
	}

	// Priority 2: File specified by environment variable
	if keyFilePath := os.Getenv(AuditHMACKeyFileEnvVar); keyFilePath != "" {
		if key, err := m.loadFromFile(keyFilePath); err == nil {
			keyID, idErr := generateKeyID()
			if idErr != nil {
				return nil, KeySourceNone, idErr
			}
			m.logFileKeyWarning(keyFilePath)
			m.currentKey = key
			m.currentMetadata = &HMACKeyMetadata{
				KeyID:       keyID,
				CreatedAt:   time.Now(),
				Source:      KeySourceFile,
				Fingerprint: computeKeyFingerprint(key),
			}
			return key, KeySourceFile, nil
		} else {
			// File was specified but couldn't be loaded - this is an error
			return nil, KeySourceNone, fmt.Errorf("failed to load key from %s: %w", keyFilePath, err)
		}
	}

	// Priority 3: Default file location
	defaultKeyFile := filepath.Join(m.keyDir, HMACKeyFileName)
	if key, err := m.loadFromFile(defaultKeyFile); err == nil {
		keyID, idErr := generateKeyID()
		if idErr != nil {
			return nil, KeySourceNone, idErr
		}
		m.logFileKeyWarning(defaultKeyFile)
		m.currentKey = key
		m.currentMetadata = &HMACKeyMetadata{
			KeyID:       keyID,
			CreatedAt:   time.Now(),
			Source:      KeySourceFile,
			Fingerprint: computeKeyFingerprint(key),
		}
		return key, KeySourceFile, nil
	}

	// CRITICAL: No fallback key generation - fail if no key configured
	// This is required for NIST 800-53 AU-9 compliance
	return nil, KeySourceNone, ErrNoHMACKeyConfigured
}

// loadFromEnv loads the key from the environment variable.
func (m *AuditHMACKeyManager) loadFromEnv() ([]byte, error) {
	keyStr := os.Getenv(AuditHMACKeyEnvVar)
	if keyStr == "" {
		return nil, fmt.Errorf("environment variable %s not set", AuditHMACKeyEnvVar)
	}

	// SECURITY: ONLY accept hex-encoded keys to prevent weak password usage
	// Reject raw ASCII bytes that could be weak passwords (e.g., "mypassword")
	key, err := hex.DecodeString(keyStr)
	if err != nil {
		return nil, fmt.Errorf("HMAC key must be hex-encoded (64+ hex characters for 256+ bits): %w", err)
	}

	// Validate minimum key length (256 bits = 32 bytes)
	if len(key) < MinHMACKeyLength {
		return nil, fmt.Errorf("HMAC key must be at least %d bytes (256 bits), got %d bytes", MinHMACKeyLength, len(key))
	}

	return key, nil
}

// loadFromFile loads the key from a file with permissions check.
func (m *AuditHMACKeyManager) loadFromFile(path string) ([]byte, error) {
	// Check file exists
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("key file not found: %w", err)
	}

	// Check permissions (should be 0600 or more restrictive)
	if err := m.checkFilePermissions(info, path); err != nil {
		return nil, err
	}

	// Read key
	key, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("failed to read key file: %w", err)
	}

	// Validate key length
	if len(key) < MinHMACKeyLength {
		return nil, fmt.Errorf("%w: got %d bytes", ErrInvalidHMACKey, len(key))
	}

	return key, nil
}

// checkFilePermissions verifies the key file is owner-only, reporting any
// exposure it finds before repairing it, and refusing the key if the repair
// cannot be proven.
//
// What this replaced was two separate checks that were each unsound:
//
//   - On Windows it called verifyWindowsACL, whose isACLSecure was a BLOCKLIST:
//     it rejected the file only if Everyone, Users, or Authenticated Users held
//     an explicit ACE. Any principal nobody thought to enumerate -- Guests,
//     INTERACTIVE, a domain group, a named account an installer added -- walked
//     straight through. A blocklist answers "is this one of the bad principals
//     I know about", which is not the question AU-9 asks.
//   - On Unix it tested mode&0077 but never repaired it, so an install whose
//     key file had been created through a 022 umask could not start at all.
//
// auditfile.VerifyFileSecurity is the allowlist form: on Windows it requires a
// protected (non-inheriting) DACL and rejects any allow-ACE naming a principal
// other than the owner, SYSTEM, or Administrators; on Unix it re-reads the mode.
// auditfile.SecureFile writes that state and then re-reads to prove it took.
//
// Repair rather than refusal is deliberate and is announced: refusing bricks
// every install whose key file predates this check, while the exposure has
// already happened and tightening is the only action that ends it. The warning
// names the file and asks for rotation, because a key another principal could
// read is a key that should not be trusted for new signatures. Repair that
// cannot be VERIFIED is still a hard failure -- SecureFile re-reads, and its
// error is returned.
func (m *AuditHMACKeyManager) checkFilePermissions(info os.FileInfo, path string) error {
	_ = info // permissions are read back from the OS, not taken from a cached stat

	if verr := auditfile.VerifyFileSecurity(path); verr != nil {
		fmt.Fprintf(os.Stderr,
			"[AU-9 ALERT] HMAC key file %s is NOT owner-only: %v\n", path, verr)
		fmt.Fprintf(os.Stderr,
			"[AU-9 ALERT] Tightening it now. ROTATE THIS KEY: another principal may have read it, and anyone holding it can forge audit-chain signatures.\n")
	}

	if err := auditfile.SecureFile(path); err != nil {
		// SECURITY: do NOT proceed with a key file that cannot be proven
		// owner-only. There is no degraded mode here.
		return fmt.Errorf("%w: %s could not be made owner-only: %v", ErrKeyFilePermissions, path, err)
	}

	return nil
}

// logFileKeyWarning logs a warning when using file-based keys.
func (m *AuditHMACKeyManager) logFileKeyWarning(path string) {
	fmt.Fprintf(os.Stderr, "[AU-9 WARN] Using file-based HMAC key from %s\n", path)
	fmt.Fprintf(os.Stderr, "[AU-9 WARN] For production, prefer environment variable %s or KMS integration\n", AuditHMACKeyEnvVar)
}

// KEY ROTATION

// RotationResult contains the results of a key rotation operation.
type RotationResult struct {
	OldKeyFingerprint string    `json:"old_key_fingerprint"`
	NewKeyFingerprint string    `json:"new_key_fingerprint"`
	RotatedAt         time.Time `json:"rotated_at"`
	EntriesResigned   int       `json:"entries_resigned"`
	Errors            []string  `json:"errors,omitempty"`
}

// RotateKey generates a new key and optionally re-signs existing entries.
// The old key is preserved to verify existing signatures during transition.
// Set resignEntries to true to re-sign all existing audit chain entries.
func (m *AuditHMACKeyManager) RotateKey(protector *AuditProtector, resignEntries bool) (*RotationResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.currentKey == nil {
		return nil, fmt.Errorf("no current key to rotate from")
	}

	result := &RotationResult{
		OldKeyFingerprint: computeKeyFingerprint(m.currentKey),
		RotatedAt:         time.Now(),
		Errors:            make([]string, 0),
	}

	// Generate new key
	newKey := make([]byte, MinHMACKeyLength)
	if _, err := io.ReadFull(rand.Reader, newKey); err != nil {
		return nil, fmt.Errorf("failed to generate new key: %w", err)
	}

	result.NewKeyFingerprint = computeKeyFingerprint(newKey)

	// AU-9 (P0-28): preserve the outgoing key for verification, ON DISK, and
	// abort the rotation if it cannot be preserved.
	//
	// This line used to append to an in-memory slice and nothing else, so the
	// key that signed everything already in the chain lived only until the
	// process exited. The next process loaded one key, recomputed every entry's
	// ChainHash with it, and reported the whole history as tampered. That is
	// P0-28 as observed on the development machine.
	//
	// Before the switch, not after: a rotation that completes without retaining
	// the outgoing key destroys the only means of verifying every record signed
	// under it. Refusing to rotate is recoverable; rotating and losing the key
	// is not.
	if err := m.retainRetiredKeyLocked(m.currentKey); err != nil {
		return nil, fmt.Errorf("refusing to rotate the audit HMAC key: %w", err)
	}

	// Mark old key as rotated in metadata
	if m.currentMetadata != nil {
		m.currentMetadata.Rotated = true
		m.currentMetadata.RotatedAt = time.Now()
	}

	// Update to new key
	oldKey := m.currentKey
	rotatedKeyID, idErr := generateKeyID()
	if idErr != nil {
		return nil, idErr
	}
	m.currentKey = newKey
	m.currentMetadata = &HMACKeyMetadata{
		KeyID:       rotatedKeyID,
		CreatedAt:   time.Now(),
		Source:      KeySourceFile, // Rotated keys are always file-based
		Fingerprint: result.NewKeyFingerprint,
	}

	// Re-sign existing entries if requested
	if resignEntries && protector != nil {
		resigned, errs := m.resignChainEntries(protector, oldKey, newKey)
		result.EntriesResigned = resigned
		result.Errors = append(result.Errors, errs...)
	}

	// RELIABILITY: Atomic write with fsync prevents data loss on crash
	// Save new key to file
	keyFile := filepath.Join(m.keyDir, HMACKeyFileName)
	if err := util.AtomicWriteFile(keyFile, newKey, 0600); err != nil {
		result.Errors = append(result.Errors, fmt.Sprintf("failed to save new key: %v", err))
	}

	// Save metadata
	if err := m.saveMetadata(); err != nil {
		result.Errors = append(result.Errors, fmt.Sprintf("failed to save metadata: %v", err))
	}

	// Log the rotation event
	AuditLogEvent("", "AUDIT_KEY_ROTATED", map[string]string{
		"old_fingerprint":  result.OldKeyFingerprint,
		"new_fingerprint":  result.NewKeyFingerprint,
		"entries_resigned": fmt.Sprintf("%d", result.EntriesResigned),
	})

	return result, nil
}

// resignChainEntries re-signs all chain entries with the new key.
//
// P0-500 -- THIS FUNCTION TOOK protector.mu TWICE AND HUNG FOREVER, TWO WAYS.
// It is the whole body of AU-9 audit key rotation with re-signing, reached from
// the exported AuditProtector.RotateKey(true), and both acquisitions were of a
// WRITE lock, so neither was load-dependent: it hung on the first call, every
// time, on an empty chain and a full one alike. Measured at 8 s before the fix
// and ~20 ms after.
//
//  1. `protector.saveChain()` takes protector.mu.Lock(). The unlocked core it
//     wraps -- saveChainLocked, auditprotect.go:361 -- already existed for
//     exactly this caller. That is the one-identifier half of the fix.
//
//  2. AND THE HALF THAT A STANDALONE PROTECTOR HIDES: the per-entry
//     AuditLogEvent below. In production the protector being re-signed IS the
//     one attached to the global audit logger, so AuditLogEvent reaches
//     AuditLogger.LogEvent -> protector.AppendChainSignature -> SignLine ->
//     currentKey(), which takes protector.mu.RLock(), and -> SignLogLine,
//     which takes protector.mu.Lock(). Under the write lock held here, either
//     one blocks forever -- and it blocks on the FIRST entry, before saveChain
//     is ever reached, so fixing only (1) leaves rotation just as dead in the
//     configuration the product actually ships. Verified by driving RotateKey
//     with the protector attached to the global logger: still 8 s with (1)
//     alone, returns with both.
//
// Neither is visible to the reentrancy gate in internal/server: AuditLogEvent
// is a package function, not a method on the receiver whose lock is held, so
// the gate's receiver-scoped rule cannot see hop (2) at all. It is recorded
// here because the next reader needs to know the gate did not clear this path.
//
// THE SHAPE OF THE FIX is the one P0-219 already chose for BoundaryTransport:
// an audit write does file I/O, fsync and an HMAC append, and it must not run
// under the lock that guards the structure it is writing about. The re-signing
// completes and persists under the lock; the audit records describing it are
// collected and emitted after the lock is released.
func (m *AuditHMACKeyManager) resignChainEntries(protector *AuditProtector, oldKey, newKey []byte) (int, []string) {
	resigned, errors, pending := m.resignChainEntriesLocked(protector, newKey)

	// Emitted with protector.mu RELEASED. Each of these re-enters the protector
	// through the global logger when the two are wired together, which is the
	// production configuration.
	for _, md := range pending {
		AuditLogEvent("", "AUDIT_ENTRY_RESIGNED", md)
	}

	return resigned, errors
}

// resignChainEntriesLocked performs the re-signing and the chain save while
// holding protector.mu, and RETURNS the audit records its caller must emit once
// the lock is released. It deliberately does not log: see resignChainEntries.
func (m *AuditHMACKeyManager) resignChainEntriesLocked(protector *AuditProtector, newKey []byte) (int, []string, []map[string]string) {
	protector.mu.Lock()
	defer protector.mu.Unlock()

	resigned := 0
	errors := make([]string, 0)
	pending := make([]map[string]string, 0, len(protector.chain))

	// Re-compute all chain hashes with new key
	for i := range protector.chain {
		entry := &protector.chain[i]

		// Store original hash for audit trail
		originalHash := entry.ChainHash

		// Recompute chain hash with new key
		entry.ChainHash = ""
		chainData, err := json.Marshal(entry)
		if err != nil {
			errors = append(errors, fmt.Sprintf("entry %d: failed to marshal: %v", i, err))
			continue
		}

		// Compute new hash
		entry.ChainHash = computeHMACWithKey(chainData, newKey)

		// Update previous hash for next entry
		if i+1 < len(protector.chain) {
			protector.chain[i+1].PreviousHash = entry.ChainHash
		}

		resigned++

		// Record each re-signing for the audit trail (truncate hashes for log).
		// NOT logged here -- the caller emits these after releasing the lock.
		origTrunc := originalHash
		if len(origTrunc) > 16 {
			origTrunc = origTrunc[:16] + "..."
		}
		newTrunc := entry.ChainHash
		if len(newTrunc) > 16 {
			newTrunc = newTrunc[:16] + "..."
		}
		pending = append(pending, map[string]string{
			"entry_index":   fmt.Sprintf("%d", i),
			"original_hash": origTrunc,
			"new_hash":      newTrunc,
		})
	}

	// Save the updated chain. saveChainLocked, NOT saveChain -- the latter takes
	// protector.mu, which this function holds.
	if err := protector.saveChainLocked(); err != nil {
		errors = append(errors, fmt.Sprintf("failed to save chain: %v", err))
	}

	return resigned, errors, pending
}

// GetCurrentKey returns the current active key.
func (m *AuditHMACKeyManager) GetCurrentKey() []byte {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.currentKey
}

// Close cleans up AuditHMACKeyManager resources and zeros sensitive key material.
// SECURITY: Zero key material to prevent memory disclosure
func (m *AuditHMACKeyManager) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	// Zero current key
	if m.currentKey != nil {
		ZeroBytes(m.currentKey)
		m.currentKey = nil
	}
	// Zero all previous keys
	for i := range m.previousKeys {
		if m.previousKeys[i] != nil {
			ZeroBytes(m.previousKeys[i])
		}
	}
	m.previousKeys = nil
}

// ZeroKey zeros the current key material without closing the manager.
// SECURITY: Use this when you want to clear key material but continue using the manager.
func (m *AuditHMACKeyManager) ZeroKey() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.currentKey != nil {
		ZeroBytes(m.currentKey)
		m.currentKey = nil
	}
}

// GetKeyMetadata returns metadata about the current key.
func (m *AuditHMACKeyManager) GetKeyMetadata() *HMACKeyMetadata {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.currentMetadata == nil {
		return nil
	}
	// Return a copy
	metaCopy := *m.currentMetadata
	return &metaCopy
}

// GetPreviousKeys returns previous keys for signature verification.
func (m *AuditHMACKeyManager) GetPreviousKeys() [][]byte {
	m.mu.RLock()
	defer m.mu.RUnlock()
	// Return copies
	result := make([][]byte, len(m.previousKeys))
	for i, k := range m.previousKeys {
		keyCopy := make([]byte, len(k))
		copy(keyCopy, k)
		result[i] = keyCopy
	}
	return result
}

// saveMetadata saves key metadata to file.
// RELIABILITY: Atomic write with fsync prevents data loss on crash
func (m *AuditHMACKeyManager) saveMetadata() error {
	if m.currentMetadata == nil {
		return nil
	}

	data, err := json.MarshalIndent(m.currentMetadata, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to marshal metadata: %w", err)
	}

	// RELIABILITY: Atomic write with fsync prevents data loss on crash
	if err := util.AtomicWriteFile(m.metadataFile, data, 0600); err != nil {
		return fmt.Errorf("failed to write metadata: %w", err)
	}

	return nil
}

// LoadMetadata loads key metadata from file.
func (m *AuditHMACKeyManager) LoadMetadata() error {
	m.mu.Lock()
	defer m.mu.Unlock()

	data, err := os.ReadFile(m.metadataFile)
	if err != nil {
		if os.IsNotExist(err) {
			return nil // No metadata file is OK
		}
		return fmt.Errorf("failed to read metadata: %w", err)
	}

	var metadata HMACKeyMetadata
	if err := json.Unmarshal(data, &metadata); err != nil {
		return fmt.Errorf("failed to parse metadata: %w", err)
	}

	m.currentMetadata = &metadata
	return nil
}

// HELPER FUNCTIONS

// generateKeyID generates a unique key identifier.
//
// P0-260. The fallback this replaced derived the id from time.Now(). That is
// not a nanosecond clock on Windows, the platform this product ships on:
// measured on the development box it advances in 0.500 ms steps, and 200,000
// consecutive time.Now().UnixNano() calls returned FIVE distinct values. So the
// fallback did not merely make the id guessable, it made it COLLIDE.
//
// A key id names which HMAC key signed an audit record. Two keys sharing an id
// make the audit chain unverifiable -- a verifier cannot tell which key to
// check a record against -- so a colliding key id silently breaks the one
// property the audit log exists to provide.
func generateKeyID() (string, error) {
	id := make([]byte, 8)
	if _, err := io.ReadFull(randReader(), id); err != nil {
		return "", fmt.Errorf("cannot mint an audit key id: the system entropy source failed: %w", err)
	}
	return fmt.Sprintf("key_%s", hex.EncodeToString(id)), nil
}

// randReader returns crypto/rand.Reader behind a seam, so the entropy-failure
// branch above is REACHABLE from a test rather than only assertable by reading
// the source. Unexported and never reassigned outside _test.go.
var randReader = func() io.Reader { return rand.Reader }

// computeKeyFingerprint computes a fingerprint of the key for identification.
// SECURITY: Fingerprint uses hash, not raw key material
func computeKeyFingerprint(key []byte) string {
	// Use SHA-256 hash of the key to derive fingerprint
	// This prevents exposing any raw key bytes while still allowing identification
	h := sha256.Sum256(key)
	// Return first 8 hex chars of hash (not raw key!)
	return hex.EncodeToString(h[:4])
}

// computeHMACWithKey computes HMAC-SHA256 with the given key.
func computeHMACWithKey(data, key []byte) string {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return hex.EncodeToString(mac.Sum(nil))
}

// GLOBAL KEY MANAGER

var (
	globalKeyManager     *AuditHMACKeyManager
	globalKeyManagerOnce sync.Once
	globalKeyManagerMu   sync.RWMutex
)

// GlobalAuditHMACKeyManager returns the global HMAC key manager instance.
func GlobalAuditHMACKeyManager() *AuditHMACKeyManager {
	globalKeyManagerOnce.Do(func() {
		// P1-31: no working-directory fallback -- this directory holds the
		// key that makes the audit chain tamper-evident. If the home cannot
		// be resolved there is no manager, and every caller sees nil rather
		// than a manager quietly keying itself from the current directory.
		keyDir, err := RigrunHomeDir()
		if err != nil {
			return
		}
		globalKeyManager = NewAuditHMACKeyManager(keyDir)
	})
	return globalKeyManager
}

// SetGlobalAuditHMACKeyManager sets the global key manager instance.
func SetGlobalAuditHMACKeyManager(manager *AuditHMACKeyManager) {
	globalKeyManagerMu.Lock()
	defer globalKeyManagerMu.Unlock()
	globalKeyManager = manager
}

// KEY GENERATION UTILITY

// GenerateAuditHMACKey generates a new random HMAC key.
// This should be used for initial key setup, not called automatically.
func GenerateAuditHMACKey() ([]byte, error) {
	key := make([]byte, MinHMACKeyLength)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, fmt.Errorf("failed to generate key: %w", err)
	}
	return key, nil
}

// GenerateAndSaveAuditHMACKey generates a new key and saves it to the specified path.
// This is a utility function for initial setup.
func GenerateAndSaveAuditHMACKey(path string) error {
	key, err := GenerateAuditHMACKey()
	if err != nil {
		return err
	}
	// SECURITY: Zero key material to prevent memory disclosure
	defer ZeroBytes(key)

	// RELIABILITY: Atomic write with fsync prevents data loss on crash
	if err := util.AtomicWriteFileWithDir(path, key, 0600, 0700); err != nil {
		return fmt.Errorf("failed to write key file: %w", err)
	}

	fmt.Fprintf(os.Stderr, "[AU-9 INFO] Generated new HMAC key at %s\n", path)
	fmt.Fprintf(os.Stderr, "[AU-9 INFO] Key fingerprint: %s\n", computeKeyFingerprint(key))
	fmt.Fprintf(os.Stderr, "[AU-9 INFO] For production, set %s environment variable instead\n", AuditHMACKeyEnvVar)

	return nil
}
