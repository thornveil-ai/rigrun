// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/util"
	"golang.org/x/crypto/bcrypt"
)

// SHARE TYPE

// Share represents a shared conversation link.
type Share struct {
	ID             string     `json:"id"` // 16-byte hex public share ID
	ConversationID string     `json:"conversation_id"`
	UserID         string     `json:"user_id"`
	PasswordHash   string     `json:"password_hash,omitempty"` // bcrypt hash, optional
	ExpiresAt      *time.Time `json:"expires_at,omitempty"`
	Permissions    string     `json:"permissions"` // "view_only"
	CreatedAt      time.Time  `json:"created_at"`
	AccessCount    int        `json:"access_count"`
}

// SHARE STORE

// ShareStore handles share persistence with file-based JSON storage.
type ShareStore struct {
	BaseDir string
	mu      sync.RWMutex
}

// NewShareStore creates a new share store with default directory.
func NewShareStore() (*ShareStore, error) {
	baseDir, err := envutil.DataPath("shares")
	if err != nil {
		return nil, err
	}
	return NewShareStoreWithDir(baseDir)
}

// NewShareStoreWithDir creates a share store with a custom directory.
func NewShareStoreWithDir(baseDir string) (*ShareStore, error) {
	if err := os.MkdirAll(baseDir, 0700); err != nil {
		return nil, err
	}

	return &ShareStore{
		BaseDir: baseDir,
	}, nil
}

// CRUD OPERATIONS

// Create persists a new share. If password is non-empty, it will be bcrypt hashed.
func (s *ShareStore) Create(share *Share, password string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	// Generate share ID (16-byte hex = 32 chars)
	if share.ID == "" {
		id, err := generateShareID()
		if err != nil {
			return err
		}
		share.ID = id
	}

	// Hash password if provided
	if password != "" {
		hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
		if err != nil {
			return err
		}
		share.PasswordHash = string(hash)
	}

	if share.Permissions == "" {
		share.Permissions = "view_only"
	}

	share.CreatedAt = time.Now()
	share.AccessCount = 0

	return s.saveLocked(share)
}

// Get retrieves a share by its internal ID.
func (s *ShareStore) Get(id string) (*Share, error) {
	if err := ValidateID(id); err != nil {
		return nil, ErrShareNotFound
	}
	s.mu.RLock()
	defer s.mu.RUnlock()

	return s.loadLocked(id)
}

// GetByConversationID finds a share for a specific conversation.
func (s *ShareStore) GetByConversationID(conversationID string) (*Share, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	entries, err := os.ReadDir(s.BaseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrShareNotFound
		}
		return nil, err
	}

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		id := strings.TrimSuffix(entry.Name(), ".json")
		share, err := s.loadLocked(id)
		if err != nil {
			continue
		}

		if share.ConversationID == conversationID {
			return share, nil
		}
	}

	return nil, ErrShareNotFound
}

// ListByConversationID returns all non-expired shares for a specific conversation.
func (s *ShareStore) ListByConversationID(conversationID string) ([]*Share, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	entries, err := os.ReadDir(s.BaseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []*Share{}, nil
		}
		return nil, err
	}

	var shares []*Share
	now := time.Now()

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		id := strings.TrimSuffix(entry.Name(), ".json")
		share, err := s.loadLocked(id)
		if err != nil {
			continue
		}

		if share.ConversationID != conversationID {
			continue
		}

		// Skip expired shares
		if share.ExpiresAt != nil && now.After(*share.ExpiresAt) {
			continue
		}

		shares = append(shares, share)
	}

	return shares, nil
}

