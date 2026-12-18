// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

// project_handlers.go — Retained cross-cutting concern: project context injection.
// All CRUD route handlers have been extracted to internal/server/projects/.

import (
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/storage"
)

// injectProjectContext enriches a chat completion request with the project's
// custom instructions, documents, and classification floor. Called from the
// chat completion handler when X-Project-Id is present.
//
// Returns true if the request should proceed, false if a problem response
// was already written (caller must return immediately).
func (s *Server) injectProjectContext(w http.ResponseWriter, r *http.Request, req *ChatCompletionRequest) bool {
	projectID := r.Header.Get("X-Project-Id")
	if projectID == "" {
		return true // No project context needed
	}

	// Load project store
	s.mu.RLock()
	projStore := s.projectStore
	docStore := s.projectDocStore
	s.mu.RUnlock()

	if projStore == nil || docStore == nil {
		// Project stores not configured; skip injection silently
		log.Printf("PROJECT_INJECT_SKIP | project=%s reason=stores_not_configured", sanitizeLogValue(projectID))
		return true
	}

	// Load project
	project, err := projStore.Get(projectID)
	if err != nil {
		if errors.Is(err, storage.ErrProjectNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Project", projectID))
			return false
		}
		log.Printf("PROJECT_INJECT_ERROR | project=%s err=%v", sanitizeLogValue(projectID), err)
		// Don't fail the request for transient errors; just skip injection
		return true
	}

	// IL5 SECURITY: Enforce classification floor
	// The X-Classification header carries the request's classification level.
	requestClassification := strings.ToLower(r.Header.Get("X-Classification"))
	if requestClassification == "" {
		requestClassification = "unclassified"
	}

	floorLevel := storage.ClassificationLevel(project.ClassificationFloor)
	requestLevel := storage.ClassificationLevel(requestClassification)

	if floorLevel > 0 && requestLevel < floorLevel {
		s.writeProblem(w, &ProblemDetails{
			Type:   "urn:rigrun:error:authorization:classification_floor",
			Title:  "Classification Floor Violation",
			Status: http.StatusForbidden,
			Detail: fmt.Sprintf(
				"Project '%s' requires minimum classification level '%s', but request classification is '%s'. "+
					"Upgrade the classification level to use this project.",
				project.Name, project.ClassificationFloor, requestClassification,
			),
			Instance: r.URL.Path,
		})
		return false
	}

	// Build the context system message.
	//
	// FINISH.md P3-141. The order, the headings and the separator used to be
	// spelled out here, and the preview endpoint spelled out its own version of
	// the same thing, and the desktop spelled out a third. This is now the one
	// assembly (storage.AssembleProjectContext) and GET /projects/{id}/context
	// returns exactly what it produces, so the preview cannot drift from what
	// is sent.
	docContent, err := docStore.GetContentForInjection(projectID)
	if err != nil {
		log.Printf("PROJECT_DOC_INJECT_ERROR | project=%s err=%v", sanitizeLogValue(projectID), err)
		// Don't fail the request for document loading errors
		docContent = ""
	}

	assembled := storage.AssembleProjectContext(
		project.SystemPromptPrefix, project.CustomInstructions, docContent)

	// Only inject if there's actually something to inject
	if assembled != "" {
		contextMsg := ChatMessage{
			Role:    "system",
			Content: assembled,
		}
		// Prepend the project context as the first system message
		req.Messages = append([]ChatMessage{contextMsg}, req.Messages...)

		log.Printf("PROJECT_INJECT | project=%s name=%s docs_injected=%t classification_floor=%s",
			sanitizeLogValue(projectID),
			sanitizeLogValue(project.Name),
			docContent != "",
			project.ClassificationFloor,
		)
	}

	return true
}
