// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// ARTIFACT TYPES

// ArtifactType defines the kind of artifact content.
type ArtifactType string

const (
	// ArtifactCode is executable or displayable code.
	ArtifactCode ArtifactType = "code"
	// ArtifactDocument is a text document (markdown, plain text, etc.).
	ArtifactDocument ArtifactType = "document"
	// ArtifactMermaid is a Mermaid diagram definition.
	ArtifactMermaid ArtifactType = "mermaid"
	// ArtifactHTML is standalone HTML content.
	ArtifactHTML ArtifactType = "html"
	// ArtifactSVG is an SVG graphic.
	ArtifactSVG ArtifactType = "svg"
	// ArtifactReact is a React component.
	ArtifactReact ArtifactType = "react-component"
)

// ValidArtifactTypes is the set of valid artifact types.
var ValidArtifactTypes = map[ArtifactType]bool{
	ArtifactCode:     true,
	ArtifactDocument: true,
	ArtifactMermaid:  true,
	ArtifactHTML:     true,
	ArtifactSVG:      true,
	ArtifactReact:    true,
}

// ARTIFACT VERSION

// ArtifactVersion represents a single version of an artifact's content.
type ArtifactVersion struct {
	ID        string    `json:"id"`
	Version   int       `json:"version"`
	Content   string    `json:"content"`
	Language  string    `json:"language,omitempty"`
	Title     string    `json:"title"`
	CreatedAt time.Time `json:"created_at"`
	MessageID string    `json:"message_id"`
}

// ARTIFACT

// Artifact represents a discrete piece of content (code, document, diagram, etc.)
// created during a conversation, with version history.
type Artifact struct {
	ID             string       `json:"id"`
	ConversationID string       `json:"conversation_id"`
	Type           ArtifactType `json:"type"`
	Title          string       `json:"title"`
	// Path is the project-relative file path the model declared for this
	// artifact, e.g. "cmd/server/main.go". It is what makes a set of artifacts
	// a project tree rather than a pile of snippets, so export can write real
	// files with real extensions instead of deriving a name from the title.
	//
	// Always passed through sanitizeArtifactPath first: no traversal, no
	// absolute paths, no drive letters. Empty when the model gave no path —
	// callers must fall back rather than invent one.
	Path           string            `json:"path,omitempty"`
	CurrentVersion int               `json:"current_version"`
	Versions       []ArtifactVersion `json:"versions"`
	Classification string            `json:"classification"`
	CreatedAt      time.Time         `json:"created_at"`
	UpdatedAt      time.Time         `json:"updated_at"`
	Metadata       json.RawMessage   `json:"metadata,omitempty"`
}

// NewArtifact creates a new Artifact with the given parameters.
//
// The classification is recorded EXACTLY as given, including empty.
//
// P3-192, found auditing for other silent defaults. This constructor used to
// open with `if classification == "" { classification = "unclassified" }`,
// which is the same three lines the row is about and a worse instance of them
// than the one it names: a conversation created without a marking has no prior
// value to flatten, but an ARTIFACT always does -- it is derived from a
// conversation whose marking is knowable, and the handler that builds one from
// a stream (artifact_handlers.go) reads exactly that. So an empty value
// arriving here does not mean "new and unmarked", it means the caller's lookup
// of the parent conversation's marking FAILED or was never done, and stamping
// "unclassified" onto content extracted from a SECRET conversation is the
// precise outcome 33B's no-backfill rule exists to prevent.
//
// Empty is therefore preserved and left to fail closed, matching
// storage.StoredConversation.Classification ("" is not a synonym for
// unclassified anywhere in this codebase) and chat.ExportDispositionFor (no
// entry for "", ErrMissingClassification rather than ExportPermitted).
//
// CAVEAT, recorded rather than smoothed over: the artifact export route
// (handleExportArtifact) does not consult this field at all today -- it calls
// no gate, writes no banner and no audit record -- so an unmarked artifact is
// not yet REFUSED anywhere, it is merely honest. Reported out of scope; when
// that gate is added, this field will already be telling it the truth instead
// of a fabricated "unclassified" it would have had to believe.
func NewArtifact(conversationID, title string, artType ArtifactType, classification string) *Artifact {
	now := time.Now()
	return &Artifact{
		ID:             "art_" + uuid.New().String(),
		ConversationID: conversationID,
		Type:           artType,
		Title:          title,
		CurrentVersion: 0,
		Versions:       []ArtifactVersion{},
		Classification: classification,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
}

// AddVersion appends a new version to the artifact and returns it.
func (a *Artifact) AddVersion(content, language, title, messageID string) *ArtifactVersion {
	a.CurrentVersion++
	v := ArtifactVersion{
		ID:        "artv_" + uuid.New().String(),
		Version:   a.CurrentVersion,
		Content:   content,
		Language:  language,
		Title:     title,
		CreatedAt: time.Now(),
		MessageID: messageID,
	}
	a.Versions = append(a.Versions, v)
	a.UpdatedAt = v.CreatedAt
	if title != "" {
		a.Title = title
	}
	return &v
}
