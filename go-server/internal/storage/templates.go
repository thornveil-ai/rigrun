// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// TEMPLATE TYPE

// Template represents a conversation template with a pre-configured system prompt.
type Template struct {
	ID           string   `json:"id"`
	Title        string   `json:"title"`
	Description  string   `json:"description,omitempty"`
	SystemPrompt string   `json:"system_prompt"`
	Tags         []string `json:"tags,omitempty"`

	// Model the template starts its conversations on, e.g. "gemma4:26b".
	// Empty means the conversation is created on "auto" and routing decides.
	//
	// P3-147: "Use as Template" produced a template carrying nothing but a
	// boilerplate sentence NAMING the conversation it came from -- no system
	// prompt, no model, no style. A template that does not carry the setup of
	// the conversation it was made from is not a template of it.
	Model string `json:"model,omitempty"`

	// Classification the template's conversations are created at, e.g. "cui".
	// Empty means the caller's default applies.
	//
	// P3-147: a template-created conversation came out UNCLASSIFIED even with
	// Settings -> Default classification set to CUI, and was then shareable and
	// exportable without a passphrase. A template made from a CUI conversation
	// carries that marking forward rather than laundering it.
	Classification string `json:"classification,omitempty"`

	UserID    string    `json:"user_id"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// TEMPLATE STORE

// TemplateStore handles template persistence with file-based JSON storage.
type TemplateStore struct {
	BaseDir string
	mu      sync.RWMutex
}

// NewTemplateStore creates a new template store with default directory.
//
// ~/.rigrun/templates is this store's directory alone as of P0-36.
// chat.FileTemplateStore used to resolve the same path with an incompatible
// schema; it writes ~/.rigrun/prompt-templates now.
func NewTemplateStore() (*TemplateStore, error) {
	baseDir, err := envutil.DataPath("templates")
	if err != nil {
		return nil, err
	}
	return NewTemplateStoreWithDir(baseDir)
}

// NewTemplateStoreWithDir creates a template store with a custom directory.
//
// SecureStateDir rather than os.MkdirAll(baseDir, 0700): the 0700 argument was
// never what landed on disk. MkdirAll's mode applies only when it CREATES the
// directory, and in a default install cmd/serve built the other template store
// first (main.go:180), which created ~/.rigrun/templates at 0755 -- so this
// call found it already there, returned nil having changed nothing, and the
// mode requested here was silently a comment. SecureStateDir tightens an
// existing directory and reads the result back to prove it.
func NewTemplateStoreWithDir(baseDir string) (*TemplateStore, error) {
	if err := security.SecureStateDir(baseDir); err != nil {
		return nil, err
	}

	return &TemplateStore{
		BaseDir: baseDir,
	}, nil
}

// CRUD OPERATIONS

// List returns all templates for a given user, sorted by title.
func (s *TemplateStore) List(userID string) ([]Template, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	entries, err := os.ReadDir(s.BaseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []Template{}, nil
		}
		return nil, err
	}

	var templates []Template
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		id := strings.TrimSuffix(entry.Name(), ".json")
		tmpl, err := s.loadLocked(id)
		if err != nil {
			continue
		}

		if userID != "" && tmpl.UserID != userID {
			continue
		}

		templates = append(templates, *tmpl)
	}

	sort.Slice(templates, func(i, j int) bool {
		return strings.ToLower(templates[i].Title) < strings.ToLower(templates[j].Title)
	})

	return templates, nil
}

// Get retrieves a template by ID.
func (s *TemplateStore) Get(id string) (*Template, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	return s.loadLocked(id)
}

// Create persists a new template.
func (s *TemplateStore) Create(tmpl *Template) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if tmpl.ID == "" {
		id, err := generateTemplateID()
		if err != nil {
			return err
		}
		tmpl.ID = id
	}

	if strings.TrimSpace(tmpl.Title) == "" {
		return &TemplateError{Message: "template title is required"}
	}

	if strings.TrimSpace(tmpl.SystemPrompt) == "" {
		return &TemplateError{Message: "template system_prompt is required"}
	}

	now := time.Now()
	tmpl.CreatedAt = now
	tmpl.UpdatedAt = now

	return s.saveLocked(tmpl)
}

// Update persists changes to an existing template.
func (s *TemplateStore) Update(tmpl *Template) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	existing, err := s.loadLocked(tmpl.ID)
	if err != nil {
		return err
	}

	if strings.TrimSpace(tmpl.Title) == "" {
		return &TemplateError{Message: "template title is required"}
	}

	tmpl.CreatedAt = existing.CreatedAt
	tmpl.UpdatedAt = time.Now()

	return s.saveLocked(tmpl)
}

// Delete removes a template by ID.
func (s *TemplateStore) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	filePath := s.filePath(id)
	if err := os.Remove(filePath); err != nil {
		if os.IsNotExist(err) {
			return ErrTemplateNotFound
		}
		return err
	}

	return nil
}

// Search finds templates matching a query string in title or tags.
func (s *TemplateStore) Search(userID, query string) ([]Template, error) {
	all, err := s.List(userID)
	if err != nil {
		return nil, err
	}

	if query == "" {
		return all, nil
	}

	queryLower := strings.ToLower(query)
	var results []Template

	for _, tmpl := range all {
		// Match title
		if strings.Contains(strings.ToLower(tmpl.Title), queryLower) {
			results = append(results, tmpl)
			continue
		}

		// Match description
		if strings.Contains(strings.ToLower(tmpl.Description), queryLower) {
			results = append(results, tmpl)
			continue
		}

		// Match tags
		for _, tag := range tmpl.Tags {
			if strings.Contains(strings.ToLower(tag), queryLower) {
				results = append(results, tmpl)
				break
			}
		}
	}

	return results, nil
}

// AdoptLegacyTemplates reassigns pre-authentication templates to userID and
// returns the number adopted.
//
// FINISH.md P3-124, found while tracing P3-217's ownership question through the
// template routes. Conversations and shares each got one of these -- P0-113's
// AdoptLegacyShares and ChatStore.AdoptLegacyConversations, both called from
// cmd/serve when authentication is switched on -- and templates, which are
// owned the same way and filtered the same way, never did.
//
// The symptom is the one AdoptLegacyConversations' comment names: "the update
// deleted my chats", except for templates, and it is worse here because it is
// silent. TemplateStore.List skips any row whose UserID does not match the
// caller, and handleGetTemplateV1's ownership check reports a template the
// caller does not own as NOT FOUND rather than forbidden -- deliberately, so
// that 403 cannot confirm an id exists. So the moment a user's install acquires
// a real account, every template they wrote beforehand stops being listed, and
// asking for one by id answers 404. Nothing is deleted; it is simply
// unreachable, with no error to search for.
//
// NOT caused by P3-217. Under -no-auth the middleware supplies the subject
// "dev" and always has, so a local install's templates are owned by "dev" and
// still match; the marker httputil.GetUserID now returns for a request with no
// claims at all never reaches a create path. The gap is older than that change
// and independent of it -- it opens on the transition to authentication, which
// is exactly when the other two passes run.
//
// The placeholder set is chat.LegacyUnauthenticatedOwners, restated rather than
// imported, for the reason AdoptLegacyShares gives: internal/storage does not
// depend on internal/chat, and one shared three-element slice does not justify
// that edge. These values can never be a real account, so claiming them cannot
// take one person's template and hand it to another.
//
// Safe on every startup: an adopted template no longer matches. Unreadable rows
// are skipped rather than rewritten, matching both sibling passes -- a
// migration that destroys what it cannot parse is worse than one that leaves it
// alone.
func (s *TemplateStore) AdoptLegacyTemplates(userID string) (int, error) {
	if strings.TrimSpace(userID) == "" {
		return 0, &TemplateError{Message: "refusing to adopt templates to an empty user id"}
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
		tmpl, err := s.loadLocked(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil {
			continue
		}
		if !legacy[tmpl.UserID] {
			continue
		}
		tmpl.UserID = userID
		if err := s.saveLocked(tmpl); err != nil {
			continue
		}
		adopted++
	}
	return adopted, nil
}

// INTERNAL HELPERS

// loadLocked loads a template from disk (caller must hold lock).
func (s *TemplateStore) loadLocked(id string) (*Template, error) {
	filePath := s.filePath(id)
	data, err := os.ReadFile(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrTemplateNotFound
		}
		return nil, err
	}

	var tmpl Template
	if err := json.Unmarshal(data, &tmpl); err != nil {
		return nil, err
	}

	return &tmpl, nil
}

// saveLocked writes a template to disk atomically (caller must hold lock).
func (s *TemplateStore) saveLocked(tmpl *Template) error {
	data, err := json.MarshalIndent(tmpl, "", "  ")
	if err != nil {
		return err
	}

	return util.AtomicWriteFile(s.filePath(tmpl.ID), data, 0600)
}

// filePath returns the file path for a template ID.
func (s *TemplateStore) filePath(id string) string {
	return filepath.Join(s.BaseDir, id+".json")
}

// generateTemplateID creates a unique template ID.
//
// P0-260. The fallback this replaced was fmt.Sprintf("tmpl_%x", time.Now().UnixNano()).
// time.Now().UnixNano() is NOT a nanosecond clock on Windows, the platform this
// product ships on: measured on the development box it advances in 0.500 ms
// steps, and 200,000 consecutive calls returned FIVE distinct values. Every
// template created inside one 0.5 ms window would have received the SAME id, and
// filePath() turns an id straight into a file name -- so the second one
// overwrites the first on disk. This class was a collision bug, not only a
// predictability one.
func generateTemplateID() (string, error) {
	bytes := make([]byte, 8)
	if _, err := randRead(bytes); err != nil {
		return "", fmt.Errorf("cannot mint a template id: the system entropy source failed: %w", err)
	}
	return "tmpl_" + hex.EncodeToString(bytes), nil
}

// ERRORS

// ErrTemplateNotFound is returned when a template does not exist.
var ErrTemplateNotFound = &TemplateError{Message: "template not found"}

// TemplateError represents a template-related error.
type TemplateError struct {
	Message string
}

// Error implements the error interface.
func (e *TemplateError) Error() string {
	return e.Message
}

// Is implements errors.Is support.
func (e *TemplateError) Is(target error) bool {
	t, ok := target.(*TemplateError)
	if !ok {
		return false
	}
	return e.Message == t.Message
}
