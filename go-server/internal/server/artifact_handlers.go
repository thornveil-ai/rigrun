// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// ARTIFACT HANDLERS (Feature 3: Artifacts System)
//
// REST endpoints for managing artifacts within conversations.

// CreateArtifactRequest is the request body for creating an artifact.
type CreateArtifactRequest struct {
	Type           chat.ArtifactType `json:"type"`
	Title          string            `json:"title"`
	Content        string            `json:"content"`
	Language       string            `json:"language,omitempty"`
	Classification string            `json:"classification,omitempty"`
	MessageID      string            `json:"message_id,omitempty"`
	Metadata       json.RawMessage   `json:"metadata,omitempty"`
}

// UpdateArtifactRequest is the request body for updating an artifact (adding a new version).
type UpdateArtifactRequest struct {
	Content   string          `json:"content"`
	Language  string          `json:"language,omitempty"`
	Title     string          `json:"title,omitempty"`
	MessageID string          `json:"message_id,omitempty"`
	Metadata  json.RawMessage `json:"metadata,omitempty"`
}

// VALIDATION

// isValidConversationID checks that a conversation ID has no path traversal characters.
func isValidConversationID(id string) bool {
	if id == "" {
		return false
	}
	if strings.Contains(id, "..") || strings.Contains(id, "/") || strings.Contains(id, "\\") {
		return false
	}
	return true
}

// isValidArtifactID enforces the artifact id schema. Strengthened 2026-06-12
// for Phase 9.0 hardening: now restricts the post-prefix character set so an
// adversary can't smuggle quote or angle characters into the id and break out
// of an attribute value when the id is reflected in markup or marker tags.
//
// Schema: "art_" prefix + at least 4 alphanumeric/dash/underscore characters.
//
// Used by:
//   - HTTP path-param validation (handleFetchArtifact, etc.)
//   - Artifact-marker parser id validation
func isValidArtifactID(id string) bool {
	if !strings.HasPrefix(id, "art_") {
		return false
	}
	if len(id) < 8 {
		return false
	}
	for _, r := range id[4:] {
		switch {
		case r >= 'a' && r <= 'z':
		case r >= 'A' && r <= 'Z':
		case r >= '0' && r <= '9':
		case r == '-', r == '_':
		default:
			return false
		}
	}
	return true
}

// GET /v1/artifacts — List ALL artifacts across all of the user's conversations.
//
// Powers the Phase 9.2 artifacts gallery page. Returns each artifact paired
// with the parent conversation's id + title so the gallery can render
// "open parent conversation" affordances per card.
//
// Query parameters:
//   - include_archived: "true" to include archived conversations' artifacts
//   - type: filter to a single artifact type (code, document, mermaid, html,
//     svg, react-component)
//
// Performance: O(n) over the user's conversations. A real artifacts index
// would land in Phase 9.2.1.
func (s *Server) handleListAllArtifacts(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	includeArchived := r.URL.Query().Get("include_archived") == "true"
	typeFilter := r.URL.Query().Get("type")

	all, err := svc.ListAllUserArtifacts(getUserID(r), includeArchived)
	if err != nil {
		s.writeArtifactError(w, r, err)
		return
	}

	// Shape the response so the frontend gets parent-conversation context
	// alongside each artifact. The Artifact type itself doesn't carry
	// conversation title, so we flatten the join here.
	type galleryRow struct {
		*chat.Artifact
		ConversationID    string `json:"conversation_id_join"` // duplicates Artifact.ConversationID for the frontend's convenience
		ConversationTitle string `json:"conversation_title"`
	}
	rows := make([]galleryRow, 0, len(all))
	for _, ctx := range all {
		if typeFilter != "" && string(ctx.Artifact.Type) != typeFilter {
			continue
		}
		rows = append(rows, galleryRow{
			Artifact:          ctx.Artifact,
			ConversationID:    ctx.ConversationID,
			ConversationTitle: ctx.ConversationTitle,
		})
	}

	s.writeJSON(w, http.StatusOK, map[string]interface{}{
		"artifacts": rows,
		"total":     len(rows),
	})
}

// GET /v1/conversations/{id}/artifacts — List artifacts for conversation

func (s *Server) handleListArtifacts(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	if !isValidConversationID(convID) {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "invalid conversation ID"))
		return
	}

	artifacts, err := svc.GetConversationArtifacts(getUserID(r), convID)
	if err != nil {
		s.writeArtifactError(w, r, err)
		return
	}

	s.writeJSON(w, http.StatusOK, map[string]interface{}{
		"artifacts": artifacts,
		"total":     len(artifacts),
	})
}

