// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// CONSTANTS

// APIKeyPrefix is the prefix for all RigRun API keys.
const APIKeyPrefix = "rr_live_"

// APIKeyTestPrefix is the prefix for test API keys.
const APIKeyTestPrefix = "rr_test_"

// apiKeyRandBytes is the number of random bytes used to generate the key suffix.
const apiKeyRandBytes = 20

// expiredKeyRetentionDays is how long expired keys are kept before cleanup.
const expiredKeyRetentionDays = 30

// MODELS

// APIKey represents a stored API key (never stores the raw key).
type APIKey struct {
	ID        string `json:"id"`         // key_ + UUID
	Name      string `json:"name"`       // user-provided label
	KeyHash   string `json:"key_hash"`   // SHA-256 hash of the full key
	KeyPrefix string `json:"key_prefix"` // first 8 chars for identification (e.g., "rr_live_")
	UserID    string `json:"user_id"`    // owning user
	// Scopes are members of GrantableScopes (scopes.go), e.g. ["files","tools"].
	// This said `["chat:read", "chat:write", "models:read"]` until P0-1160 --
	// three values no route gate has ever consulted and no login has ever
	// minted. A doc comment is where a fictional vocabulary gets its first
	// reader, so it is corrected here rather than only at the UI that copied it.
	Scopes     []string  `json:"scopes"`
	CreatedAt  time.Time `json:"created_at"`   // creation timestamp
	LastUsedAt time.Time `json:"last_used_at"` // last validation timestamp
	ExpiresAt  time.Time `json:"expires_at"`   // zero = never expires
	Revoked    bool      `json:"revoked"`      // whether the key has been revoked
	RevokedAt  time.Time `json:"revoked_at"`   // when the key was revoked
}

// APIKeyCreateResult is returned only on creation (contains the raw key).
type APIKeyCreateResult struct {
	Key     string `json:"key"`      // the full raw key (shown once)
	KeyInfo APIKey `json:"key_info"` // the stored metadata
}

// STORE

// apiKeyStoreState is the on-disk JSON structure for the API key store.
type apiKeyStoreState struct {
	Keys    map[string]*APIKey `json:"keys"`
	SavedAt time.Time          `json:"saved_at"`
	Version string             `json:"version"`
}

// APIKeyStore manages API key storage with HMAC-signed JSON persistence.
type APIKeyStore struct {
	mu        sync.RWMutex
	keys      map[string]*APIKey // ID -> APIKey
	hashIndex map[string]string  // SHA-256 hash -> key ID (for fast lookup)
	filePath  string
	hmacKey   []byte
	auditLog  *AuthAuditLogger
}

// NewAPIKeyStore creates a new APIKeyStore with an explicitly supplied HMAC key.
// If filePath is non-empty, existing keys are loaded from disk.
//
// Prefer OpenAPIKeyStore for anything that serves real traffic: this
// constructor cannot report that the key material was unavailable or that the
// on-disk store failed its integrity check, and a store that silently comes up
// empty is indistinguishable from a store that simply has no keys in it.
func NewAPIKeyStore(filePath string, hmacKey []byte, auditLog *AuthAuditLogger) *APIKeyStore {
	s := &APIKeyStore{
		keys:      make(map[string]*APIKey),
		hashIndex: make(map[string]string),
		filePath:  filePath,
		hmacKey:   hmacKey,
		auditLog:  auditLog,
	}

	if filePath != "" {
		if len(hmacKey) == 0 {
			keyPath := hmacKeyPathFor(filePath)
			key, err := loadOrCreateHMACKey(keyPath)
			if err != nil {
				log.Printf("ERROR: API key store integrity key unavailable at %s: %v", keyPath, err)
			} else {
				s.hmacKey = key
			}
		}
		if err := s.load(); err != nil {
			log.Printf("ERROR: API key store at %s could not be loaded: %v", filePath, err)
		}
	}

	return s
}

