// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import (
	"sync"

	"github.com/google/uuid"
	"golang.org/x/crypto/bcrypt"
)

// User represents an authenticated user in the system.
type User struct {
	ID             string
	Username       string
	PasswordHash   string // bcrypt hash
	Role           string // "admin", "user"
	Scope          string // space-separated scopes (e.g., "read write admin")
	Classification string // "UNCLASSIFIED", "CUI", "SECRET", etc.
	RateLimitTier  string // "admin", "jwt_user", "api_key", "anonymous"
	MFASecret      string // TOTP secret (base32)
	MFAEnabled     bool
}

// UserStore manages user accounts. In-memory for now, will migrate to SQLite later.
// Thread-safe with read-write mutex for concurrent access.
type UserStore struct {
	mu      sync.RWMutex
	users   map[string]*User // username -> user
	idIndex map[string]*User // userID -> user (O(1) lookup by ID)
}

// NewUserStore creates a new in-memory user store.
func NewUserStore() *UserStore {
	return &UserStore{
		users:   make(map[string]*User),
		idIndex: make(map[string]*User),
	}
}

// CreateUser creates a new user with the given credentials and role.
// The password is hashed using bcrypt before storage.
// Returns ErrUserAlreadyExists if the username is already taken.
// CreateUser registers a user with a freshly minted ID.
func (s *UserStore) CreateUser(username, password, role string) (*User, error) {
	return s.CreateUserWithID(uuid.New().String(), username, password, role)
}

// CreateUserWithID registers a user under a caller-supplied ID.
//
// This exists for accounts that must keep the same identity across restarts.
// UserStore is in memory, so it is repopulated on every boot; an account minted
// with uuid.New() each time gets a different ID each time, and anything keyed to
// the owner -- conversations are, via UserID -- silently stops being visible
// after a restart. The local desktop owner persists its ID alongside its
// password so the same person is the same user tomorrow.
func (s *UserStore) CreateUserWithID(id, username, password, role string) (*User, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	// Check if user already exists
	if _, exists := s.users[username]; exists {
		return nil, ErrUserAlreadyExists
	}

	// Hash the password with bcrypt (cost 12 for IL5 security)
	passwordHash, err := bcrypt.GenerateFromPassword([]byte(password), 12)
	if err != nil {
		return nil, err
	}

	// Determine scope and classification based on role
	scope := "read write"
	classification := "UNCLASSIFIED"
	rateLimitTier := "jwt_user"

	if role == "admin" {
		scope = "read write admin"
		rateLimitTier = "admin"
	}

	// Create the user
	user := &User{
		ID:             id,
		Username:       username,
		PasswordHash:   string(passwordHash),
		Role:           role,
		Scope:          scope,
		Classification: classification,
		RateLimitTier:  rateLimitTier,
		MFAEnabled:     false,
	}

	s.users[username] = user
	s.idIndex[user.ID] = user
	return user, nil
}

// SeededUserID returns the STABLE user id for an account seeded from
// configuration (RIGRUN_DEMO_USER / RIGRUN_DEMO_PASS).
//
// P3-187. cmd/serve seeded that account with CreateUser, which mints a fresh
// uuid.New() every boot -- the exact failure CreateUserWithID's doc comment
// above already describes, applied to the one account a container deployment
// actually logs in as. Verified on a real container recreate against
// docker-compose.production.yml's settings: the admin token's `sub` went from
// 35a69498-7891-4f11-b983-87f91b0169a3 to 327ba810-4e15-44db-8622-ad38c94fa0d8
// across a recreate, GET /api/v1/conversations returned {"items":[],"total":0},
// and the conversation created before the recreate 404ed -- while its file was
// still on the volume, still decrypting (the background indexer read it in the
// same boot). Nothing was lost; the owner had simply been renamed out from
// under it.
//
// The id is derived from the username rather than persisted in a new file so
// there is no additional thing to lose, back up, or fail to write on a
// read-only root. Same username, same id, on any machine and after any number
// of restarts; a DIFFERENT username is a different account and gets a
// different id, which is what changing RIGRUN_DEMO_USER means.
//
// UUIDv5 over a RigRun-specific namespace, so this can never collide with an
// id minted by uuid.New() for a real registered user.
func SeededUserID(username string) string {
	return uuid.NewSHA1(seededUserNamespace, []byte(username)).String()
}

// seededUserNamespace is a fixed, arbitrary UUID scoping SeededUserID's
// derivation. It must never change: changing it renames every seeded account
// and orphans its conversations, which is the bug this function exists to fix.
var seededUserNamespace = uuid.MustParse("6f6a1a2e-1d3b-5c4f-9a7e-2b8c0d5e1f30")

// Authenticate verifies a username and password.
// Returns the user if authentication succeeds, or ErrInvalidCredentials if it fails.
// Uses constant-time comparison via bcrypt to prevent timing attacks.
func (s *UserStore) Authenticate(username, password string) (*User, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	user, exists := s.users[username]
	if !exists {
		// Return the same error as invalid password to prevent username enumeration
		return nil, ErrInvalidCredentials
	}

	// Compare password hash using bcrypt (constant-time comparison)
	err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(password))
	if err != nil {
		return nil, ErrInvalidCredentials
	}

	return user, nil
}

// GetByID retrieves a user by their ID using an O(1) indexed lookup.
// Returns ErrUserNotFound if the user does not exist.
func (s *UserStore) GetByID(userID string) (*User, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	user, exists := s.idIndex[userID]
	if !exists {
		return nil, ErrUserNotFound
	}
	return user, nil
}

// GetByUsername retrieves a user by their username.
// Returns ErrUserNotFound if the user does not exist.
func (s *UserStore) GetByUsername(username string) (*User, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	user, exists := s.users[username]
	if !exists {
		return nil, ErrUserNotFound
	}

	return user, nil
}
