// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// CONSTANTS

const (
	// MaxTemplateContentLength is the maximum length for template content.
	MaxTemplateContentLength = 50000

	// MaxTemplateNameLength is the maximum length for a template name.
	MaxTemplateNameLength = 200
)

// ERRORS

var (
	// ErrTemplateNotFound is returned when a template does not exist.
	ErrTemplateNotFound = errors.New("template not found")

	// ErrBuiltinTemplate is returned when attempting to modify a built-in template.
	ErrBuiltinTemplate = errors.New("cannot modify built-in template")

	// ErrMissingVariable is returned when a required template variable is not provided.
	ErrMissingVariable = errors.New("missing required template variable")
)

// TEMPLATE TYPES

// Template represents a reusable prompt template.
type Template struct {
	ID          string             `json:"id"`
	Name        string             `json:"name"`
	Description string             `json:"description,omitempty"`
	Content     string             `json:"content"`
	Variables   []TemplateVariable `json:"variables,omitempty"`
	Category    string             `json:"category,omitempty"`
	IsBuiltin   bool               `json:"is_builtin"`
	CreatedAt   time.Time          `json:"created_at"`
	UpdatedAt   time.Time          `json:"updated_at"`

	// UserID is who this template belongs to. P0-1540.
	//
	// It did not exist, and that absence was the whole of the defect: the six
	// /api/v1/templates handlers over this store had NO authorization of any
	// kind -- `GET /api/v1/templates` called List() with no user at all, and
	// `GET /api/v1/templates/{id}` served any template to anyone holding its
	// id, while the storage.TemplateStore family one prefix away 404s a
	// non-owner on exactly those verbs. There was no field to scope BY, so the
	// scoping could not have been written even had someone tried.
	//
	// The store does NOT enforce it. The handlers do, through
	// ownedChatTemplate, which is the same division storage.TemplateStore's
	// ownedTemplate uses for Get/Update/Delete -- the authorization decision
	// stays in one readable place beside the response it writes, and the
	// TemplateStore interface (which other code could implement) does not grow
	// a parameter that only one caller can supply.
	//
	// A template already on disk carries no `user_id` and so decodes to "".
	// That is UNCLAIMED and is served to nobody: getUserID never returns "" --
	// its floor is httputil.Unauthenticated -- so an empty owner matches no
	// caller. Fail-closed is deliberate. Serving an ownerless template to
	// whoever asks first is the defect being fixed, and `prompt-templates/` is
	// a directory created empty by the P0-36 split whose only writer is a route
	// family with no caller, so in practice the set is empty. It is counted and
	// logged by handleListTemplates rather than silently dropped.
	UserID string `json:"user_id,omitempty"`
}

// TemplateVariable defines a variable placeholder within a template.
type TemplateVariable struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Default     string `json:"default,omitempty"`
	Required    bool   `json:"required"`
}

// TEMPLATE STORE INTERFACE

// TemplateStore defines the persistence interface for templates.
type TemplateStore interface {
	List() ([]*Template, error)
	Get(id string) (*Template, error)
	Create(tmpl *Template) error
	Update(tmpl *Template) error
	Delete(id string) error
}

// FILE TEMPLATE STORE

// FileTemplateStore persists templates as JSON files in a directory.
type FileTemplateStore struct {
	baseDir string
	mu      sync.RWMutex
}

// DIRECTORY LAYOUT
//
// P0-36. This store and storage.TemplateStore both resolved
// ~/.rigrun/templates in a default install, and they do not agree on what a
// template file contains: this one writes name/content/variables, that one
// writes title/system_prompt/tags/user_id. Neither reads the other's shape, so
// json.Unmarshal succeeds against a foreign file and produces a template whose
// every meaningful field is the zero value -- a nameless, contentless entry in
// the list, and an ID that the other store's Update will happily overwrite with
// the wrong schema. Nothing errors. That is the whole failure: two writers, one
// directory, and silence.
//
// They are not the same feature and merging them would lose fields on both
// sides -- this one has variable interpolation and built-ins, that one has
// system prompts, tags, an owner, and "start a conversation from this". So they
// get a directory each. ~/.rigrun/templates stays with storage.TemplateStore,
// which is where the only known client (the desktop template picker, via
// /v1/templates) already points and what every template on disk today is
// written in. Prompt templates move here.
const (
	// legacyTemplateDirName is the shared directory this store used to write.
	// It belongs to storage.TemplateStore now; the only thing this package
	// does with it is migrate its own files out, once.
	legacyTemplateDirName = "templates"

	// promptTemplateDirName is this store's own directory under ~/.rigrun.
	promptTemplateDirName = "prompt-templates"
)