// GET /v1/conversations/{id}/artifacts/{aid} — Get artifact with all versions

func (s *Server) handleGetArtifact(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	if !isValidConversationID(convID) {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "invalid conversation ID"))
		return
	}

	aid := r.PathValue("aid")
	if !isValidArtifactID(aid) {
		s.writeProblem(w, ProblemValidationInvalidParameter("aid", "invalid artifact ID"))
		return
	}

	artifact, err := svc.GetArtifact(getUserID(r), convID, aid)
	if err != nil {
		s.writeArtifactError(w, r, err)
		return
	}

	s.writeJSON(w, http.StatusOK, artifact)
}

// POST /v1/conversations/{id}/artifacts — Create artifact

func (s *Server) handleCreateArtifact(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	if !isValidConversationID(convID) {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "invalid conversation ID"))
		return
	}

	// Limit request body size.
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	var req CreateArtifactRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	// Validate artifact type.
	if !chat.ValidArtifactTypes[req.Type] {
		s.writeProblem(w, ProblemValidationInvalidParameter("type", "invalid artifact type"))
		return
	}

	if req.Title == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("title", "title is required"))
		return
	}

	if req.Content == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("content", "content is required"))
		return
	}

	// P0-2662. ONE STORE, TWO DOORS, AND ONLY ONE OF THEM KNEW THE RULE.
	//
	// This handler passed req.Classification straight into chat.NewArtifact,
	// so it was wrong in both directions at once and P0-127's rule -- "refuse
	// or record, never silently discard" -- held one level up and not here:
	//
	//   * `classification: "banana"` answered 201 and GET /v1/artifacts then
	//     returned a live row reading `banana`, while the identical string on
	//     POST /v1/conversations answers 400.
	//   * an artifact created with NO marking inside a conversation marked
	//     `secret` persisted as "" -- unmarked -- because nothing looked the
	//     parent up. processArtifactBlocks DOES, through
	//     classificationForArtifacts, which is why the model-emitted artifact
	//     in P0-2660 inherited correctly and this one did not.
	//
	// The three rules below are the streaming door's rules, written once:
	//
	//  1. A supplied marking is checked against the SAME validator
	//     (chat.ValidateClassification), so the vocabulary cannot differ by
	//     route.
	//  2. An ABSENT marking inherits the parent's verbatim, INCLUDING empty --
	//     classificationForArtifacts, the named function P3-192 exists to keep
	//     as the single place that decision is made. "" is not defaulted to
	//     "unclassified" here or anywhere: that is the exact substitution
	//     P3-192 removed, and P0-2661's gate refuses "" deliberately.
	//  3. A supplied marking may not be LOWER than the parent's. Without this
	//     the field is a downgrade door: a caller could stamp `unclassified`
	//     on an artifact inside a SECRET conversation, and while P0-2661's
	//     export gate reads the CONVERSATION's marking and would still refuse
	//     it, GET /v1/artifacts serves the ARTIFACT's own value and every
	//     artifact-scoped door added later will read that one. The ordering is
	//     reclassifyDirection's rank, reused rather than copied: a second rank
	//     table is how two halves come to disagree about which way SECRET
	//     points.
	//
	// No client sends this field today -- the desktop wire type documents that
	// it deliberately does not carry classification (artifactStore.ts) -- so
	// these refusals are reachable only from a direct API caller, which is
	// precisely who P0-86 opened this whole line of work for.
	userID := getUserID(r)
	parentClassification := classificationForArtifacts(svc, userID, convID)
	classification := req.Classification
	if classification == "" {
		classification = parentClassification
	} else {
		if err := chat.ValidateClassification(classification); err != nil {
			s.writeProblem(w, ProblemValidationInvalidParameter("classification", err.Error()))
			return
		}
		if parentClassification != "" &&
			reclassifyDirection(parentClassification, classification) == "downgrade" {
			s.writeProblem(w, &ProblemDetails{
				Type:   "urn:rigrun:error:authorization:classification_downgrade",
				Title:  "Classification Downgrade",
				Status: http.StatusForbidden,
				Detail: fmt.Sprintf(
					"an artifact may not be marked below its conversation: parent is %q, requested %q",
					parentClassification, classification),
				Instance: r.URL.Path,
			})
			return
		}
	}

	artifact := chat.NewArtifact(convID, req.Title, req.Type, classification)
	artifact.Metadata = req.Metadata
	artifact.AddVersion(req.Content, req.Language, req.Title, req.MessageID)

	if err := svc.SaveArtifact(userID, convID, artifact); err != nil {
		s.writeArtifactError(w, r, err)
		return
	}

	s.writeJSON(w, http.StatusCreated, artifact)
}

