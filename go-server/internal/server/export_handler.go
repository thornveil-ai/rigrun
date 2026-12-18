// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/chat"
)

// P0-103. Every line in this file that claimed to satisfy AU-3 used to read
//
//	log.Printf("[AUDIT] action=export_conversation user=%s conv=%s format=%s", ...)
//
// which writes to stdout. stdout is not the tamper-evident chain: audit.log is,
// and auditid.LogEvent is the only way into it. So the one boundary an audit
// chain exists to watch -- the point at which conversation content leaves the
// product as a file -- was the single boundary the chain had no record of. A
// chain with a hole at the exfiltration boundary is worse than no chain,
// because it certifies a completeness it does not have.
//
// The sibling share feature three files away has done this correctly the whole
// time (conversation.share, conversation.share.blocked), which is what makes
// this a defect rather than a missing capability.

// auditExport writes one record per export decision.
//
// Refusals are recorded too. "Someone tried to export SECRET content and the
// marking guard stopped them" is exactly the event an auditor is looking for,
// and it is invisible in a log that only records successes.
func (s *Server) auditExport(r *http.Request, event, convID, format string, conv *chat.Conversation, extra map[string]string) {
	meta := map[string]string{
		"conversation_id": convID,
		"format":          format,
	}
	// The marking comes from the store, never from the request: what left the
	// building is a property of the data, not of who asked for it.
	if conv != nil {
		meta["classification"] = conv.Classification
		meta["message_count"] = strconv.Itoa(conv.MessageCount)
	}
	for k, v := range extra {
		meta[k] = v
	}
	auditid.LogEvent(r.Context(), "", event, meta)
}

// exportFormatLabel names the file an audit record is about.
//
// The existing records use "encrypted" as the format for an encrypted archive
// rather than the underlying serialisation, and a blocked-export record has to
// be comparable with the successful ones written a few lines later, so the same
// naming is used rather than a second convention.
func exportFormatLabel(format string, encrypted bool) string {
	if encrypted {
		return "encrypted"
	}
	return format
}

// GET /api/v1/conversations/{id}/export — Export conversation

// handleExportConversation exports a conversation in JSON, Markdown, or encrypted format.
//
// Query parameters:
//   - format: json|markdown (default: json)
//   - encrypted: true|false (default: false)
//   - passphrase: required if encrypted=true
//
// AC-3: Verifies user owns the conversation.
// AU-3: writes conversation.export (or conversation.export.blocked) to the
// hash-chained audit log for every outcome.
func (s *Server) handleExportConversation(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	userID := getUserID(r)
	convID := r.PathValue("id")

	// AC-3: verify user owns conversation
	conv, messages, err := svc.GetConversation(userID, convID)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	// Support both GET (query params) and POST (JSON body) for export.
	// POST is preferred when a passphrase is involved to avoid URL leakage.
	var format string
	var encrypted bool
	var passphrase string

	if r.Method == http.MethodPost {
		var body struct {
			Format     string `json:"format"`
			Encrypted  bool   `json:"encrypted"`
			Passphrase string `json:"passphrase"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			s.writeProblem(w, ProblemValidationInvalidParameter("body", "invalid JSON body"))
			return
		}
		format = body.Format
		encrypted = body.Encrypted
		passphrase = body.Passphrase
	} else {
		format = r.URL.Query().Get("format")
		encrypted = r.URL.Query().Get("encrypted") == "true"
		passphrase = r.Header.Get("X-Export-Passphrase")
		if passphrase == "" {
			passphrase = r.URL.Query().Get("passphrase")
		}
	}

	if format == "" {
		format = "json"
	}

	// P0-86 / P0-102: the classification gate, on the server, before any bytes
	// are rendered.
	//
	// This file used to contain the word "classification" exactly once, in an
	// audit field, which meant a SECRET conversation exported HTTP 200 to any
	// HTTP client while the desktop app that shipped with it refused. The
	// desktop check was never a control -- it was a menu.
	//
	// The marking comes from conv, which came from the store, so a request
	// cannot assert its way past this. encrypted here is a FACT, not a claim:
	// this handler is the one about to call ExportEncrypted or not.
	if !s.allowExport(w, r, convID, exportFormatLabel(format, encrypted), conv.Classification, encrypted, conv, nil) {
		return
	}

	if encrypted && passphrase == "" {
		s.auditExport(r, "conversation.export.blocked", convID, "encrypted", conv, map[string]string{
			"reason": "passphrase is required when encrypted=true",
		})
		s.writeProblem(w, ProblemValidationInvalidParameter("passphrase", "passphrase is required when encrypted=true"))
		return
	}

	// Handle encrypted export
	if encrypted {
		data, err := chat.ExportEncrypted(conv, messages, passphrase)
		if err != nil {
			s.auditExport(r, "conversation.export.blocked", convID, "encrypted", conv, map[string]string{
				"reason": err.Error(),
			})
			s.writeProblem(w, ProblemServerInternal(err))
			return
		}

		s.auditExport(r, "conversation.export", convID, "encrypted", conv, map[string]string{
			"bytes": strconv.Itoa(len(data)),
		})

		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="conversation-%s.bin"`, convID))
		w.WriteHeader(http.StatusOK)
		w.Write(data)
		return
	}

	switch format {
	case "json":
		data, err := chat.ExportJSON(conv, messages)
		if err != nil {
			s.auditExport(r, "conversation.export.blocked", convID, "json", conv, map[string]string{
				"reason": err.Error(),
			})
			s.writeProblem(w, ProblemServerInternal(err))
			return
		}

		s.auditExport(r, "conversation.export", convID, "json", conv, map[string]string{
			"bytes": strconv.Itoa(len(data)),
		})

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="conversation-%s.json"`, convID))
		w.WriteHeader(http.StatusOK)
		w.Write(data)

	case "md", "markdown":
		data, err := chat.ExportMarkdown(conv, messages)
		if err != nil {
			s.auditExport(r, "conversation.export.blocked", convID, "markdown", conv, map[string]string{
				"reason": err.Error(),
			})
			s.writeProblem(w, ProblemServerInternal(err))
			return
		}

		s.auditExport(r, "conversation.export", convID, "markdown", conv, map[string]string{
			"bytes": strconv.Itoa(len(data)),
		})

		w.Header().Set("Content-Type", "text/markdown")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="conversation-%s.md"`, convID))
		w.WriteHeader(http.StatusOK)
		w.Write([]byte(data))

	default:
		s.auditExport(r, "conversation.export.blocked", convID, format, conv, map[string]string{
			"reason": "unsupported format",
		})
		s.writeProblem(w, ProblemValidationInvalidParameter("format", "must be 'json', 'md', or 'markdown'"))
	}
}