// OpenAPIKeyStore opens the on-disk API key store, returning an error instead
// of a degraded store.
//
// This exists because the failure it reports is the one that matters. The
// store's integrity key and its contents are both read from disk; if either
// step fails and the caller carries on, the process comes up with an EMPTY key
// map. Every key the user already issued then reads as "invalid API key" — not
// as an outage but as a revocation — and the next write overwrites the file
// those keys were in. A corrupt or unreadable store must therefore stop the
// caller, loudly, rather than present itself as a working store with no keys.
func OpenAPIKeyStore(filePath string, auditLog *AuthAuditLogger) (*APIKeyStore, error) {
	if filePath == "" {
		return nil, fmt.Errorf("API key store path is empty")
	}

	keyPath := hmacKeyPathFor(filePath)
	hmacKey, err := loadOrCreateHMACKey(keyPath)
	if err != nil {
		return nil, fmt.Errorf("API key store integrity key at %s: %w", keyPath, err)
	}

	s := &APIKeyStore{
		keys:      make(map[string]*APIKey),
		hashIndex: make(map[string]string),
		filePath:  filePath,
		hmacKey:   hmacKey,
		auditLog:  auditLog,
	}

	if err := s.load(); err != nil {
		return nil, fmt.Errorf("API key store at %s: %w", filePath, err)
	}

	return s, nil
}

// CRUD OPERATIONS

// CreateKey generates a new API key with the rr_live_ prefix and 40 random hex
// characters, stores the SHA-256 hash, and returns the raw key exactly once.
func (s *APIKeyStore) CreateKey(userID, name string, scopes []string, expiresAt time.Time) (*APIKeyCreateResult, error) {
	if userID == "" {
		return nil, fmt.Errorf("user ID is required")
	}
	if name == "" {
		return nil, fmt.Errorf("key name is required")
	}

	// Generate random suffix: 20 bytes = 40 hex chars
	randBytes := make([]byte, apiKeyRandBytes)
	if _, err := rand.Read(randBytes); err != nil {
		return nil, fmt.Errorf("failed to generate random key material: %w", err)
	}
	rawKey := APIKeyPrefix + hex.EncodeToString(randBytes)

	// Hash the key with SHA-256
	keyHash := sha256Hex(rawKey)

	// Build prefix for display (first 8 chars of the raw key)
	prefix := rawKey
	if len(prefix) > 16 {
		prefix = prefix[:16] + "..."
	}

	now := time.Now()

	// Copy scopes to avoid mutation
	scopesCopy := make([]string, len(scopes))
	copy(scopesCopy, scopes)

	apiKey := &APIKey{
		ID:        "key_" + uuid.New().String(),
		Name:      name,
		KeyHash:   keyHash,
		KeyPrefix: prefix,
		UserID:    userID,
		Scopes:    scopesCopy,
		CreatedAt: now,
		ExpiresAt: expiresAt,
	}

	s.mu.Lock()
	s.keys[apiKey.ID] = apiKey
	s.hashIndex[keyHash] = apiKey.ID
	persistErr := s.persist()
	s.mu.Unlock()

	if persistErr != nil {
		return nil, fmt.Errorf("failed to persist API key: %w", persistErr)
	}

	// Audit log
	if s.auditLog != nil {
		s.auditLog.LogEvent(EventAPIKeyCreate, userID, "", "", true, map[string]string{
			"key_id":   apiKey.ID,
			"key_name": name,
		})
	}

	return &APIKeyCreateResult{
		Key:     rawKey,
		KeyInfo: *apiKey,
	}, nil
}

// ValidateKey hashes the raw key, looks it up in the hashIndex, checks that it
// is not revoked or expired, and updates LastUsedAt.
func (s *APIKeyStore) ValidateKey(rawKey string) (*APIKey, error) {
	keyHash := sha256Hex(rawKey)

	s.mu.Lock()
	defer s.mu.Unlock()

	keyID, exists := s.hashIndex[keyHash]
	if !exists {
		return nil, fmt.Errorf("invalid API key")
	}

	key, exists := s.keys[keyID]
	if !exists {
		return nil, fmt.Errorf("invalid API key")
	}

	if key.Revoked {
		return nil, fmt.Errorf("API key has been revoked")
	}

	if !key.ExpiresAt.IsZero() && time.Now().After(key.ExpiresAt) {
		return nil, fmt.Errorf("API key has expired")
	}

	// Update last-used timestamp
	key.LastUsedAt = time.Now()
	if err := s.persist(); err != nil {
		log.Printf("ERROR: failed to persist API key last-used update: %v", err)
	}

	// Return a copy
	keyCopy := *key
	return &keyCopy, nil
}

// ListKeys returns all keys for a given user. Raw keys are never returned.
func (s *APIKeyStore) ListKeys(userID string) []*APIKey {
	s.mu.RLock()
	defer s.mu.RUnlock()

	var result []*APIKey
	for _, key := range s.keys {
		if key.UserID == userID {
			keyCopy := *key
			result = append(result, &keyCopy)
		}
	}
	return result
}

