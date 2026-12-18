// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// PROJECT TYPES

// Project represents a workspace for organizing conversations with custom
// instructions, classification floors, and per-project settings.
type Project struct {
	ID                  string          `json:"id"`
	Name                string          `json:"name"`
	Description         string          `json:"description,omitempty"`
	Icon                string          `json:"icon,omitempty"`
	Color               string          `json:"color,omitempty"`
	ClassificationFloor string          `json:"classification_floor"`
	CustomInstructions  string          `json:"custom_instructions,omitempty"`
	SystemPromptPrefix  string          `json:"system_prompt_prefix,omitempty"`
	Settings            ProjectSettings `json:"settings"`
	CreatedAt           time.Time       `json:"created_at"`
	UpdatedAt           time.Time       `json:"updated_at"`
	ArchivedAt          *time.Time      `json:"archived_at,omitempty"`
}

// ProjectSettings holds per-project model and inference configuration overrides.
type ProjectSettings struct {
	DefaultModel    string `json:"default_model,omitempty"`
	ThinkingEnabled *bool  `json:"thinking_enabled,omitempty"`
	ToolsEnabled    *bool  `json:"tools_enabled,omitempty"`
	MaxTokens       *int   `json:"max_tokens,omitempty"`
}

// PROJECT STORE

// ProjectStore handles project persistence with file-based JSON storage.
// Each project is stored as {baseDir}/projects/{id}.json.
type ProjectStore struct {
	baseDir string
	mu      sync.RWMutex
}

// NewProjectStore creates a project store under envutil.DataDir --
// $RIGRUN_DATA_DIR/projects when set, ~/.rigrun/projects otherwise (P5-26).
func NewProjectStore() (*ProjectStore, error) {
	baseDir, err := envutil.DataPath("projects")
	if err != nil {
		return nil, err
	}
	return NewProjectStoreWithDir(baseDir)
}

// NewProjectStoreWithDir creates a project store with a custom directory.
func NewProjectStoreWithDir(baseDir string) (*ProjectStore, error) {
	if err := os.MkdirAll(baseDir, 0700); err != nil {
		return nil, err
	}

	return &ProjectStore{
		baseDir: baseDir,
	}, nil
}

// CRUD OPERATIONS

// Create persists a new project. If the ID is empty, a new one is generated.
func (s *ProjectStore) Create(project *Project) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	// Generate ID if not set
	if project.ID == "" {
		id, err := generateProjectID()
		if err != nil {
			return err
		}
		project.ID = id
	}

	// IL5 SECURITY: Validate ID to prevent path traversal
	if err := validateProjectID(project.ID); err != nil {
		return err
	}

	// Validate name
	if strings.TrimSpace(project.Name) == "" {
		return &ProjectError{Message: "project name is required"}
	}

	// Validate classification floor.
	//
	// P3-192: defaulting an ABSENT floor is defensible HERE and only here --
	// this is a brand-new project with no prior floor, so nothing is being
	// flattened. Update() deliberately does not do the same thing; see the note
	// there for why the identical three lines are a downgrade on that path.
	if project.ClassificationFloor == "" {
		project.ClassificationFloor = DefaultClassificationFloor
	}
	if !validClassificationFloors[project.ClassificationFloor] {
		return &ProjectError{Message: fmt.Sprintf("invalid classification floor %q: valid floors are %s (lower case, exactly as spelled)", project.ClassificationFloor, classificationFloorList())}
	}

	// Check for duplicate ID on disk
	if _, err := s.loadLocked(project.ID); err == nil {
		return &ProjectError{Message: fmt.Sprintf("project with id '%s' already exists", project.ID)}
	}

	now := time.Now()
	project.CreatedAt = now
	project.UpdatedAt = now

	return s.saveLocked(project)
}

// Get retrieves a project by ID.
func (s *ProjectStore) Get(id string) (*Project, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if err := validateProjectID(id); err != nil {
		return nil, err
	}

	return s.loadLocked(id)
}

