// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/detect"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// CODE BLOCK TYPES

// CodeBlock represents a single extracted code block from message content.
type CodeBlock struct {
	// Language is the language hint from the fence (e.g. "python", "go").
	Language string `json:"language"`
	// Code is the raw code content (excluding fence markers).
	Code string `json:"code"`
	// LineStart is the 1-based line number where the code block starts.
	LineStart int `json:"line_start"`
	// LineEnd is the 1-based line number where the code block ends.
	LineEnd int `json:"line_end"`
}

// DetectLanguageRequest is the request body for POST /v1/code/detect-language.
type DetectLanguageRequest struct {
	Code string `json:"code"`
}

// DetectLanguageResponse is the response for POST /v1/code/detect-language.
type DetectLanguageResponse struct {
	Language   string  `json:"language"`
	Confidence float64 `json:"confidence"`
}

// GET /v1/code/extract — Extract code blocks from a message

// handleCodeExtract extracts all fenced code blocks from a message's content.
// Query parameter: message_id (required).
// Returns a JSON array of CodeBlock objects.
func (s *Server) handleCodeExtract(w http.ResponseWriter, r *http.Request) {
	messageID := r.URL.Query().Get("message_id")
	if messageID == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("message_id", "required"))
		return
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	// Look up the message content via caller's user-scoped conversation store.
	content, err := s.getMessageContent(convStore, messageID)
	if err != nil {
		if errors.Is(err, errMessageNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Message", messageID))
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	blocks := ExtractCodeBlocks(content)
	s.writeJSON(w, http.StatusOK, blocks)
}

// POST /v1/code/detect-language — Detect language of a code snippet

// handleCodeDetectLanguage detects the programming language of a code snippet.
// Request body: { "code": "..." }.
// Returns: { "language": "python", "confidence": 0.85 }.
func (s *Server) handleCodeDetectLanguage(w http.ResponseWriter, r *http.Request) {
	var req DetectLanguageRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, MaxRequestBodySize)).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	if strings.TrimSpace(req.Code) == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("code", "must not be empty"))
		return
	}

	result := detect.DetectLanguage(req.Code)
	s.writeJSON(w, http.StatusOK, DetectLanguageResponse{
		Language:   result.Language,
		Confidence: result.Confidence,
	})
}

// CODE BLOCK EXTRACTION LOGIC

// ExtractCodeBlocks parses markdown content and extracts all fenced code blocks.
// Both backtick (```) and tilde (~~~) fences are supported.
func ExtractCodeBlocks(content string) []CodeBlock {
	var blocks []CodeBlock
	lines := strings.Split(content, "\n")

	inBlock := false
	var currentBlock CodeBlock
	var codeLines []string

	for i, line := range lines {
		lineNum := i + 1 // 1-based
		trimmed := strings.TrimSpace(line)

		if !inBlock {
			// Check for opening fence.
			if isOpeningFence(trimmed) {
				inBlock = true
				lang := extractFenceLanguage(trimmed)
				currentBlock = CodeBlock{
					Language:  lang,
					LineStart: lineNum,
				}
				codeLines = nil
			}
		} else {
			// Check for closing fence.
			if isClosingFence(trimmed) {
				currentBlock.LineEnd = lineNum
				currentBlock.Code = strings.Join(codeLines, "\n")
				blocks = append(blocks, currentBlock)
				inBlock = false
			} else {
				codeLines = append(codeLines, line)
			}
		}
	}

	// If stream ended inside a code block, include it with what we have.
	if inBlock {
		currentBlock.LineEnd = len(lines)
		currentBlock.Code = strings.Join(codeLines, "\n")
		blocks = append(blocks, currentBlock)
	}

	if blocks == nil {
		blocks = []CodeBlock{}
	}

	return blocks
}

// isOpeningFence returns true if the trimmed line is a fence opener.
func isOpeningFence(trimmed string) bool {
	return strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~")
}

// isClosingFence returns true if the trimmed line is a bare fence closer.
func isClosingFence(trimmed string) bool {
	return trimmed == "```" || trimmed == "~~~"
}

// extractFenceLanguage extracts the language hint from a fence line.
func extractFenceLanguage(trimmed string) string {
	var rest string
	if strings.HasPrefix(trimmed, "```") {
		rest = trimmed[3:]
	} else if strings.HasPrefix(trimmed, "~~~") {
		rest = trimmed[3:]
	}
	rest = strings.TrimRight(rest, "`~")
	return strings.TrimSpace(rest)
}

// MESSAGE LOOKUP HELPERS

var (
	errMessageNotFound  = errors.New("message not found")
	errStoreUnavailable = errors.New("store unavailable")
)

// getMessageContent looks up a message by ID across all conversations and
// returns its content. This is a brute-force scan suitable for the extract
// endpoint; production use should add an index.
func (s *Server) getMessageContent(convStore conversationStorage, messageID string) (string, error) {
	if convStore == nil {
		return "", errStoreUnavailable
	}

	convs, err := convStore.List()
	if err != nil {
		return "", err
	}

	for _, summary := range convs {
		conv, err := convStore.Load(summary.ID)
		if err != nil {
			if errors.Is(err, storage.ErrConversationNotFound) {
				continue
			}
			return "", err
		}
		if conv.DeletedAt != nil {
			continue
		}
		for _, msg := range conv.Messages {
			if msg.ID == messageID {
				return msg.Content, nil
			}
		}
	}

	return "", errMessageNotFound
}