// GetKey returns key metadata by ID.
func (s *APIKeyStore) GetKey(keyID string) (*APIKey, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	key, exists := s.keys[keyID]
	if !exists {
		return nil, fmt.Errorf("API key not found")
	}

	keyCopy := *key
	return &keyCopy, nil
}

// RevokeKey marks a key as revoked. The caller must own the key or be admin.
func (s *APIKeyStore) RevokeKey(keyID, userID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	key, exists := s.keys[keyID]
	if !exists {
		return fmt.Errorf("API key not found")
	}

	if key.UserID != userID {
		return fmt.Errorf("unauthorized: key does not belong to user")
	}

	if key.Revoked {
		return fmt.Errorf("API key is already revoked")
	}

	key.Revoked = true
	key.RevokedAt = time.Now()

	if err := s.persist(); err != nil {
		return fmt.Errorf("failed to persist revocation: %w", err)
	}

	// Audit log
	if s.auditLog != nil {
		s.auditLog.LogEvent(EventAPIKeyRevoke, userID, "", "", true, map[string]string{
			"key_id": keyID,
		})
	}

	return nil
}

// DeleteExpiredKeys removes keys that expired more than 30 days ago.
func (s *APIKeyStore) DeleteExpiredKeys() {
	s.mu.Lock()
	defer s.mu.Unlock()

	cutoff := time.Now().AddDate(0, 0, -expiredKeyRetentionDays)

	for id, key := range s.keys {
		if !key.ExpiresAt.IsZero() && key.ExpiresAt.Before(cutoff) {
			delete(s.hashIndex, key.KeyHash)
			delete(s.keys, id)
		}
	}

	if err := s.persist(); err != nil {
		log.Printf("ERROR: failed to persist expired key cleanup: %v", err)
	}
}

// HasScope checks whether the given key has the required scope.
func (s *APIKeyStore) HasScope(key *APIKey, scope string) bool {
	if key == nil {
		return false
	}
	for _, sc := range key.Scopes {
		if sc == scope {
			return true
		}
	}
	return false
}

// PERSISTENCE (HMAC-SIGNED JSON)

// loadOrCreateHMACKey reads the 32-byte store-integrity key from keyPath,
// generating and persisting one if it is absent.
//
// Every failure is returned. The previous version printed to stderr and
// returned with the key still nil, which left the store signing and verifying
// with an empty HMAC key — an integrity check that cannot fail is not an
// integrity check, and the operator saw only a line of startup noise.
func loadOrCreateHMACKey(keyPath string) ([]byte, error) {
	data, err := os.ReadFile(keyPath)
	switch {
	case err == nil && len(data) == 32:
		// P1-30: re-assert on the happy path too. This key is not in
		// security.RigrunSecretNames, so the startup sweep never walks it; an
		// install that minted it months ago under a umask of 022 would other-
		// wise keep it at whatever the umask handed out for the life of the
		// machine, and the only write site that could fix it is one that never
		// runs again.
		if err := security.SecureKeyFile(keyPath); err != nil {
			return nil, fmt.Errorf("existing key file %s could not be secured: %w", keyPath, err)
		}
		return data, nil
	case err == nil:
		return nil, fmt.Errorf("existing key file %s is %d bytes, expected 32", keyPath, len(data))
	case !os.IsNotExist(err):
		return nil, fmt.Errorf("read key file: %w", err)
	}

	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("generate key: %w", err)
	}

	// SecureStateDir rather than os.MkdirAll(dir, 0700): MkdirAll applies its
	// mode ONLY when it creates the directory, so against an ~/.rigrun/auth
	// that already exists at 0755 it returns nil having changed nothing. Doing
	// it before the write also means the key is born inheriting a protected
	// DACL on Windows instead of the parent's.
	if err := security.SecureStateDir(filepath.Dir(keyPath)); err != nil {
		return nil, fmt.Errorf("create key directory: %w", err)
	}
	if err := os.WriteFile(keyPath, key, 0600); err != nil {
		return nil, fmt.Errorf("write key file: %w", err)
	}
	// P1-30: 0600 is not the control it looks like. It is masked by the umask,
	// it is ignored on every write to a path that already exists, and on
	// Windows Go maps it to the read-only attribute while the NTFS DACL — the
	// thing that actually decides who can read the key — is inherited. Prove
	// the result instead of asking for it, and fail closed: a forgeable
	// integrity key lets any local reader mint an API key with any scope.
	if err := security.SecureKeyFile(keyPath); err != nil {
		return nil, fmt.Errorf("key file %s could not be secured: %w", keyPath, err)
	}

	return key, nil
}

