// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/json"
	"strings"
	"time"
)

// SHARE VIEW (P0-108)
//
// What a share-link recipient receives, and only that.
//
// GET /share/{id} used to hand back the raw store rows -- *Conversation and
// every *Message -- while the dialog offering the link said one sentence:
// "Recipients can view this conversation (read-only)." Verified live against
// the running server, a recipient of that payload also got:
//
//	conversation.user_id          the sharer's account id
//	conversation.system_prompt    the sharer's standing instructions
//	metadata.thinking             the model's full chain of thought
//	metadata.attachments[].fileId a handle into /v1/files
//	every message in the TREE     including branches the user generated,
//	                              read, rejected and navigated away from
//
// The last one is the one that would surprise a user most: a regenerate leaves
// the discarded answer in the store, invisible in the app, and the share
// published it. Note the inversion the Markdown export makes plain -- an
// attachment's filename is dropped from an export the sharer keeps, and was
// published in a share the sharer does not control.
//
// So this is an allow-list, not a redaction pass. Fields arrive here by being
// named; a field added to Conversation or Message tomorrow is absent from a
// share until somebody decides it belongs, which is the direction the default
// has to point for a payload that leaves the machine.

// SharedAttachment names a file a turn carried.
//
// The id is deliberately gone. A fileId is not a label, it is a handle: it
// addresses /v1/files/{id}, and putting it in an unauthenticated payload turns
// "here is a transcript" into "here is a key". The name, type and size are what
// the transcript needs to stop lying about a turn that had a file on it.
type SharedAttachment struct {
	Name      string `json:"name"`
	MimeType  string `json:"mime_type,omitempty"`
	SizeBytes int64  `json:"size_bytes,omitempty"`
}

// SharedMessage is one turn as a recipient sees it.
type SharedMessage struct {
	ID        string      `json:"id"`
	Role      MessageRole `json:"role"`
	Type      string      `json:"type"`
	Text      string      `json:"text,omitempty"`
	ToolName  string      `json:"tool_name,omitempty"`
	Output    string      `json:"output,omitempty"`
	IsError   bool        `json:"is_error,omitempty"`
	CreatedAt time.Time   `json:"created_at"`

	// RecoveredFromReasoning marks a turn whose visible text was empty and was
	// recovered from the reasoning channel. The recipient is told, for the same
	// reason ExportMessage stamps it: a transcript must never pass reasoning off
	// as a reply without saying so.
	RecoveredFromReasoning bool `json:"recovered_from_reasoning,omitempty"`

	Attachments []SharedAttachment `json:"attachments,omitempty"`
}

// SharedConversation is the whole payload.
//
// UserID, SystemPrompt, FolderID, ProjectID, Tags, per-message token counts and
// per-message cost are all absent by omission rather than by being blanked:
// they are the sharer's, not the conversation's.
type SharedConversation struct {
	Title          string          `json:"title"`
	Model          string          `json:"model"`
	Classification string          `json:"classification"`
	CreatedAt      time.Time       `json:"created_at"`
	UpdatedAt      time.Time       `json:"updated_at"`
	Messages       []SharedMessage `json:"messages"`

	// BranchesOmitted counts turns that exist in the store and are NOT in this
	// payload because the user navigated away from them. It is reported rather
	// than silently dropped so the viewer can say "this is the thread you kept",
	// and so a reader of the JSON can tell trimming from truncation.
	BranchesOmitted int `json:"branches_omitted"`
}

// SharedView builds the recipient's payload from a conversation and its stored
// messages.
//
// Only the ACTIVE PATH is included -- root to active leaf, the exact thread the
// app renders and the user believes they are sharing. GetActivePath is reused
// rather than reimplemented so a share and the app cannot disagree about which
// answer is the current one.
//
// System-role turns are dropped. A system message is configuration the sharer
// wrote for the model, not something anyone said in the conversation, and it is
// the same content as the system_prompt this payload already withholds.
func SharedView(conv *Conversation, messages []*Message) SharedConversation {
	out := SharedConversation{}
	if conv == nil {
		return out
	}

	out.Title = conv.Title
	out.Model = conv.Model
	out.Classification = conv.Classification
	out.CreatedAt = conv.CreatedAt
	out.UpdatedAt = conv.UpdatedAt
	out.Messages = []SharedMessage{}

	index := make(map[string]*Message, len(messages))
	for _, m := range messages {
		index[m.ID] = m
	}

	path := GetActivePath(conv, messages)
	if len(path) == 0 {
		// A conversation with no RootID recorded has no navigable thread. Older
		// rows are like this. Falling back to "send everything" would defeat the
		// point of the function, so the honest answer is the stored order, which
		// for an unbranched conversation is the same thread.
		for _, m := range messages {
			path = append(path, m.ID)
		}
	}

	onPath := make(map[string]bool, len(path))
	for _, id := range path {
		onPath[id] = true
	}

	for _, id := range path {
		msg, ok := index[id]
		if !ok {
			continue
		}
		if msg.Role == RoleSystem {
			continue
		}
		out.Messages = append(out.Messages, sharedMessage(msg))
	}

	for _, m := range messages {
		if !onPath[m.ID] {
			out.BranchesOmitted++
		}
	}

	return out
}

// sharedMessage converts one stored message.
func sharedMessage(msg *Message) SharedMessage {
	content, metadata := recoverContent(msg)

	sm := SharedMessage{
		ID:        msg.ID,
		Role:      msg.Role,
		Type:      content.Type,
		Text:      content.Text,
		CreatedAt: msg.CreatedAt,
		// ToolName travels and tool INPUT does not. Naming the tool is what the
		// transcript needs; the arguments are where local filesystem paths and
		// pasted secrets end up.
		ToolName: content.ToolName,
		Output:   content.Output,
		IsError:  content.IsError,
	}

	if recoveredFromReasoning(metadata) {
		sm.RecoveredFromReasoning = true
	}
	for _, a := range attachmentsOf(metadata) {
		if strings.TrimSpace(a.Name) == "" {
			continue
		}
		sm.Attachments = append(sm.Attachments, SharedAttachment{
			Name:      a.Name,
			MimeType:  a.MimeType,
			SizeBytes: a.SizeBytes,
		})
	}
	return sm
}

// recoveredFromReasoning reports whether recoverContent stamped this metadata.
func recoveredFromReasoning(metadata json.RawMessage) bool {
	if len(metadata) == 0 {
		return false
	}
	var fields struct {
		From string `json:"content_recovered_from"`
	}
	if err := json.Unmarshal(metadata, &fields); err != nil {
		return false
	}
	return fields.From != ""
}