// PATCH /v1/conversations/{id}/artifacts/{aid} — Update (add new version)

func (s *Server) handleUpdateArtifact(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	if !isValidConversationID(convID) {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "invalid conversation ID"))
		return
	}

	aid := r.PathValue("aid")
	if !isValidArtifactID(aid) {
		s.writeProblem(w, ProblemValidationInvalidParameter("aid", "invalid artifact ID"))
		return
	}

	// Limit request body size.
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	var req UpdateArtifactRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	if req.Content == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("content", "content is required"))
		return
	}

	userID := getUserID(r)

	artifact, err := svc.GetArtifact(userID, convID, aid)
	if err != nil {
		s.writeArtifactError(w, r, err)
		return
	}

	// Update metadata if provided.
	if req.Metadata != nil {
		artifact.Metadata = req.Metadata
	}

	artifact.AddVersion(req.Content, req.Language, req.Title, req.MessageID)

	if err := svc.SaveArtifact(userID, convID, artifact); err != nil {
		s.writeArtifactError(w, r, err)
		return
	}

	s.writeJSON(w, http.StatusOK, artifact)
}

// DELETE /v1/conversations/{id}/artifacts/{aid} — Delete artifact

func (s *Server) handleDeleteArtifact(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	if !isValidConversationID(convID) {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "invalid conversation ID"))
		return
	}

	aid := r.PathValue("aid")
	if !isValidArtifactID(aid) {
		s.writeProblem(w, ProblemValidationInvalidParameter("aid", "invalid artifact ID"))
		return
	}

	if err := svc.DeleteArtifact(getUserID(r), convID, aid); err != nil {
		s.writeArtifactError(w, r, err)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// GET /v1/conversations/{id}/artifacts/{aid}/export — Export artifact

func (s *Server) handleExportArtifact(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	if !isValidConversationID(convID) {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "invalid conversation ID"))
		return
	}

	aid := r.PathValue("aid")
	if !isValidArtifactID(aid) {
		s.writeProblem(w, ProblemValidationInvalidParameter("aid", "invalid artifact ID"))
		return
	}

	artifact, err := svc.GetArtifact(getUserID(r), convID, aid)
	if err != nil {
		s.writeArtifactError(w, r, err)
		return
	}

	// P0-2661. THE CLASSIFICATION GATE, AND THIS ROUTE IS THE FOURTH DOOR.
	//
	// export_gate.go's own header says RigRun "has three export entry points and
	// had one gate, in the renderer" -- and enumerates three. This handler is a
	// fourth, and that enumeration never counted it. Measured by lane 67B on one
	// conversation marked `secret`: /export answered 403 while
	// /artifacts/{aid}/export answered 200 and returned the content as an
	// unmarked attachment. P0-86 / P0-102 / P0-111 closed three doors, and the
	// list that proved they were closed was itself the defect.
	//
	// Before this, the three guard names appeared in this file only inside
	// comments and the handler body used the word "classification" zero times.
	//
	// The marking is read from the STORE, never from the request, so a client
	// cannot describe the conversation differently than the store does (31C).
	// `encrypted` is false and not a parameter for the same reason as
	// export_handlers.go:69 -- this route has no encrypted format, so CUI and
	// CONFIDENTIAL are refused rather than emitted as plaintext.
	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}
	stored, storeErr := convStore.Load(convID)
	if storeErr != nil {
		if errors.Is(storeErr, storage.ErrConversationNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Conversation", convID))
			return
		}
		s.writeProblem(w, ProblemServerInternal(storeErr))
		return
	}
	if !s.allowExport(w, r, convID, "artifact", stored.Classification, false, nil,
		map[string]string{"artifact_id": aid}) {
		return
	}

	if len(artifact.Versions) == 0 {
		s.writeProblem(w, &ProblemDetails{
			Type:   "urn:rigrun:error:resource:empty",
			Title:  "No Versions",
			Status: http.StatusNotFound,
			Detail: "Artifact has no versions to export.",
		})
		return
	}

	// Export the current (latest) version.
	latest := artifact.Versions[len(artifact.Versions)-1]

	// Determine content type and filename based on artifact type.
	contentType, filename := exportContentType(artifact.Type, artifact.Title, latest.Language)

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", filename))
	w.Header().Set("X-Artifact-ID", artifact.ID)
	w.Header().Set("X-Artifact-Version", fmt.Sprintf("%d", latest.Version))
	w.Header().Set("X-Artifact-Created", artifact.CreatedAt.Format(time.RFC3339))
	w.WriteHeader(http.StatusOK)
	w.Write([]byte(latest.Content))
}

