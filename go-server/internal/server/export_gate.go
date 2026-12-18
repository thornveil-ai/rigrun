// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"errors"
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// SERVER-SIDE EXPORT GATE
//
// P0-86 / P0-102 / P0-111. The export policy lived only in the renderer: the
// desktop app checked classification-guard.ts and hid the context-menu item,
// curl did not, and got the file. This function is what every conversation-
// scoped export door asks before a byte is rendered, so the answer cannot
// differ between them and cannot be skipped by not being the desktop app.
//
// P0-2661. THIS HEADER USED TO LIST THE DOORS, AND THE LIST WAS THE DEFECT.
// It said "RigRun has three export entry points" and named three;
// handleExportArtifact was a fourth, registered in the same router, and the
// enumeration never counted it. P0-86 / P0-102 / P0-111 closed the three the
// comment knew about and the comment was then read as proof the job was done
// -- so a conversation marked SECRET answered 403 on /export and 200 on
// /artifacts/{aid}/export for as long as anyone believed it.
//
// The list is therefore NOT repeated here. It is DERIVED from the router by
// TestP0_2661_EveryRegisteredExportDoorConsultsTheGate
// (p0_2661_export_door_census_test.go), which reads server.go's own
// registrations and fails when a conversation-scoped route whose path
// contains /export reaches a handler that never calls this function. A fifth
// door is a failing test on the day it is added rather than a comment that
// quietly becomes wrong. WAVES.md, wave 64: compute it, do not transcribe it
// beside the thing it is supposed to match.
//
// It follows 31C's principle exactly: the classification is read from THIS
// server's store, never from the request. A client cannot talk its way past the
// gate by describing the conversation differently than the store does.

// allowExport reports whether an export may proceed.
//
// When it returns false it has already written the audit record and the HTTP
// problem response, so the caller returns immediately and writes nothing.
//
// conv may be nil (the /v1 route holds a storage.StoredConversation, not a
// chat.Conversation); classification is passed separately so the audit record
// carries the marking either way. extra adds route-specific fields to the
// blocked record and may be nil.
func (s *Server) allowExport(
	w http.ResponseWriter,
	r *http.Request,
	convID, format, classification string,
	encrypted bool,
	conv *chat.Conversation,
	extra map[string]string,
) bool {
	err := chat.CheckExportAllowed(classification, encrypted)
	if err == nil {
		return true
	}

	if extra == nil {
		extra = map[string]string{}
	}
	extra["reason"] = err.Error()
	// conv is nil on the /v1 route, and auditExport only stamps the marking
	// when it has a conversation. The marking is the single most important
	// field on a blocked-export record, so it goes in explicitly.
	if conv == nil && classification != "" {
		extra["classification"] = classification
	}
	s.auditExport(r, "conversation.export.blocked", convID, format, conv, extra)

	switch {
	case errors.Is(err, chat.ErrExportForbidden):
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:authorization:classification_block",
			Title:    "Classification Block",
			Status:   http.StatusForbidden,
			Detail:   err.Error(),
			Instance: r.URL.Path,
		})
	case errors.Is(err, chat.ErrExportNeedsEncryption):
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:authorization:classification_encryption_required",
			Title:    "Encryption Required",
			Status:   http.StatusForbidden,
			Detail:   err.Error(),
			Instance: r.URL.Path,
		})
	default:
		// ErrMissingClassification. 403 rather than 500: nothing is broken, the
		// server is declining to write a file whose handling caveat it does not
		// know. Reporting it as an internal error would invite a retry, and the
		// retry would be refused for the same reason forever -- the remedy is a
		// human recording the marking (PATCH classification), not a retry.
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:authorization:classification_unknown",
			Title:    "Classification Unknown",
			Status:   http.StatusForbidden,
			Detail:   err.Error() + " -- set one with PATCH /api/v1/conversations/{id} before exporting",
			Instance: r.URL.Path,
		})
	}
	return false
}
