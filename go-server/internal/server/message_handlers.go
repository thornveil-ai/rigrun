// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"
	"strconv"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// MessageResponse represents a message in API responses.
type MessageResponse struct {
	ID           string    `json:"id"`
	Role         string    `json:"role"`
	Content      string    `json:"content"`
	Timestamp    time.Time `json:"timestamp"`
	TokenCount   int       `json:"token_count,omitempty"`
	DurationMs   int64     `json:"duration_ms,omitempty"`
	TokensPerSec float64   `json:"tokens_per_sec,omitempty"`
	ToolName     string    `json:"tool_name,omitempty"`
	ToolInput    string    `json:"tool_input,omitempty"`
	ToolResult   string    `json:"tool_result,omitempty"`
}

// DEFAULT/MAX message page sizes for handleListMessages.
//
// The desktop asks for 50 (PAGE_SIZE in conversationStore.ts). The cap exists
// because `limit` arrives from the client and an unbounded one turns a scroll
// into a whole-history serialisation.
const (
	defaultMessagePageSize = 50
	maxMessagePageSize     = 500
)

// handleListMessages handles GET /v1/conversations/{id}/messages.
//
// FINISH.md P0-289 and P0-262. THIS ROUTE ANSWERED 404 FOR EVERY CONVERSATION
// IN THE PRODUCT, and it is the route the desktop's scroll-back pagination
// calls (`loadMoreMessages` and `loadOlderMessages` in conversationStore.ts).
//
// It read `s.conversationStore` -- internal/storage, the pre-chat store under
// ~/.rigrun/conversations -- while EVERY OTHER route on this prefix reads the
// chat store under ~/.rigrun/chat through `getConvStore`. Both stores are still
// constructed in cmd/serve, so nothing failed loudly; the reader simply looked
// in a directory no live write path populates any more. Measured through the
// real mux with both stores wired exactly as cmd/serve wires them:
//
//	PROBE get-conv-apiv1        status=200 message_count=3
//	PROBE list-messages-apiv1   status=404 detail="Conversation not found"
//
// The response is `PagedResult[*chat.Message]`, which is the shape the client
// has always read (`msgResult.items`, `msgResult.next_cursor`). P0-262 recorded
// that as "a client typed against a third shape"; it is not -- the client is
// the only layer that was ever right about this route, and the bare array the
// handler wrote is what `openapi.yaml` had been corrected to describe. Both the
// document and the handler now describe the client's shape.
//
// `limit` and `cursor` were previously accepted and ignored, which is the
// accepts-and-drops shape of P0-127/P3-193/P0-276. They are honoured.
func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if convID == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "urn:rigrun:error:validation:invalid_parameter",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Conversation ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	svc := s.getChatService(w, r)
	if svc == nil {
		return
	}

	limit := defaultMessagePageSize
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:validation:invalid_parameter",
				Title:    "Invalid Request",
				Status:   http.StatusBadRequest,
				Detail:   "limit must be a positive integer",
				Instance: r.URL.Path,
			})
			return
		}
		limit = min(n, maxMessagePageSize)
	}

	_, messages, err := svc.GetConversation(getUserID(r), convID)
	if err != nil {
		s.writeChatError(w, r, err)
		return
	}

	// `cursor` is the id of the OLDEST message the caller already holds; the
	// page returned is the messages immediately before it. That is what the
	// desktop means by it -- loadOlderMessages passes its top-most anchor --
	// and an unknown cursor is a 400 rather than a silent rewind to the end,
	// because silently returning the newest page to a caller scrolling
	// backwards duplicates messages it already has.
	end := len(messages)
	if cursor := r.URL.Query().Get("cursor"); cursor != "" {
		idx := -1
		for i, m := range messages {
			if m != nil && m.ID == cursor {
				idx = i
				break
			}
		}
		if idx < 0 {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:validation:invalid_parameter",
				Title:    "Invalid Request",
				Status:   http.StatusBadRequest,
				Detail:   "cursor does not name a message in this conversation",
				Instance: r.URL.Path,
			})
			return
		}
		end = idx
	}

	start := max(end-limit, 0)
	page := messages[start:end]

	out := chat.PagedResult[*chat.Message]{
		Items: page,
		Total: len(messages),
	}
	// Items is `[]T` with no omitempty, so an empty page must still marshal as
	// [] and not null -- the client indexes it.
	if out.Items == nil {
		out.Items = []*chat.Message{}
	}
	if start > 0 && len(page) > 0 {
		out.NextCursor = page[0].ID
	}

	s.writeJSON(w, http.StatusOK, out)
}