// exportContentType returns the MIME type and filename for an artifact export.
func exportContentType(artType chat.ArtifactType, title, language string) (string, string) {
	// Sanitize title for filename.
	safeTitle := strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' ||
			r == '"' || r == '<' || r == '>' || r == '|' {
			return '_'
		}
		return r
	}, title)
	if safeTitle == "" {
		safeTitle = "artifact"
	}

	switch artType {
	case chat.ArtifactCode:
		ext := langToExt(language)
		return "text/plain; charset=utf-8", safeTitle + ext
	case chat.ArtifactDocument:
		return "text/markdown; charset=utf-8", safeTitle + ".md"
	case chat.ArtifactMermaid:
		return "text/plain; charset=utf-8", safeTitle + ".mmd"
	case chat.ArtifactHTML:
		return "text/html; charset=utf-8", safeTitle + ".html"
	case chat.ArtifactSVG:
		return "image/svg+xml", safeTitle + ".svg"
	case chat.ArtifactReact:
		return "text/plain; charset=utf-8", safeTitle + ".jsx"
	default:
		return "application/octet-stream", safeTitle + ".txt"
	}
}

// langToExt maps programming language names to file extensions.
func langToExt(language string) string {
	switch strings.ToLower(language) {
	case "python", "py":
		return ".py"
	case "javascript", "js":
		return ".js"
	case "typescript", "ts":
		return ".ts"
	case "go", "golang":
		return ".go"
	case "rust", "rs":
		return ".rs"
	case "java":
		return ".java"
	case "c":
		return ".c"
	case "cpp", "c++":
		return ".cpp"
	case "csharp", "c#", "cs":
		return ".cs"
	case "ruby", "rb":
		return ".rb"
	case "php":
		return ".php"
	case "swift":
		return ".swift"
	case "kotlin", "kt":
		return ".kt"
	case "shell", "bash", "sh":
		return ".sh"
	case "sql":
		return ".sql"
	case "html":
		return ".html"
	case "css":
		return ".css"
	case "json":
		return ".json"
	case "yaml", "yml":
		return ".yaml"
	case "xml":
		return ".xml"
	case "markdown", "md":
		return ".md"
	default:
		return ".txt"
	}
}

// ERROR HELPER

// writeArtifactError maps chat package errors to RFC 7807 problem responses
// for artifact operations.
func (s *Server) writeArtifactError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, chat.ErrConversationNotFound) {
		s.writeProblem(w, ProblemResourceNotFound("Conversation", r.PathValue("id")))
		return
	}
	if errors.Is(err, chat.ErrArtifactNotFound) {
		s.writeProblem(w, ProblemResourceNotFound("Artifact", r.PathValue("aid")))
		return
	}
	if errors.Is(err, chat.ErrAccessDenied) {
		s.writeProblem(w, ProblemResourceNotFound("Conversation", r.PathValue("id")))
		return
	}
	s.writeProblem(w, ProblemServerInternal(err))
}

// STREAMING INTEGRATION: Detect <artifact> tags in LLM output