// Update persists changes to an existing project.
func (s *ProjectStore) Update(project *Project) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := validateProjectID(project.ID); err != nil {
		return err
	}

	// Verify project exists
	existing, err := s.loadLocked(project.ID)
	if err != nil {
		return err
	}

	// Validate name
	if strings.TrimSpace(project.Name) == "" {
		return &ProjectError{Message: "project name is required"}
	}

	// Validate classification floor.
	//
	// P3-192, found auditing for other silent defaults. These three lines used
	// to read, on THIS path too:
	//
	//	if project.ClassificationFloor == "" { project.ClassificationFloor = "unclassified" }
	//
	// On Create that is a default. On Update it is a DOWNGRADE, and a reachable
	// one: PATCH /v1/projects/{id} with {"classification_floor":""} passes the
	// handler's `!= nil` check, assigns "" onto a project loaded from disk with
	// a floor of `secret`, arrives here, and is silently rewritten to
	// "unclassified" -- HTTP 200, response body reporting the new floor as
	// though the caller had asked for it. The project's floor is what gates
	// which conversations may join it; erasing it by sending an empty string is
	// exactly the shape P3-192 exists to name.
	//
	// An empty floor on an update is never a new value. It is a LOST one --
	// either a caller that dropped the field or one attempting the erasure
	// above -- and the only safe reading of a lost marking is to refuse. This
	// mirrors chatConvStore.Save's update branch, which already refuses to let
	// an empty classification overwrite a recorded one, and 33B's rule that
	// nothing backfills a marking on read.
	if project.ClassificationFloor == "" {
		return &ProjectError{Message: "classification floor cannot be cleared; send a valid floor or omit the field"}
	}
	if !validClassificationFloors[project.ClassificationFloor] {
		return &ProjectError{Message: fmt.Sprintf("invalid classification floor %q: valid floors are %s (lower case, exactly as spelled)", project.ClassificationFloor, classificationFloorList())}
	}

	// Preserve original timestamps
	project.CreatedAt = existing.CreatedAt
	project.UpdatedAt = time.Now()

	// Preserve archived state unless explicitly changed
	if project.ArchivedAt == nil && existing.ArchivedAt != nil {
		// If the update doesn't explicitly set ArchivedAt, keep the existing value.
		// Callers who want to unarchive should use Unarchive().
	}

	return s.saveLocked(project)
}

// Delete permanently removes a project by ID.
func (s *ProjectStore) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := validateProjectID(id); err != nil {
		return err
	}

	// Verify project exists
	if _, err := s.loadLocked(id); err != nil {
		return err
	}

	filePath := s.filePath(id)
	if err := os.Remove(filePath); err != nil {
		if os.IsNotExist(err) {
			return ErrProjectNotFound
		}
		return err
	}

	// Also remove the project's documents directory if it exists
	docsDir := filepath.Join(s.baseDir, id)
	if info, err := os.Stat(docsDir); err == nil && info.IsDir() {
		os.RemoveAll(docsDir)
	}

	return nil
}

// List returns all non-archived projects, sorted by name.
func (s *ProjectStore) List() ([]Project, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	return s.listLocked(false)
}

// ListAll returns all projects including archived, sorted by name.
func (s *ProjectStore) ListAll() ([]Project, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	return s.listLocked(true)
}

// listLocked returns projects without acquiring lock (caller must hold lock).
func (s *ProjectStore) listLocked(includeArchived bool) ([]Project, error) {
	entries, err := os.ReadDir(s.baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []Project{}, nil
		}
		return nil, err
	}

	var projects []Project
	for _, entry := range entries {
		// Only read .json files at the top level (skip directories like {id}/ for docs)
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		id := strings.TrimSuffix(entry.Name(), ".json")
		project, err := s.loadLocked(id)
		if err != nil {
			continue // Skip corrupted files
		}

		// Filter out archived projects unless requested
		if !includeArchived && project.ArchivedAt != nil {
			continue
		}

		projects = append(projects, *project)
	}

	sort.Slice(projects, func(i, j int) bool {
		return projects[i].Name < projects[j].Name
	})

	return projects, nil
}

// Archive marks a project as archived by setting ArchivedAt.
func (s *ProjectStore) Archive(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := validateProjectID(id); err != nil {
		return err
	}

	project, err := s.loadLocked(id)
	if err != nil {
		return err
	}

	if project.ArchivedAt != nil {
		return &ProjectError{Message: "project is already archived"}
	}

	now := time.Now()
	project.ArchivedAt = &now
	project.UpdatedAt = now

	return s.saveLocked(project)
}

// Unarchive removes the archived status from a project.
func (s *ProjectStore) Unarchive(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := validateProjectID(id); err != nil {
		return err
	}

	project, err := s.loadLocked(id)
	if err != nil {
		return err
	}

	if project.ArchivedAt == nil {
		return &ProjectError{Message: "project is not archived"}
	}

	project.ArchivedAt = nil
	project.UpdatedAt = time.Now()

	return s.saveLocked(project)
}

// INTERNAL HELPERS

// loadLocked loads a project from disk (caller must hold lock).
func (s *ProjectStore) loadLocked(id string) (*Project, error) {
	filePath := s.filePath(id)
	data, err := os.ReadFile(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrProjectNotFound
		}
		return nil, err
	}

	var project Project
	if err := json.Unmarshal(data, &project); err != nil {
		return nil, err
	}

	return &project, nil
}

// saveLocked writes a project to disk atomically (caller must hold lock).
func (s *ProjectStore) saveLocked(project *Project) error {
	data, err := json.MarshalIndent(project, "", "  ")
	if err != nil {
		return err
	}

	return util.AtomicWriteFile(s.filePath(project.ID), data, 0600)
}

// filePath returns the file path for a project ID.
func (s *ProjectStore) filePath(id string) string {
	return filepath.Join(s.baseDir, id+".json")
}

// BaseDir returns the base directory for this store. Used by ProjectDocumentStore
// to locate project-specific subdirectories.
func (s *ProjectStore) BaseDir() string {
	return s.baseDir
}

