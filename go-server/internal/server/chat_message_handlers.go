// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// POST /api/v1/conversations/{id}/messages — Add message

func (s *Server) handleChatAddMessage(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")

	var req chat.AddMessageRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	// P3-65: `/code` IS DELIBERATELY NOT INTERCEPTED HERE.
	//
	// This route used to sniff the message text for `/code ...` and, on a
	// match, drive the Code Mode controller instead of storing the message.
	// The row's own stated resolution is "either a real command with ownership
	// and gating, or it is not intercepted at all", and every property that
	// would make it a real command was missing:
	//
	//   - NO SCOPE GATE, and that is the sharp one. `POST /v1/code/mode` is
	//     registered as toolScope(...) -- RequireScopeOrAdmin("tools") -- with
	//     a comment in setupRoutes saying that approving a plan "dispatches
	//     real tool calls through the very executor those two routes are gated
	//     for, and this must not become the unguarded door to it." THIS route
	//     is registered with a bare s.route(...), no scope middleware at all,
	//     so the intercept WAS that unguarded door: a token with no "tools"
	//     scope reached Toggle / SubmitTask / HandleAction by sending a chat
	//     message.
	//   - NO OWNERSHIP CHECK. convID was only logged. The conversation was
	//     never resolved, so it was never checked to exist or to belong to the
	//     caller.
	//   - A PROCESS-WIDE SINGLETON. s.codeModeController is one controller for
	//     the whole server, so one user's `/code approve` approved whatever
	//     plan was in flight, whoever had submitted it.
	//   - A REQUEST-SCOPED CONTEXT for work that outlives the request:
	//     `/code approve` ran under context.WithTimeout(r.Context(), 30s) with
	//     a deferred cancel, i.e. cancelled the moment the handler returned.
	//   - A 60-SECOND BLOCKING LLM CALL inside an HTTP handler, for
	//     `/code <anything that is not a known subcommand>`.
	//   - AND IT ATE THE MESSAGE. svc.AddMessage was never reached on this
	//     path, so the text the user typed was never stored, and the response
	//     was a Code Mode status object where the client's contract says a
	//     Message -- the "undefined, undefined NaN, NaN" separator in P3-96.
	//
	// Fixing those properly means per-user controllers and background
	// execution in internal/plan: a different change in a different package.
	// Removing the intercept is the other half of the row's own disjunction,
	// and it is the half that removes a privilege-escalation path rather than
	// adding one. The gated POST /v1/code/mode remains the only way to drive
	// Code Mode, and stores/codeModeStore.ts -- the only client that drives
	// it -- already calls exactly that.
	//
	// A `/code ...` message is therefore stored and sent like any other text.
	// The desktop has no slash-command system (P3-96), so that is also what it
	// looks like to the user.
	msg, err := svc.AddMessage(getUserID(r), convID, req)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	s.notifyConversationIndexed(convID)
	s.writeJSON(w, http.StatusCreated, msg)
}

// notifyConversationIndexed schedules a short-debounced index update for a
// conversation after a message is added, edited, regenerated, or deleted so
// new turns are visible to semantic search and memory within seconds while the
// periodic sweep remains as a catch-up backstop (R2).
func (s *Server) notifyConversationIndexed(convID string) {
	if convID == "" {
		return
	}
	s.mu.RLock()
	idx := s.backgroundIndexer
	s.mu.RUnlock()
	if idx != nil {
		idx.NotifyConversation(convID)
	}
}

// GET /api/v1/conversations/{id}/messages/{msgId} — Get message

func (s *Server) handleChatGetMessage(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")

	msg, err := svc.GetMessage(getUserID(r), convID, msgID)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	s.writeJSON(w, http.StatusOK, msg)
}

// PUT /v1|/api/v1 /conversations/{id}/messages/{msgId} — Edit message (branches)