// processArtifactBlocks scans completed LLM output for <artifact> tags,
// persists detected artifacts, and emits SSE events for the frontend.
// Called after streaming completes (post-processing, similar to processCodegenBlocks).
//
// Phase 9.0 hardening: nonce is the per-request nonce that the parser uses to
// validate that artifact open tags came from the model (not echoed-back user
// content). Passing nonce="" disables the nonce check — that's the correct
// default when artifact injection was skipped for this turn (tiny model, no
// conversation id) because the parser will then reject every tag, which is
// the safe outcome.
// classificationForArtifacts reports the marking artifacts emitted during this
// turn inherit: the parent conversation's, verbatim, INCLUDING empty.
//
// FINISH.md P3-192. This is a named function rather than four inline lines
// because the decision it makes is a security decision and it had already been
// made twice, differently: `chat.NewArtifact` defaulted an empty marking to
// "unclassified" until that was removed, and this caller then supplied the same
// default from one layer up, where the constructor could no longer see it.
// Naming it puts the rule in one place with one test.
//
// It returns "" in both absence cases -- lookup failed, or the parent is
// genuinely unmarked -- and never substitutes a marking for either. "" is not a
// synonym for "unclassified" anywhere in this codebase; it is the state
// `chat.ExportDispositionFor` refuses with ErrMissingClassification, which is
// the correct disposition for content whose marking nobody established.
func classificationForArtifacts(svc *chat.Service, userID, conversationID string) string {
	if svc == nil || conversationID == "" {
		return ""
	}
	conv, _, err := svc.GetConversation(userID, conversationID)
	if err != nil {
		// An unreadable parent is an operational fact, not a marking. Log it so
		// an unmarked artifact can be traced back to the read that failed.
		log.Printf("ARTIFACT_CLASSIFICATION_UNKNOWN | conv=%s err=%v | artifacts from this turn are stored UNMARKED rather than defaulted",
			sanitizeLogValue(conversationID), err)
		return ""
	}
	if conv == nil {
		return ""
	}
	return conv.Classification
}