// NewFileTemplateStore creates a FileTemplateStore under envutil.DataDir --
// $RIGRUN_DATA_DIR/prompt-templates when the variable is set,
// ~/.rigrun/prompt-templates otherwise (P5-26) -- migrating any prompt
// templates left behind in the previously shared templates/ directory.
func NewFileTemplateStore() (*FileTemplateStore, error) {
	rigrunDir, err := envutil.DataDir()
	if err != nil {
		return nil, err
	}
	baseDir := filepath.Join(rigrunDir, promptTemplateDirName)

	store, err := NewFileTemplateStoreWithDir(baseDir)
	if err != nil {
		return nil, err
	}

	moved, conflicts, err := MigrateLegacyPromptTemplates(filepath.Join(rigrunDir, legacyTemplateDirName), baseDir)
	if err != nil {
		return nil, err
	}
	if moved > 0 {
		log.Printf("TEMPLATES | migrated %d prompt template(s) out of ~/.rigrun/%s into ~/.rigrun/%s", moved, legacyTemplateDirName, promptTemplateDirName)
	}
	for _, id := range conflicts {
		log.Printf("TEMPLATES | prompt template %s already exists in ~/.rigrun/%s; the copy in ~/.rigrun/%s was left in place and is not served", id, promptTemplateDirName, legacyTemplateDirName)
	}

	return store, nil
}

// NewFileTemplateStoreWithDir creates a FileTemplateStore with a custom directory.
//
// SecureStateDir rather than os.MkdirAll(baseDir, 0755): the 0755 was the
// second half of P0-36. MkdirAll applies its mode only when it CREATES the
// directory, so whichever of the two stores cmd/serve built first decided the
// mode for both, and cmd/serve builds this one first (main.go:180). The
// directory now ends up owner-only whether or not it already existed, and
// SecureStateDir proves it by reading the result back.
func NewFileTemplateStoreWithDir(baseDir string) (*FileTemplateStore, error) {
	if err := security.SecureStateDir(baseDir); err != nil {
		return nil, err
	}
	return &FileTemplateStore{baseDir: baseDir}, nil
}

// MigrateLegacyPromptTemplates moves this store's own files out of the
// directory it used to share with storage.TemplateStore.
//
// It moves a file only when the JSON is unambiguously a prompt template: it has
// content, and it has none of the fields that would make it a conversation
// template. Anything else -- a conversation template, an empty object, a file
// that carries both shapes, anything that will not parse -- is left exactly
// where it is and untouched. Getting this wrong in the permissive direction
// would relocate the user's real templates out from under the store that serves
// them, which is a worse bug than the one being fixed.
//
// The move is copy-then-delete, and the delete happens only after the copy has
// landed. An ID that already exists in destDir is not overwritten: the legacy
// file stays put and its ID is returned in conflicts for the caller to report.
func MigrateLegacyPromptTemplates(legacyDir, destDir string) (moved int, conflicts []string, err error) {
	if legacyDir == destDir {
		return 0, nil, fmt.Errorf("refusing to migrate %s onto itself", legacyDir)
	}

	entries, err := os.ReadDir(legacyDir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil, nil
		}
		return 0, nil, err
	}

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		srcPath := filepath.Join(legacyDir, entry.Name())
		data, readErr := os.ReadFile(srcPath)
		if readErr != nil {
			continue
		}

		// A probe carrying BOTH schemas' discriminating fields, so the
		// decision is made on what the bytes actually say rather than on
		// whether one of the two shapes happened to parse.
		var probe struct {
			Content      string `json:"content"`
			Name         string `json:"name"`
			Title        string `json:"title"`
			SystemPrompt string `json:"system_prompt"`
			UserID       string `json:"user_id"`
		}
		if json.Unmarshal(data, &probe) != nil {
			continue
		}
		isPromptTemplate := probe.Content != "" &&
			probe.Title == "" && probe.SystemPrompt == "" && probe.UserID == ""
		if !isPromptTemplate {
			continue
		}

		destPath := filepath.Join(destDir, entry.Name())
		if _, statErr := os.Stat(destPath); statErr == nil {
			conflicts = append(conflicts, strings.TrimSuffix(entry.Name(), ".json"))
			continue
		}

		if writeErr := util.AtomicWriteFile(destPath, data, 0600); writeErr != nil {
			return moved, conflicts, writeErr
		}
		if rmErr := os.Remove(srcPath); rmErr != nil {
			return moved, conflicts, rmErr
		}
		moved++
	}

	return moved, conflicts, nil
}

