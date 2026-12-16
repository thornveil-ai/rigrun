// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import (
	"sync"
	"time"
)

// RefreshTokenStore manages refresh tokens with rotation and compromise detection.
// Implements token reuse detection to identify potential token theft.
type RefreshTokenStore struct {
	mu     sync.RWMutex
	tokens map[string]*RefreshTokenEntry // hash -> entry
}

// RefreshTokenEntry represents a stored refresh token.
type RefreshTokenEntry struct {
	UserID    string
	Hash      string
	SessionID string
	Used      bool
	ExpiresAt time.Time
	CreatedAt time.Time
	// MFAVerified records whether the login that minted this token actually
	// completed an MFA challenge. It is a fact about the session, not about the
	// user: deriving the refreshed token's mfa claim from user.MFAEnabled meant
	// enrolling in MFA was enough to be treated as having passed it, forever.
	MFAVerified bool
}

// NewRefreshTokenStore creates a new RefreshTokenStore.
func NewRefreshTokenStore() *RefreshTokenStore {
	return &RefreshTokenStore{
		tokens: make(map[string]*RefreshTokenEntry),
	}
}

// Store adds a new refresh token to the store.
// The tokenHash should be a SHA-256 hash of the actual refresh token.
// The expiry duration is added to the current time to calculate ExpiresAt.
func (s *RefreshTokenStore) Store(userID string, tokenHash string, expiry time.Duration, mfaVerified bool) {
	s.StoreWithSession(userID, tokenHash, expiry, mfaVerified, "")
}

// StoreWithSession adds a new refresh token bound to a session ID.
func (s *RefreshTokenStore) StoreWithSession(userID string, tokenHash string, expiry time.Duration, mfaVerified bool, sessionID string) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now()
	s.tokens[tokenHash] = &RefreshTokenEntry{
		UserID:      userID,
		Hash:        tokenHash,
		SessionID:   sessionID,
		Used:        false,
		ExpiresAt:   now.Add(expiry),
		CreatedAt:   now,
		MFAVerified: mfaVerified,
	}
}

// Validate checks if a refresh token exists and is valid.
// Returns the token entry if valid, or an error if:
//   - Token not found (ErrRefreshTokenNotFound)
//   - Token has expired (ErrRefreshTokenExpired)
//   - Token was already used (ErrRefreshTokenReused) - indicates compromise
func (s *RefreshTokenStore) Validate(tokenHash string) (*RefreshTokenEntry, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	entry, exists := s.tokens[tokenHash]
	if !exists {
		return nil, ErrRefreshTokenNotFound
	}

	// Check if token has expired
	if time.Now().After(entry.ExpiresAt) {
		return nil, ErrRefreshTokenExpired
	}

	// Check if token was already used (reuse detection)
	if entry.Used {
		// This indicates a potential compromise - the token was used twice.
		// Return a shallow copy so callers can still access entry.UserID
		// for compromise revocation without mutating the stored record.
		cp := *entry
		return &cp, ErrRefreshTokenReused
	}

	cp := *entry
	return &cp, nil
}

// MarkUsed marks a refresh token as used.
// This is part of the token rotation mechanism - each refresh token can only
// be used once. Attempting to reuse a token will trigger compromise detection.
func (s *RefreshTokenStore) MarkUsed(tokenHash string) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if entry, exists := s.tokens[tokenHash]; exists {
		entry.Used = true
	}
}

// Consume atomically validates and marks a refresh token as used in a single
// lock acquisition, eliminating the TOCTOU window between Validate (RLock)
// and MarkUsed (Lock). Returns a shallow copy of the entry so callers can
// access entry.UserID for compromise revocation even on the reuse error path.
func (s *RefreshTokenStore) Consume(tokenHash string) (*RefreshTokenEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	entry, exists := s.tokens[tokenHash]
	if !exists {
		return nil, ErrRefreshTokenNotFound
	}

	if time.Now().After(entry.ExpiresAt) {
		return nil, ErrRefreshTokenExpired
	}

	if entry.Used {
		cp := *entry
		return &cp, ErrRefreshTokenReused
	}

	entry.Used = true
	cp := *entry
	return &cp, nil
}

// RevokeAllForUser removes all refresh tokens for a specific user.
// This is used when:
//   - User logs out
//   - Token reuse is detected (compromise)
//   - Password is changed
//   - Account is disabled
func (s *RefreshTokenStore) RevokeAllForUser(userID string) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for hash, entry := range s.tokens {
		if entry.UserID == userID {
			delete(s.tokens, hash)
		}
	}
}

// Cleanup removes expired tokens from the store.
// This should be called periodically to prevent memory growth.
func (s *RefreshTokenStore) Cleanup() {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now()
	for hash, entry := range s.tokens {
		if now.After(entry.ExpiresAt) {
			delete(s.tokens, hash)
		}
	}
}