func (s *Server) processArtifactBlocks(w http.ResponseWriter, flusher http.Flusher, content string, r *http.Request, conversationID, nonce string) {
	// Quick check: if no artifact tags exist, skip entirely.
	if !strings.Contains(content, "<artifact") {
		return
	}

	// Phase 9.0: an empty nonce means injection was skipped this turn. The
	// parser would still validate (because empty nonce = check disabled in
	// test mode), but in production that's the WRONG behavior — we'd accept
	// any tag the model emitted. Treat empty nonce as "no artifacts this turn"
	// here at the boundary, NOT inside the parser.
	if nonce == "" {
		return
	}

	userID := getUserID(r)

	// Get chat service for persistence (optional — artifacts still emit SSE events
	// even if persistence is unavailable).
	s.mu.RLock()
	svc := s.chatService
	s.mu.RUnlock()

	type artifactAccum struct {
		id       string
		artType  chat.ArtifactType
		title    string
		language string
		// path is the sanitized project-relative file path, "" when the model
		// gave none. Carried so an export can reconstruct a real directory
		// tree instead of flattening every file into one folder.
		path    string
		content strings.Builder
		// version this emission will become: 1 for a new artifact, N+1 when it
		// revises an existing one.
		version int
		// revises is true when this attaches to an artifact that already exists.
		revises bool
	}

	var artifacts []artifactAccum
	var current *artifactAccum

	// Existing artifacts in this conversation, loaded once and lazily, so a
	// re-emitted file can be recognised as a revision instead of becoming a
	// duplicate. Nil until first needed; empty map means "loaded, none found".
	var existingByPath map[string]*chat.Artifact
	var existingByID map[string]*chat.Artifact
	var foreignUserIDs map[string]bool
	seenInTurn := map[string]bool{}
	loadExisting := func() {
		if existingByPath != nil {
			return
		}
		existingByPath = map[string]*chat.Artifact{}
		existingByID = map[string]*chat.Artifact{}
		foreignUserIDs = map[string]bool{}
		if svc == nil || conversationID == "" {
			return
		}
		prior, err := svc.GetConversationArtifacts(userID, conversationID)
		if err == nil {
			for _, a := range prior {
				existingByID[a.ID] = a
				if a.Path != "" {
					existingByPath[a.Path] = a
				}
			}
		}
		if all, err := svc.ListAllUserArtifacts(userID, true); err == nil {
			for _, row := range all {
				if row.ConversationID != conversationID && row.Artifact != nil {
					foreignUserIDs[row.Artifact.ID] = true
				}
			}
		}
	}

	isPromptPlaceholderID := func(id string) bool {
		return id == "art_app_main" || (nonce != "" && id == "art_"+nonce)
	}

	mintFreshID := func() string {
		for attempt := 0; attempt < 8; attempt++ {
			candidate := chat.NewArtifact(conversationID, "", chat.ArtifactCode, "").ID
			if !seenInTurn[candidate] && existingByID[candidate] == nil && !foreignUserIDs[candidate] {
				return candidate
			}
		}
		return chat.NewArtifact(conversationID, "", chat.ArtifactCode, "").ID
	}

	// resolveIdentity decides whether an emission is a new artifact or the next
	// version of one that already exists, while ensuring model-copied prompt
	// examples (`art_app_main`), same-turn duplicates, conflicting paths, and
	// cross-conversation slug reuse never collide.
	resolveIdentity := func(id, path string) (string, int, bool) {
		loadExisting()
		if path != "" {
			if prior, ok := existingByPath[path]; ok && !seenInTurn[prior.ID] {
				seenInTurn[prior.ID] = true
				return prior.ID, prior.CurrentVersion + 1, true
			}
		}
		if !isPromptPlaceholderID(id) {
			if prior, ok := existingByID[id]; ok && !seenInTurn[prior.ID] {
				if (prior.Path == "" && path == "") || prior.Path == path {
					seenInTurn[prior.ID] = true
					return prior.ID, prior.CurrentVersion + 1, true
				}
			}
		}
		effectiveID := id
		if isPromptPlaceholderID(id) || seenInTurn[id] || existingByID[id] != nil || foreignUserIDs[id] {
			effectiveID = mintFreshID()
		}
		seenInTurn[effectiveID] = true
		return effectiveID, 1, false
	}

	parser := NewArtifactParser(ArtifactParserCallbacks{
		OnArtifactStart: func(id string, artType chat.ArtifactType, title string, language string, path string) {
			effectiveID, version, revises := resolveIdentity(id, path)
			current = &artifactAccum{
				id:       effectiveID,
				artType:  artType,
				title:    title,
				language: language,
				path:     path,
				version:  version,
				revises:  revises,
			}
			// Emit artifact_start SSE event. The resolved id is used, not the
			// one the model minted, so a revision updates the artifact already
			// on screen rather than opening a second copy beside it.
			_ = s.emitArtifactEvent(w, flusher, "artifact_start", map[string]interface{}{
				"artifact_id": effectiveID,
				"type":        string(artType),
				"title":       title,
				"language":    language,
				"path":        path,
				"version":     version,
			})
		},
		OnArtifactDelta: func(id string, contentDelta string) {
			// Prefer the resolved id: the parser reports the id the model wrote,
			// which may have been remapped onto an existing artifact.
			emitID := id
			if current != nil {
				current.content.WriteString(contentDelta)
				emitID = current.id
			}
			// Emit artifact_delta SSE event.
			_ = s.emitArtifactEvent(w, flusher, "artifact_delta", map[string]interface{}{
				"artifact_id": emitID,
				"content":     contentDelta,
			})
		},
		OnArtifactStop: func(id string) {
			emitID := id
			version := 1
			if current != nil {
				emitID = current.id
				version = current.version
				artifacts = append(artifacts, *current)
				current = nil
			}
			// Emit artifact_stop SSE event with the real version. This was
			// hardcoded to 1, so the UI's version badge could never move even
			// once the store supported revisions.
			_ = s.emitArtifactEvent(w, flusher, "artifact_stop", map[string]interface{}{
				"artifact_id": emitID,
				"version":     version,
			})
		},
		OnTextDelta: func(_ string) {
			// Text outside artifacts is already sent as content_delta during streaming.
			// No action needed in post-processing.
		},
		OnArtifactReject: func(tag string, reason string) {
			// P0-190. A rejected tag used to be loud only in the sense that it
			// appeared in the rendered prose. That made "this turn produced no
			// artifact" unanswerable from the server side: a malformed tag and
			// a turn where the model never emitted one looked identical, and
			// they have opposite fixes. This line is what makes the miss
			// countable.
			//
			// The tag arrives with its nonce attribute already redacted by the
			// parser, so neither the live per-request nonce nor a guess at it
			// reaches the log.
			//
			// A log line and not a counter: a counter nothing reads is the
			// half-joined feature this repo keeps finding, and exposing one
			// would mean a metrics route, which is not this change.
			if len(tag) > 240 {
				tag = tag[:240] + "..."
			}
			log.Printf("ARTIFACT_TAG_REJECTED | conv=%s reason=%s tag=%s | the model emitted an artifact open tag the parser refused; it was rendered as text",
				sanitizeLogValue(conversationID), reason, sanitizeLogValue(tag))
		},
	}, nonce)

	parser.Feed(content)
	parser.Flush()

	// Persist artifacts if we have a conversation ID and chat service.
	//
	// Phase 0.5 hardening (2026-06-12): artifacts inherit the parent
	// conversation's classification instead of hardcoded "unclassified."
	// Previously, a model emitting an artifact during a CUI conversation
	// would persist that artifact tagged UNCLASSIFIED — a federal-fit gap
	// where content silently dropped classification on the wire.
	//
	// We look up the conversation once per request (it's already in cache
	// for the chat service) and reuse the value across all artifacts in
	// this turn.
	//
	// FINISH.md P3-192, and the sharpest instance of it found by the audit that
	// row asks for -- because it is the row's OWN lesson happening to the row's
	// own fix. `chat.NewArtifact` used to open with
	// `if classification == "" { classification = "unclassified" }` and was
	// cleaned of it; this line put the identical default back one layer
	// UPSTREAM, where the constructor could no longer see it. That is exactly
	// "all of it is undone by one `if empty { = "unclassified" }` upstream of
	// them", and it means the constructor's fix was inert for the only caller
	// that matters -- the streaming one.
	//
	// The comment this replaces called `unclassified` "the conservative
	// default", reasoning that artifacts can be re-classified upward. That is
	// backwards for a GATE. `unclassified` is the one marking
	// `chat.CheckExportAllowed` permits and `isClassificationBlocked` returns
	// false for, so the fallback made a FAILED LOOKUP produce the most
	// permissive possible outcome: an artifact extracted from a `secret`
	// conversation, whose GetConversation call returned an error, was persisted
	// stamped shareable and exportable.
	//
	// Two absences are now preserved rather than converted:
	//   - the lookup FAILED. The parent's marking is unknown here; saying
	//     "unclassified" claims knowledge this code does not have. Logged,
	//     because a marking that could not be read is an operational fact.
	//   - the parent is genuinely UNMARKED (Classification == ""). 33B's rule
	//     is no backfill on read, and inventing one on the derived object is
	//     the same backfill wearing a different hat.
	//
	// Empty is a state `chat.ExportDispositionFor` refuses with
	// ErrMissingClassification rather than permits, which is the correct end
	// state for content whose marking nobody established.
	conversationClassification := classificationForArtifacts(svc, userID, conversationID)

	if svc != nil && conversationID != "" && len(artifacts) > 0 {
		for _, acc := range artifacts {
			// Append to the existing artifact when this emission revises one,
			// so its history is a version list rather than a pile of
			// near-identical artifacts with the same path.
			var artifact *chat.Artifact
			if acc.revises {
				if prior, err := svc.GetArtifact(userID, conversationID, acc.id); err == nil && prior != nil {
					artifact = prior
				}
			}
			if artifact == nil {
				artifact = chat.NewArtifact(conversationID, acc.title, acc.artType, conversationClassification)
				artifact.ID = acc.id // Use the same ID emitted in SSE events.
			}
			// Persist the declared path alongside the content. Without this the
			// path exists only for the lifetime of the SSE stream, so a reload
			// would silently downgrade a project tree back to loose snippets.
			artifact.Path = acc.path
			// A revision may rename or retype the file; keep the latest.
			artifact.Title = acc.title
			artifact.Type = acc.artType
			artifact.AddVersion(acc.content.String(), acc.language, acc.title, "")

			if err := svc.SaveArtifact(userID, conversationID, artifact); err != nil {
				log.Printf("ARTIFACT_PERSIST_ERROR | artifact=%s conv=%s err=%v", acc.id, conversationID, err)
			} else {
				log.Printf("ARTIFACT_PERSISTED | artifact=%s conv=%s type=%s v=%d path=%s title=%s",
					acc.id, conversationID, acc.artType, artifact.CurrentVersion,
					sanitizeLogValue(acc.path), sanitizeLogValue(acc.title))
			}
		}
	}
}

// emitArtifactEvent sends a named SSE event for artifact streaming.
// Returns an error if the write fails (client disconnected).
func (s *Server) emitArtifactEvent(w http.ResponseWriter, flusher http.Flusher, eventName string, data map[string]interface{}) error {
	// Artifact streams are the long ones — a generated project can take many
	// minutes. Roll the write deadline forward with each event.
	extendSSEDeadline(w)

	jsonData, err := json.Marshal(data)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", eventName, jsonData); err != nil {
		return err
	}
	flusher.Flush()
	return nil
}
