// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// POST /api/v1/conversations/import — Import conversation

// MaxImportBodySize caps an uploaded export file.
//
// Deliberately equal to MaxRequestBodySize: MaxBodyMiddleware already clamps every
// POST body to that value and a handler cannot raise the ceiling (see the comment
// on MaxBodyMiddleware, written after a handler advertised 8 MB while being
// enforced at 1 MB), so any larger number here would be a number the endpoint does
// not actually honor. It is re-applied inside the handler because the limit must
// also hold when the router is mounted without the middleware chain, which is how
// the server is driven in tests.
const MaxImportBodySize = MaxRequestBodySize

// importResponse is the 201 body: the stored conversation plus the two facts a
// client cannot derive from it — which file it came from, and how much came back.
type importResponse struct {
	*chat.Conversation
	SourceID         string `json:"source_id"`
	MessagesImported int    `json:"messages_imported"`
}

// handleImportConversation restores a conversation produced by
// handleExportConversation, either plaintext JSON or the AES-256-GCM form.
//
// The request body is the export file itself, byte for byte, so a client uploads
// exactly what it downloaded with no repackaging step:
//
//	curl -X POST .../import --data-binary @conversation-abc.json
//	curl -X POST .../import -H 'X-Import-Passphrase: hunter2' \
//	     --data-binary @conversation-abc.bin
//
// Design decisions:
//
//   - ID collision is made impossible rather than detected. The conversation
//     always gets a new server-minted ID and the ID inside the file comes back as
//     source_id. ChatStore is one file per conversation keyed by ID
//     (filePath = baseDir/{id}.json), so honoring an ID out of an untrusted file
//     would hand the uploader the filename: an overwrite of any conversation whose
//     ID they can guess, and a path escape for an ID like "../../secrets".
//     Importing the same file twice therefore yields two conversations and leaves
//     the first untouched.
//   - Message IDs are kept as exported. They are only ever resolved within one
//     conversation file (ParentID, ActiveChildID, ActivePath) and never reach the
//     filesystem, and ForkConversation already reuses message IDs across
//     conversations, so keeping them costs nothing and preserves the tree exactly.
//   - AC-3: the importer owns the result. ExportConversation carries no user_id,
//     so there is nothing in the file to spoof, but UserID is assigned from the
//     authenticated request regardless.
//   - The passphrase travels in a header, never a query parameter. The export
//     handler tolerates ?passphrase= only because its GET form predates the POST
//     form; there is no GET here, so there is no reason to put a secret where
//     access logs and browser history keep it.
//
// AU-3: audit logs the import event.
func (s *Server) handleImportConversation(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	userID := getUserID(r)

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxImportBodySize))
	if err != nil {
		// M-29 pattern: errors.As with *http.MaxBytesError, not string comparison.
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			s.writeProblem(w, ProblemValidationBodyTooLarge(MaxImportBodySize))
			return
		}
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		s.writeProblem(w, ProblemValidationInvalidParameter("body", "request body is empty; POST the exported file as the body"))
		return
	}

	// An encrypted export is version||salt||nonce||ciphertext, so it can never begin
	// with '{'. Sniffing the first byte in addition to Content-Type keeps
	// `curl --data-binary @file.bin` working, which sends the default form type
	// rather than application/octet-stream.
	encrypted := strings.HasPrefix(r.Header.Get("Content-Type"), "application/octet-stream") || trimmed[0] != '{'

	var conv *chat.Conversation
	var messages []*chat.Message

	if encrypted {
		passphrase := r.Header.Get("X-Import-Passphrase")
		if passphrase == "" {
			s.writeProblem(w, ProblemValidationInvalidParameter("X-Import-Passphrase",
				"encrypted export requires the passphrase in the X-Import-Passphrase header"))
			return
		}
		conv, messages, err = chat.ImportEncrypted(body, passphrase)
	} else {
		conv, messages, err = chat.ImportJSON(body)
	}
	if err != nil {
		// A wrong passphrase and a corrupted ciphertext are indistinguishable to the
		// GCM tag check by design, so both land here as one 400 rather than a guess
		// about which one happened.
		s.writeProblem(w, ProblemValidationInvalidParameter("body", err.Error()))
		return
	}

	// A conversation with no messages has no root, and every read path assumes
	// RootID resolves — ImportJSON leaves it empty when the tree is empty.
	if len(messages) == 0 {
		s.writeProblem(w, ProblemValidationInvalidParameter("conversation.messages", "export contains no messages"))
		return
	}

	// Classification drives handling, banners, and share rules, so an unrecognized
	// value from a hand-edited file is rejected rather than stored and displayed.
	//
	// P0-111. This block used to open with
	//
	//	if conv.Classification == "" { conv.Classification = "unclassified" }
	//
	// which is the exact inverse of the defect the export side had: one end
	// refused to write a marking, the other invented one. The reachability
	// argument makes it sharper rather than softer. After P0-107 no RigRun
	// export can produce an unmarked file, so a file arriving here without a
	// marking is a HAND-EDITED one -- and a hand-edited file whose marking is
	// missing is precisely the file that must not be stamped UNCLASSIFIED and
	// filed away as if a human had said so.
	//
	// Refusing costs the user an edit to one line of a JSON file they already
	// opened. Defaulting costs them a conversation that says UNCLASSIFIED on
	// every subsequent export while nobody ever decided that it was.
	if conv.Classification == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("conversation.classification",
			"the file carries no classification; add one (unclassified, cui, confidential, secret, top_secret) before importing -- an unmarked file is not an unclassified file"))
		return
	}
	if err := chat.ValidateClassification(conv.Classification); err != nil {
		s.writeChatError(w, r, err)
		return
	}

	sourceID := conv.ID
	newID, idErr := newImportedConversationID()
	if idErr != nil {
		s.writeError(w, http.StatusServiceUnavailable,
			"the system entropy source failed, so no conversation identifier could be minted; nothing was imported")
		return
	}
	conv.ID = newID
	conv.UserID = userID
	// Sidebar order is UpdatedAt-descending (ChatStore.ListConversations), so
	// restoring a two-year-old conversation with its original UpdatedAt would drop
	// it off the bottom of the list and read as "the import did nothing". CreatedAt
	// is left as exported — that one is a fact about the conversation.
	conv.UpdatedAt = time.Now()

	// The envelope has no system_prompt field, but CreateConversation stores the
	// prompt in the root sentinel message and that message does round-trip. Without
	// this, an imported conversation would keep generating with no system prompt at
	// all. ImportJSON sets RootID from messages[0], which flattenExportTree emits
	// first.
	if root := messages[0]; root.Role == chat.RoleSystem && root.Content.Type == "text" {
		conv.SystemPrompt = root.Content.Text
	}

	// Messages carry the conversation ID they were exported under; re-stamp them or
	// every message in the new conversation points at the old one.
	for _, m := range messages {
		m.ConversationID = conv.ID
	}

	// Store().SaveConversation rather than SaveForkedConversation: that helper does
	// the same persistence but stamps action=save_forked_conversation into the audit
	// log, and an AU-3 line has to name the operation that actually happened.
	if err := svc.Store().SaveConversation(conv, messages); err != nil {
		s.writeChatError(w, r, err)
		return
	}

	// AU-3: audit log. source_conv is the ID printed on the file, which is the only
	// identifier the user has when asking where an import went.
	log.Printf("[AUDIT] action=import_conversation user=%s conv=%s source_conv=%s messages=%d encrypted=%v",
		userID, conv.ID, sourceID, len(messages), encrypted)

	s.writeJSON(w, http.StatusCreated, importResponse{
		Conversation:     conv,
		SourceID:         sourceID,
		MessagesImported: len(messages),
	})
}

// newImportedConversationID mints an ID in the same shape as the chat package's
// generateConvID ("conv_" + 16 hex chars). Reimplemented rather than exported
// because the chat package keeps ID minting private on purpose; the shape matters
// only so that imported conversations are indistinguishable from created ones in
// URLs and audit lines.
//
// P0-260: fails closed for the same reason chat/service.go's generateConvID
// does, and the "same shape as created ones" contract now includes the failure
// behaviour, not only the format.
func newImportedConversationID() (string, error) {
	b := make([]byte, 8)
	if _, err := randRead(b); err != nil {
		return "", fmt.Errorf("cannot mint a conversation id: the system entropy source failed: %w", err)
	}
	return "conv_" + hex.EncodeToString(b), nil
}