// List returns all templates (built-in + user-created).
func (s *FileTemplateStore) List() ([]*Template, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	// Start with built-in templates
	result := builtinTemplates()

	entries, err := os.ReadDir(s.baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return result, nil
		}
		return nil, err
	}

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		data, err := os.ReadFile(filepath.Join(s.baseDir, entry.Name()))
		if err != nil {
			continue
		}

		var tmpl Template
		if err := json.Unmarshal(data, &tmpl); err != nil {
			continue
		}

		result = append(result, &tmpl)
	}

	return result, nil
}

// Get retrieves a template by ID, checking built-in templates first.
func (s *FileTemplateStore) Get(id string) (*Template, error) {
	// Check built-in templates first
	for _, tmpl := range builtinTemplates() {
		if tmpl.ID == id {
			return tmpl, nil
		}
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	data, err := os.ReadFile(s.filePath(id))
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

// Create persists a new template.
func (s *FileTemplateStore) Create(tmpl *Template) error {
	if tmpl.ID == "" {
		id, err := generateTemplateID()
		if err != nil {
			return err
		}
		tmpl.ID = id
	}

	now := time.Now()
	tmpl.CreatedAt = now
	tmpl.UpdatedAt = now
	tmpl.IsBuiltin = false

	s.mu.Lock()
	defer s.mu.Unlock()

	return s.save(tmpl)
}

// Update modifies an existing template.
func (s *FileTemplateStore) Update(tmpl *Template) error {
	// Prevent modifying built-in templates
	for _, bt := range builtinTemplates() {
		if bt.ID == tmpl.ID {
			return ErrBuiltinTemplate
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	// Verify it exists
	if _, err := os.Stat(s.filePath(tmpl.ID)); os.IsNotExist(err) {
		return ErrTemplateNotFound
	}

	tmpl.UpdatedAt = time.Now()
	return s.save(tmpl)
}

// Delete removes a template from disk.
func (s *FileTemplateStore) Delete(id string) error {
	// Prevent deleting built-in templates
	for _, bt := range builtinTemplates() {
		if bt.ID == id {
			return ErrBuiltinTemplate
		}
	}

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

// save writes a template to disk atomically.
func (s *FileTemplateStore) save(tmpl *Template) error {
	data, err := json.MarshalIndent(tmpl, "", "  ")
	if err != nil {
		return err
	}

	// 0600, not the 0644 this used to pass: a template body is a system
	// prompt, and the directory holding it is owner-only now, so a
	// world-readable file in it is just an inconsistency waiting to be
	// inherited by the next thing that copies this code.
	return util.AtomicWriteFile(s.filePath(tmpl.ID), data, 0600)
}

// BaseDir returns the directory this store owns.
//
// Exported for the P0-36 wiring test in cmd/serve, which is the only place that
// can see whether this store and storage.TemplateStore resolve the same path --
// neither package can observe the collision from inside itself.
func (s *FileTemplateStore) BaseDir() string {
	return s.baseDir
}

func (s *FileTemplateStore) filePath(id string) string {
	return filepath.Join(s.baseDir, id+".json")
}

// generateTemplateID mints a template id, or refuses.
//
// P0-260: the previous body called rand.Read(b) and IGNORED the error. Go
// leaves the destination buffer untouched when Read fails and make([]byte, 8)
// is already zeroed, so every template created after an entropy failure was
// minted as the CONSTANT "tmpl_0000000000000000". filePath() turns that id
// straight into <baseDir>/tmpl_0000000000000000.json, so the second template
// created in that state does not merely share an id -- it OVERWRITES the first
// one on disk. That is data loss, not predictability.
func generateTemplateID() (string, error) {
	b := make([]byte, 8)
	if _, err := randRead(b); err != nil {
		return "", fmt.Errorf("cannot mint a template id: the system entropy source failed: %w", err)
	}
	return "tmpl_" + hex.EncodeToString(b), nil
}

// TEMPLATE RENDERING

// RenderTemplate interpolates {{variable}} placeholders in the template content
// using the provided variables map. Variables not in the map use defaults if available,
// or return an error if they are required.
func RenderTemplate(tmpl *Template, vars map[string]string) (string, error) {
	if err := ValidateTemplate(tmpl); err != nil {
		return "", err
	}

	result := tmpl.Content

	// Check required variables are provided and apply defaults
	for _, v := range tmpl.Variables {
		placeholder := "{{" + v.Name + "}}"
		value, ok := vars[v.Name]
		if !ok || value == "" {
			if v.Required {
				return "", fmt.Errorf("%w: %s", ErrMissingVariable, v.Name)
			}
			value = v.Default
		}
		result = strings.ReplaceAll(result, placeholder, value)
	}

	return result, nil
}

// TEMPLATE VALIDATION

// ValidateTemplate checks that a template has valid fields.
func ValidateTemplate(tmpl *Template) error {
	if tmpl.Content == "" {
		return &ValidationError{Field: "content", Message: "template content is required"}
	}
	if len(tmpl.Content) > MaxTemplateContentLength {
		return &ValidationError{Field: "content", Message: fmt.Sprintf("template content must be at most %d characters", MaxTemplateContentLength)}
	}

	nameLen := utf8.RuneCountInString(tmpl.Name)
	if nameLen == 0 {
		return &ValidationError{Field: "name", Message: "template name is required"}
	}
	if nameLen > MaxTemplateNameLength {
		return &ValidationError{Field: "name", Message: fmt.Sprintf("template name must be at most %d characters", MaxTemplateNameLength)}
	}

	return nil
}

// BUILT-IN TEMPLATES

// builtinTemplates returns the set of built-in prompt templates.
func builtinTemplates() []*Template {
	now := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)

	return []*Template{
		{
			ID:          "builtin_default_chat",
			Name:        "Default Chat",
			Description: "A general-purpose chat prompt.",
			Content:     "You are a helpful assistant. {{instructions}}",
			Variables: []TemplateVariable{
				{Name: "instructions", Description: "Additional instructions for the assistant", Default: "Answer questions clearly and concisely.", Required: false},
			},
			Category:  "general",
			IsBuiltin: true,
			CreatedAt: now,
			UpdatedAt: now,
		},
		{
			ID:          "builtin_code_assistant",
			Name:        "Code Assistant",
			Description: "A programming-focused assistant.",
			Content:     "You are an expert software engineer. Language: {{language}}. {{task}}",
			Variables: []TemplateVariable{
				{Name: "language", Description: "Programming language", Default: "Go", Required: false},
				{Name: "task", Description: "The coding task or question", Default: "", Required: true},
			},
			Category:  "coding",
			IsBuiltin: true,
			CreatedAt: now,
			UpdatedAt: now,
		},
		{
			ID:          "builtin_creative_writing",
			Name:        "Creative Writing",
			Description: "A creative writing assistant.",
			Content:     "You are a creative writing assistant. Genre: {{genre}}. Tone: {{tone}}. {{prompt}}",
			Variables: []TemplateVariable{
				{Name: "genre", Description: "Writing genre", Default: "fiction", Required: false},
				{Name: "tone", Description: "Desired tone", Default: "engaging", Required: false},
				{Name: "prompt", Description: "The writing prompt", Default: "", Required: true},
			},
			Category:  "creative",
			IsBuiltin: true,
			CreatedAt: now,
			UpdatedAt: now,
		},
		{
			ID:          "builtin_technical_analysis",
			Name:        "Technical Analysis",
			Description: "A technical analysis assistant for documents and systems.",
			Content:     "You are a technical analyst. Domain: {{domain}}. Analyze the following: {{subject}}",
			Variables: []TemplateVariable{
				{Name: "domain", Description: "Technical domain", Default: "software architecture", Required: false},
				{Name: "subject", Description: "The subject to analyze", Default: "", Required: true},
			},
			Category:  "analysis",
			IsBuiltin: true,
			CreatedAt: now,
			UpdatedAt: now,
		},
	}
}
