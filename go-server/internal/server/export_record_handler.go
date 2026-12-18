// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"strconv"
)

// POST /v1/conversations/{id}/export/record — record a client-rendered export

// handleRecordClientExport puts an export that the client rendered itself into
// the tamper-evident audit chain.
//
// P0-103, the half no server-side fix can reach on its own.
//
// The desktop ExportDialog does NOT ask the server for JSON, Markdown or the
// encrypted archive. It builds the file in the renderer (export-utils.ts) and
// hands the bytes straight to the browser via URL.createObjectURL. That is a
// deliberate design -- the passphrase for an encrypted export never leaves the
// renderer -- but it means the product's PRIMARY export path made no request at
// all, and was therefore structurally incapable of producing an audit record.
// Fixing the server handler alone would have left the chain exactly as blind as
// it was, while making it look fixed.
//
// So the contract is inverted: the client must call this endpoint and get a 204
// BEFORE it writes a single byte. No record, no export. That is what makes the
// chain's coverage of the export boundary real rather than advisory -- deleting
// the call in export-utils.ts does not silently drop the audit record, it stops
// the export.
//
// What the client is TRUSTED for, and what it is not:
//
//   - The user identity is NOT client-asserted. It comes from the request
//     context, which JWTAuthMiddleware stamped from the credential.
//   - The classification is NOT client-asserted. It is read from this server's
//     own store, so a client claiming "unclassified" over a SECRET conversation
//     still produces a SECRET record.
//   - Ownership is checked here (AC-3) exactly as it is on the export route, so
//     this cannot be used to confirm that another user's conversation exists.
//     A conversation the caller does not own is 404, not 403.
//   - format, encrypted, message_count and rendered_by ARE client-reported and
//     are recorded as the client's description of the file it wrote. They are
//     the shape of the export, which only the renderer knows.
func (s *Server) handleRecordClientExport(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	if convID == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "conversation ID is required"))
		return
	}

	// AC-3: the caller must own the conversation. writeChatError maps a
	// not-found or not-owned conversation to 404 without distinguishing them.
	conv, _, err := svc.GetConversation(getUserID(r), convID)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	var body struct {
		Format       string `json:"format"`
		Encrypted    bool   `json:"encrypted"`
		MessageCount *int   `json:"message_count,omitempty"`
		RenderedBy   string `json:"rendered_by"`
		// Classification is accepted and deliberately ignored. The client sends
		// what it believes it marked the file with; the record uses the store's
		// value. A disagreement is recorded rather than resolved -- see below.
		Classification string `json:"classification,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		s.writeProblem(w, ProblemValidationInvalidParameter("body", "invalid JSON body"))
		return
	}

	if body.Format == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("format", "format is required"))
		return
	}
	// P0-86: the full classification policy, not merely "is a banner
	// obtainable".
	//
	// The marking still has to be determinable for the reason the original
	// check gave -- chat.ExportJSON refuses without one, and this endpoint is
	// the gate the client waits on -- but determinable is not the same as
	// permitted. Checking only for a banner let a SECRET conversation through
	// with a 204 and a tidy audit record saying it left the building.
	//
	// The marking is read from conv (this server's store), never from
	// body.Classification. body.Encrypted is the client's report about a file
	// only the client can see; that bounds what this check is worth for the CUI
	// encryption requirement, and bounds it not at all for SECRET and TOP
	// SECRET, which are refused without reference to it.
	if !s.allowExport(w, r, convID, body.Format, conv.Classification, body.Encrypted, conv, map[string]string{
		"rendered_by": renderedBy(body.RenderedBy),
	}) {
		return
	}

	extra := map[string]string{
		"rendered_by": renderedBy(body.RenderedBy),
		"encrypted":   strconv.FormatBool(body.Encrypted),
	}
	if body.MessageCount != nil {
		extra["client_message_count"] = strconv.Itoa(*body.MessageCount)
	}
	// A client that thinks the file is marked differently from the store is
	// either stale or lying. Either way the auditor wants to see it, and
	// neither is a reason to refuse the record: the file has not been written
	// yet, and refusing would mean the export happens with no record at all.
	if body.Classification != "" && body.Classification != conv.Classification {
		extra["client_claimed_classification"] = body.Classification
	}

	s.auditExport(r, "conversation.export", convID, body.Format, conv, extra)

	w.WriteHeader(http.StatusNoContent)
}

// renderedBy names the surface that built the file. An unset value is reported
// as unknown rather than guessed at, for the same reason auditid never invents
// a user: an audit field that is confidently wrong is worse than one that
// admits it does not know.
func renderedBy(v string) string {
	switch v {
	case "desktop", "mobile", "tui", "cli":
		return v
	case "":
		return "unspecified-client"
	default:
		return "unrecognized-client"
	}
}