// Delete removes a share by ID.
func (s *ShareStore) Delete(id string) error {
	if err := ValidateID(id); err != nil {
		return ErrShareNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	filePath := s.filePath(id)
	if err := os.Remove(filePath); err != nil {
		if os.IsNotExist(err) {
			return ErrShareNotFound
		}
		return err
	}

	return nil
}

// AdoptLegacyShares reassigns pre-authentication shares to userID and returns
// the number adopted.
//
// P0-113. handleDeleteShare's ownership check used to exempt the caller
// "anonymous"; removing that exemption without this pass would have made a real
// user's problem worse rather than better. A share written before the desktop
// authenticated carries a placeholder owner, so once the check is enforced
// against a real account:
//
//	GET    /share/<id>                         200 -- still live, to anyone
//	GET    /v1/conversations/<cid>/share       []  -- owner cannot see it
//	DELETE /v1/conversations/<cid>/share/<id>  404 -- owner cannot revoke it
//
// which was reproduced live against the running binary before this function
// existed. That is exactly the outcome 31C's "a share with no recorded owner is
// still shown" allowance was written to prevent -- a live credential its owner
// can no longer reach -- and it applies to the named placeholders as much as to
// the empty one.
//
// The placeholder set is chat.LegacyUnauthenticatedOwners, restated rather than
// imported: internal/storage does not depend on internal/chat, and adding that
// edge to share a three-element slice is the more expensive coupling. Same list,
// same reason -- these values can never be a real account, so claiming them
// cannot take one person's share and hand it to another.
//
// Safe on every startup: an adopted share no longer matches.
func (s *ShareStore) AdoptLegacyShares(userID string) (int, error) {
	if strings.TrimSpace(userID) == "" {
		return 0, &ShareError{Message: "refusing to adopt shares to an empty user id"}
	}

	legacy := map[string]bool{"anonymous": true, "dev": true, "": true}

	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := os.ReadDir(s.BaseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	adopted := 0
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		share, err := s.loadLocked(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil {
			// Unreadable rows are left untouched, matching
			// ChatStore.AdoptLegacyConversations: a migration that deletes what
			// it cannot parse is worse than one that skips it.
			continue
		}
		if !legacy[share.UserID] {
			continue
		}
		share.UserID = userID
		if err := s.saveLocked(share); err != nil {
			continue
		}
		adopted++
	}
	return adopted, nil
}

// IsExpired checks if a share has expired.
func (s *ShareStore) IsExpired(share *Share) bool {
	if share.ExpiresAt == nil {
		return false
	}
	return time.Now().After(*share.ExpiresAt)
}

// IncrementAccess increments the access count for a share.
func (s *ShareStore) IncrementAccess(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	share, err := s.loadLocked(id)
	if err != nil {
		return err
	}

	share.AccessCount++
	return s.saveLocked(share)
}

// VerifyPassword checks if the provided password matches the share's hash.
// Returns true if no password is set on the share, or if the password matches.
func (s *ShareStore) VerifyPassword(share *Share, password string) bool {
	if share.PasswordHash == "" {
		return true // No password required
	}
	if password == "" {
		return false // Password required but not provided
	}
	err := bcrypt.CompareHashAndPassword([]byte(share.PasswordHash), []byte(password))
	return err == nil
}

// INTERNAL HELPERS

// loadLocked loads a share from disk (caller must hold lock).
func (s *ShareStore) loadLocked(id string) (*Share, error) {
	filePath := s.filePath(id)
	data, err := os.ReadFile(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrShareNotFound
		}
		return nil, err
	}

	var share Share
	if err := json.Unmarshal(data, &share); err != nil {
		return nil, err
	}

	return &share, nil
}

// saveLocked writes a share to disk atomically (caller must hold lock).
func (s *ShareStore) saveLocked(share *Share) error {
	data, err := json.MarshalIndent(share, "", "  ")
	if err != nil {
		return err
	}

	return util.AtomicWriteFile(s.filePath(share.ID), data, 0600)
}

// filePath returns the file path for a share ID.
func (s *ShareStore) filePath(id string) string {
	return filepath.Join(s.BaseDir, id+".json")
}

// generateShareID creates a 16-byte hex share ID.
//
// P0-260, and this is the SHARPEST site in the whole sweep even though the
// ledger row does not name it. The share id is not a label: server.go:1107
// registers "GET /share/{shareId}" as a PUBLIC viewer with no auth, so this
// string is the entire authentication for reading somebody's conversation.
//
// The fallback it replaces was fmt.Sprintf("%x", time.Now().UnixNano()) -- the
// bare wall clock, with no prefix, in the same 32-character shape as the real
// thing. Two separate failures at once:
//
//   - PREDICTABLE. Anyone who knows roughly when a conversation was shared can
//     enumerate the id, and the endpoint requires nothing else.
//   - COLLIDING. time.Now().UnixNano() is not a nanosecond clock on Windows:
//     measured on the development box it advances in 0.500 ms steps, and
//     200,000 consecutive calls returned FIVE distinct values. Two shares
//     created in one window get one id, so the second share's link resolves to
//     the FIRST user's conversation.
//
// There is no id worth minting here when the entropy source is down.
func generateShareID() (string, error) {
	bytes := make([]byte, 16)
	if _, err := randRead(bytes); err != nil {
		return "", fmt.Errorf("cannot mint a share id: the system entropy source failed: %w", err)
	}
	return hex.EncodeToString(bytes), nil
}

// randRead is crypto/rand.Read behind a seam, so the entropy-failure branches
// in this package are REACHABLE from a test rather than only assertable by
// reading the source. Unexported and never reassigned outside _test.go.
var randRead = rand.Read

// ERRORS

// ErrShareNotFound is returned when a share does not exist.
var ErrShareNotFound = &ShareError{Message: "share not found"}

// ErrShareExpired is returned when a share has expired.
var ErrShareExpired = &ShareError{Message: "share has expired"}

// ErrSharePasswordRequired is returned when a password is required but not provided.
var ErrSharePasswordRequired = &ShareError{Message: "password required"}

// ShareError represents a share-related error.
type ShareError struct {
	Message string
}

// Error implements the error interface.
func (e *ShareError) Error() string {
	return e.Message
}

// Is implements errors.Is support.
func (e *ShareError) Is(target error) bool {
	t, ok := target.(*ShareError)
	if !ok {
		return false
	}
	return e.Message == t.Message
}