// generateProjectID creates a unique project ID with "proj_" prefix.
//
// P0-260. The fallback this replaced was fmt.Sprintf("proj_%x", time.Now().UnixNano()).
// time.Now().UnixNano() is NOT a nanosecond clock on Windows, the platform this
// product ships on: measured on the development box it advances in 0.500 ms
// steps, and 200,000 consecutive calls returned FIVE distinct values. Every
// project created inside one 0.5 ms window would have received the SAME id, and
// filePath() turns an id straight into a file name -- so the second one
// overwrites the first on disk. This class was a collision bug, not only a
// predictability one.
func generateProjectID() (string, error) {
	bytes := make([]byte, 8)
	if _, err := randRead(bytes); err != nil {
		return "", fmt.Errorf("cannot mint a project id: the system entropy source failed: %w", err)
	}
	return "proj_" + hex.EncodeToString(bytes), nil
}

// validateProjectID checks that an ID is safe and does not contain path traversal.
// IL5 SECURITY: Prevents directory traversal attacks via crafted IDs.
func validateProjectID(id string) error {
	if id == "" {
		return &ProjectError{Message: "project ID is required"}
	}
	if strings.Contains(id, "..") || strings.Contains(id, "/") || strings.Contains(id, "\\") {
		return &ProjectError{Message: "invalid project ID: path traversal detected"}
	}
	if strings.Contains(id, "\x00") {
		return &ProjectError{Message: "invalid project ID: null byte detected"}
	}
	return nil
}

// DefaultClassificationFloor is the floor a project gets when created without
// one. P3-192: it is named rather than inlined so the one path allowed to apply
// it (Create) is greppable, and so Update's refusal to apply it reads as the
// deliberate asymmetry it is.
const DefaultClassificationFloor = "unclassified"

// validClassificationFloors defines the set of allowed classification floor values.
//
// P3-158, found auditing the enum copies. "fouo" was MISSING from this map --
// the sixth hand-maintained copy of the classification enum in the product, and
// the same outlier 34A fixed in chat.ValidClassifications. Its absence was not
// inert and it was self-contradictory within this one file: ClassificationLevel
// twenty lines below already reads `case "cui", "fouo":` and ranks FOUO at 1,
// so this package simultaneously knew FOUO's sensitivity and refused to let a
// project be floored at it. A user who marked a conversation FOUO -- a level
// chat.ValidClassifications accepts -- could not create the project to hold it.
//
// It gets CUI's treatment for the same reason it does everywhere else in the
// server: FOUO is CUI Basic under a legacy name (security.ParseClassification,
// 32 CFR Part 2002). Written out rather than aliased, matching the deliberate
// choice in chat.exportDispositions.
var validClassificationFloors = map[string]bool{
	"unclassified": true,
	"cui":          true,
	"fouo":         true,
	"confidential": true,
	"secret":       true,
	"top_secret":   true,
}

// classificationFloorList renders the accepted floors for a refusal message.
//
// FINISH.md P3-126. The old message was "invalid classification floor: CUI",
// which is true and tells the reader nothing: the value looks right, and the
// only thing wrong with it -- its CASE -- is the one property the sentence
// does not mention. The desktop sent `UNCLASSIFIED`, `CUI` and `FOUO`, all
// three were refused, and the dialog swallowed the refusal, so the defect was
// invisible from both ends at once. Naming the set, and saying it is case
// sensitive, makes the NEXT mismatch self-diagnosing from one log line.
//
// Sorted so the message is stable: Go map iteration order is randomised, and
// an error string that reorders between runs is one nobody can grep for.
func classificationFloorList() string {
	out := make([]string, 0, len(validClassificationFloors))
	for k := range validClassificationFloors {
		out = append(out, k)
	}
	sort.Strings(out)
	return strings.Join(out, ", ")
}

// ClassificationLevel returns the numeric level for a classification string.
// Higher numbers mean higher classification. Used for floor enforcement.
func ClassificationLevel(classification string) int {
	switch strings.ToLower(classification) {
	case "unclassified":
		return 0
	case "cui", "fouo":
		return 1
	case "confidential":
		return 2
	case "secret":
		return 3
	case "top_secret":
		return 4
	default:
		return -1 // unknown
	}
}

// ERRORS

// ErrProjectNotFound is returned when a project does not exist.
var ErrProjectNotFound = &ProjectError{Message: "project not found"}

// ProjectError represents a project-related error.
type ProjectError struct {
	Message string
}

// Error implements the error interface.
func (e *ProjectError) Error() string {
	return e.Message
}

// Is implements errors.Is support.
func (e *ProjectError) Is(target error) bool {
	t, ok := target.(*ProjectError)
	if !ok {
		return false
	}
	return e.Message == t.Message
}

// IsProjectNotFound checks if the error is a project-not-found error.
func IsProjectNotFound(err error) bool {
	return errors.Is(err, ErrProjectNotFound)
}