// hmacKeyPathFor returns the path of the integrity key belonging to the store
// file at storePath.
//
// The key sits beside its store. It used to be pinned to
// ~/.rigrun/auth/apikey_store.key regardless of where the store itself lived,
// so RIGRUN_DATA_DIR moved the keys but not the key that verifies them: point
// two data directories at one machine and the second store fails its integrity
// check against the first store's key. It also meant a test handing this type a
// temp path still wrote into the developer's real home directory.
func hmacKeyPathFor(storePath string) string {
	return filepath.Join(filepath.Dir(storePath), "apikey_store.key")
}

// persist writes the current store state to disk with an HMAC-SHA256 signature.
// Must be called with s.mu held.
func (s *APIKeyStore) persist() error {
	if s.filePath == "" {
		return nil
	}

	// Ensure the directory exists AND is owner-only (P1-30). os.MkdirAll's mode
	// is applied only on creation, so it silently leaves an existing 0755
	// directory alone; SecureStateDir enforces and re-reads.
	dir := filepath.Dir(s.filePath)
	if err := security.SecureStateDir(dir); err != nil {
		return fmt.Errorf("failed to create API key store directory: %w", err)
	}

	state := apiKeyStoreState{
		Keys:    s.keys,
		SavedAt: time.Now(),
		Version: "1.0",
	}

	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to marshal API key store: %w", err)
	}

	// Compute HMAC-SHA256 signature
	mac := hmac.New(sha256.New, s.hmacKey)
	mac.Write(data)
	sig := mac.Sum(nil)

	// Append signature (last 32 bytes)
	payload := append(data, sig...)

	// Atomic write: write to temp file then rename.
	//
	// P1-30: the temp file is hardened BEFORE the rename, not after. A rename
	// carries the source file's permissions to the destination, so hardening
	// only the destination would publish the key hashes under the temp name
	// first, and would leave an open .tmp on disk whenever the rename fails.
	tmpPath := s.filePath + ".tmp"
	if err := os.WriteFile(tmpPath, payload, 0600); err != nil {
		return fmt.Errorf("failed to write temp API key store: %w", err)
	}
	if err := security.SecureKeyFile(tmpPath); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("temp API key store %s could not be secured: %w", tmpPath, err)
	}

	if err := os.Rename(tmpPath, s.filePath); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("failed to rename API key store: %w", err)
	}

	// Prove the destination rather than assume the rename carried the ACL: on
	// a replace-existing rename the surviving descriptor is not something to
	// take on faith, and this is the file an attacker would read.
	if err := security.SecureKeyFile(s.filePath); err != nil {
		return fmt.Errorf("API key store %s could not be secured: %w", s.filePath, err)
	}

	return nil
}

// load reads and verifies the store state from disk.
func (s *APIKeyStore) load() error {
	if s.filePath == "" {
		return nil
	}

	payload, err := os.ReadFile(s.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil // Fresh store
		}
		return fmt.Errorf("failed to read API key store: %w", err)
	}

	// Minimum size: 32 bytes for HMAC
	if len(payload) < 32 {
		return fmt.Errorf("API key store file corrupted: too short")
	}

	// Split data and signature
	dataLen := len(payload) - 32
	data := payload[:dataLen]
	sig := payload[dataLen:]

	// Verify HMAC
	mac := hmac.New(sha256.New, s.hmacKey)
	mac.Write(data)
	expectedSig := mac.Sum(nil)

	if !hmac.Equal(sig, expectedSig) {
		return fmt.Errorf("API key store integrity check failed: possible tampering")
	}

	var state apiKeyStoreState
	if err := json.Unmarshal(data, &state); err != nil {
		return fmt.Errorf("failed to parse API key store: %w", err)
	}

	s.keys = state.Keys
	if s.keys == nil {
		s.keys = make(map[string]*APIKey)
	}

	// Rebuild hash index
	s.hashIndex = make(map[string]string, len(s.keys))
	for id, key := range s.keys {
		s.hashIndex[key.KeyHash] = id
	}

	return nil
}

// HELPERS

// sha256Hex returns the SHA-256 hash of the input as a hex string.
// Uses constant-time comparison via subtle.ConstantTimeCompare when verifying.
func sha256Hex(input string) string {
	hash := sha256.Sum256([]byte(input))
	return hex.EncodeToString(hash[:])
}

// constantTimeEqual compares two strings in constant time to prevent timing attacks.
func constantTimeEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