// editMessageRequest is the body of the edit route, and it exists because the
// route had THREE callers describing the body three ways.
//
// FINISH.md P0-276's family, in the handler the desktop actually calls. This
// handler decoded straight into chat.MessageContent, whose text lives at
// `.text` under `.type == "text"`. The desktop sends `{"content": "..."}`
// (conversationStore.ts updateMessageContent), which decodes cleanly into a
// zero MessageContent -- no error, no field left over -- so the edit was stored
// with EMPTY content and answered 200. Measured through the real mux, sending
// the desktop's own body:
//
//	PROBE put-desktop-shape status=200 body={... "content":{"type":""} ...}
//
// The user's edited text was gone and the UI was told the edit succeeded. That
// is P0-127/P3-193/P0-276's accepts-and-drops shape, except it destroys the
// payload rather than ignoring it.
//
// Both spellings are accepted because both are already in the field, and an
// UNRESOLVABLE body is a 400 rather than an empty edit. There is no fallback to
// "" anywhere in here: every path either produces content the caller supplied
// or refuses.
type editMessageRequest struct {
	// Content is the desktop's spelling: a bare string, or a nested
	// MessageContent object.
	Content json.RawMessage `json:"content,omitempty"`
	// The flattened MessageContent spelling openapi.yaml documents.
	Type string `json:"type,omitempty"`
	Text string `json:"text,omitempty"`
}

// resolve returns the content the caller meant, or an error naming why the body
// could not be read as an edit.
func (req editMessageRequest) resolve() (chat.MessageContent, error) {
	if len(req.Content) > 0 {
		var text string
		if err := json.Unmarshal(req.Content, &text); err == nil {
			if text == "" {
				return chat.MessageContent{}, errors.New("content must not be empty")
			}
			return chat.MessageContent{Type: "text", Text: text}, nil
		}
		var nested chat.MessageContent
		if err := json.Unmarshal(req.Content, &nested); err != nil {
			return chat.MessageContent{}, errors.New("content must be a string or a message-content object")
		}
		return validatedEditContent(nested)
	}
	return validatedEditContent(chat.MessageContent{
		Type: req.Type,
		Text: req.Text,
	})
}

func validatedEditContent(c chat.MessageContent) (chat.MessageContent, error) {
	if c.Type == "" {
		return chat.MessageContent{}, errors.New("content type is required")
	}
	if c.Type == "text" && c.Text == "" {
		return chat.MessageContent{}, errors.New("content.text must not be empty")
	}
	return c, nil
}

func (s *Server) handleChatEditMessage(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")

	var req editMessageRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	content, err := req.resolve()
	if err != nil {
		// Not ProblemValidationInvalidBody: that constructor DISCARDS the error
		// it is handed and always writes "Request body is malformed or contains
		// invalid JSON", which is untrue here -- the JSON parsed fine and the
		// problem is which field it carried. A caller that cannot tell a syntax
		// error from an empty edit has to guess, which is how the silent-empty
		// behaviour survived. (The discard itself is in internal/httputil and is
		// reported, not fixed here.)
		s.writeProblem(w, ProblemValidationInvalidParameter("content", err.Error()))
		return
	}

	msg, err := svc.EditMessage(getUserID(r), convID, msgID, content)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	s.notifyConversationIndexed(convID)
	s.writeJSON(w, http.StatusOK, msg)
}

// DELETE /api/v1/conversations/{id}/messages/{msgId} — Delete message

func (s *Server) handleChatDeleteMessage(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")

	if err := svc.DeleteMessage(getUserID(r), convID, msgID); err != nil {
		s.writeChatError(w, r, err)
		return
	}

	s.notifyConversationIndexed(convID)
	w.WriteHeader(http.StatusNoContent)
}

// POST /api/v1/conversations/{id}/messages/{msgId}/regenerate — Regenerate

func (s *Server) handleChatRegenerateMessage(w http.ResponseWriter, r *http.Request) {
	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")

	msg, err := svc.RegenerateMessage(getUserID(r), convID, msgID)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	s.notifyConversationIndexed(convID)
	s.writeJSON(w, http.StatusCreated, msg)
}
