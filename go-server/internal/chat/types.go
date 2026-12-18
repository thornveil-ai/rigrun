// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package chat provides the conversation and message engine for RigRun,
// supporting branching message trees, user-scoped access, and cost tracking.
package chat

import (
	"encoding/json"
	"time"
)

// CONVERSATION

// Conversation represents a chat conversation with branching support,
// user scoping, soft delete, and cost tracking.
type Conversation struct {
	ID             string     `json:"id"`
	UserID         string     `json:"user_id"`
	Title          string     `json:"title"`
	Model          string     `json:"model"`
	SystemPrompt   string     `json:"system_prompt,omitempty"`
	Classification string     `json:"classification"` // unclassified|cui|confidential|secret|top_secret
	FolderID       *string    `json:"folder_id,omitempty"`
	ProjectID      *string    `json:"project_id,omitempty"` // Feature 4: Projects/Workspaces
	Pinned         bool       `json:"pinned"`
	Archived       bool       `json:"archived"`
	DeletedAt      *time.Time `json:"deleted_at,omitempty"`
	Tags           []string   `json:"tags,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
	MessageCount   int        `json:"message_count"`
	TotalTokens    int        `json:"total_tokens"`
	TotalCost      float64    `json:"total_cost"` // cents
	RootID         string     `json:"root_id"`
	ActivePath     []string   `json:"active_path,omitempty"`
}

// MESSAGE

// Message represents a single message within a conversation tree.
// ParentID enables branching: nil means root, otherwise points to the parent message.
type Message struct {
	ID             string          `json:"id"`
	ConversationID string          `json:"conversation_id"`
	ParentID       *string         `json:"parent_id,omitempty"`
	ActiveChildID  *string         `json:"active_child_id,omitempty"`
	Role           MessageRole     `json:"role"`
	Content        MessageContent  `json:"content"`
	Model          *string         `json:"model,omitempty"`
	Tier           *string         `json:"tier,omitempty"`
	TokensInput    *int            `json:"tokens_input,omitempty"`
	TokensOutput   *int            `json:"tokens_output,omitempty"`
	Cost           *float64        `json:"cost,omitempty"`
	CreatedAt      time.Time       `json:"created_at"`
	EditedAt       *time.Time      `json:"edited_at,omitempty"`
	Status         MessageStatus   `json:"status"`
	Metadata       json.RawMessage `json:"metadata,omitempty"`

	// Classification is optional per-message provenance, added Phase 0.5 (2026-06-12).
	//
	// Conversation.Classification remains the enforcement ceiling (handling,
	// banner, storage, transmission — high-water mark across all messages and
	// artifacts). Message.Classification is provenance: which message
	// contributed which classification level, enabling spillage remediation
	// (purge the contaminated message instead of burning the whole conversation)
	// and partial release (share-by-link of the unclassified prefix).
	//
	// Optional / nullable on purpose: classification is never auto-assigned,
	// it's human-attested. A nil value means "inherit from conversation" —
	// the default for every message until a human explicitly marks one.
	// Without this field, the only safe share rule for a once-touched-by-CUI
	// conversation would be "never share," which neuters the already-shipped
	// share feature in precisely its high-value use cases.
	Classification *string `json:"classification,omitempty"`

	Children []string `json:"-"` // computed, not stored directly
}

// MESSAGE ROLE

// MessageRole defines the role of a message sender.
type MessageRole string

const (
	// RoleUser is a message from the human user.
	RoleUser MessageRole = "user"
	// RoleAssistant is a message from the AI assistant.
	RoleAssistant MessageRole = "assistant"
	// RoleSystem is a system/instruction message.
	RoleSystem MessageRole = "system"
	// RoleTool is a message from a tool invocation.
	RoleTool MessageRole = "tool"
)

// ValidRoles is the set of valid message roles.
var ValidRoles = map[MessageRole]bool{
	RoleUser:      true,
	RoleAssistant: true,
	RoleSystem:    true,
	RoleTool:      true,
}

// MESSAGE STATUS

// MessageStatus defines the delivery status of a message.
type MessageStatus string

const (
	// StatusPending means the message is queued for sending.
	StatusPending MessageStatus = "pending"
	// StatusSent means the message has been sent to the model.
	StatusSent MessageStatus = "sent"
	// StatusDelivered means the response has been fully received.
	StatusDelivered MessageStatus = "delivered"
	// StatusFailed means the message processing failed.
	StatusFailed MessageStatus = "failed"
	// StatusCancelled means the message was cancelled by the user.
	StatusCancelled MessageStatus = "cancelled"
)

// ValidStatuses is the set of valid message statuses.
var ValidStatuses = map[MessageStatus]bool{
	StatusPending:   true,
	StatusSent:      true,
	StatusDelivered: true,
	StatusFailed:    true,
	StatusCancelled: true,
}

// MESSAGE CONTENT

// MessageContent is polymorphic content based on the Type field.
//
// P4-29: the Type comment used to read `text, tool_use, tool_result, image,
// file, error` -- and the struct has no field capable of holding an image, a
// file, or an error. Nothing in the Go tree ever constructed one, so there was
// no live data loss; the DECLARATION was the defect. The next person to add
// image support would reasonably read that comment as "the schema already
// accommodates this", set Type: "image", and lose the payload silently at the
// first marshal.
//
// So the list now names only what the struct can carry, and the three that
// were removed are accounted for here rather than deleted without trace:
//
//	image, file  Attachments are NOT MessageContent. They live in
//	             Message.Metadata under "attachments" -- the shape
//	             useSendMessage.ts writes and message-bubble.tsx renders --
//	             and that is why the JSON export has always carried them.
//	             See exportAttachment in export.go.
//	error        A failed turn is recorded by Message.Status (StatusFailed)
//	             and Message.Error, not by a content part. tool_result
//	             carries its own failure in IsError.
//
// Adding a name back to this list is a schema change and a store migration,
// not a comment edit. TestDeclaredContentTypesHaveFields reads both halves
// out of this file and fails if they disagree, so the list cannot drift ahead
// of the fields again.
type MessageContent struct {
	Type string `json:"type"` // text, tool_use, tool_result
	// For type="text":
	Text string `json:"text,omitempty"`
	// For type="tool_use":
	ToolID   string          `json:"tool_id,omitempty"`
	ToolName string          `json:"tool_name,omitempty"`
	Input    json.RawMessage `json:"input,omitempty"`
	// For type="tool_result":
	ToolUseID string `json:"tool_use_id,omitempty"`
	Output    string `json:"output,omitempty"`
	IsError   bool   `json:"is_error,omitempty"`
}

// CONVERSATION META (lightweight list response)

// ConversationMeta is a lightweight representation for list responses.
type ConversationMeta struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Model   string `json:"model"`
	Preview string `json:"preview"`
	// Classification is the conversation's marking, carried in the list so a
	// client can distinguish an UNCLASSIFIED conversation from one whose
	// marking was never recorded (empty) BEFORE the user attempts an export and
	// is refused. Empty is not a synonym for "unclassified" anywhere in this
	// codebase -- see storage.StoredConversation.Classification.
	Classification string    `json:"classification,omitempty"`
	Pinned         bool      `json:"pinned"`
	Archived       bool      `json:"archived"`
	FolderID       *string   `json:"folder_id,omitempty"`
	ProjectID      *string   `json:"project_id,omitempty"` // Feature 4: Projects/Workspaces
	MessageCount   int       `json:"message_count"`
	TotalTokens    int       `json:"total_tokens"`
	TotalCost      float64   `json:"total_cost"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// PAGINATION

// PageCursor defines cursor-based pagination parameters.
type PageCursor struct {
	After  string `json:"after,omitempty"`
	Before string `json:"before,omitempty"`
	Limit  int    `json:"limit"`
}

// PagedResult is a generic paginated result.
type PagedResult[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"next_cursor,omitempty"`
	PrevCursor string `json:"prev_cursor,omitempty"`
	Total      int    `json:"total"`
}

// CLASSIFICATION

// ValidClassifications is the set of valid classification levels.
//
// FINISH.md P0-99. "fouo" is a member. It was not, and that single absence is
// what made the client map FOUO onto "confidential": the renderer offered a
// level the store could not hold, so it substituted the nearest thing the store
// WOULD accept. A user picked a dissemination control and the conversation came
// back stamped with a national-security classification -- an upgrade nobody
// chose, rendered in the same amber as CUI so it did not even look wrong.
//
// FOUO is added HERE rather than removed from the TypeScript enum because this
// map was the outlier, not the client. Every other layer of the server already
// implements FOUO: security.ParseClassification canonicalises it to CUI Basic
// citing 32 CFR Part 2002, tools.FilterToolsByClassification and
// storage/projects.go both spell it `case "cui", "fouo":`, sandbox/hostpolicy.go
// air-gaps it alongside CUI, and routingapi declares ClassFOUO on the wire.
// Deleting FOUO from the client would have made the renderer disagree with all
// of that to satisfy one map.
//
// This is NOT the enum unification (P3-158, Wave 36). Go still carries
// "confidential", which the TypeScript enum does not; that half is untouched.
//
// Three tables are keyed by this set and must stay in lockstep with it:
// classificationBanners (export.go), exportDispositions (export_policy.go), and
// reclassifyDirection's rank (server/chat_handlers.go). The first two are
// pinned by TestClassificationTablesCoverValidClassifications in this package.
var ValidClassifications = map[string]bool{
	"unclassified": true,
	"cui":          true,
	"fouo":         true,
	"confidential": true,
	"secret":       true,
	"top_secret":   true,
}

// DefaultCreateClassification is the marking a BRAND NEW conversation is
// recorded under when the caller supplied none.
//
// FINISH.md P3-192, and read the row before editing this: the correction it
// records is that a security default applied deep in a service layer silently
// defeats every gate above it that reasons about ABSENCE. 33B's export table
// has no entry for ""; P0-124's share allowlist refuses everything it does not
// recognise; 34C's key init refuses rather than regenerating. All three are
// undone by one `if empty { = "unclassified" }` upstream, because "" (unknown,
// refused everywhere) becomes "unclassified" (the single value both egress
// gates permit) before any of them are consulted.
//
// This constant does not remove that conversion -- a conversation the user
// creates without being asked has to be recorded as SOMETHING, and inventing a
// higher marking would be its own lie. What it removes is the conversion being
// INVISIBLE and DUPLICATED. Three properties are load-bearing:
//
//   - It is the ONLY place in this package that turns "" into a value. The
//     literal was written twice (Service.CreateConversation and
//     ValidateCreateConversation) and a security default with two copies is one
//     edit away from two policies.
//
//   - Applying it is RECORDED. CreateConversation's audit line carries
//     classification_source=default|request, so "this conversation is
//     UNCLASSIFIED because a human said so" and "...because nobody said
//     anything" are distinguishable after the fact. They were not.
//
//   - It applies ONLY on create, where there is no prior marking to flatten.
//     Any other layer that finds itself holding "" is holding a LOST value, not
//     a new one, and must refuse -- see storage.ProjectStore.Update, which used
//     to default an absent classification floor on an UPDATE path and thereby
//     accepted {"classification_floor":""} as a downgrade to unclassified.
const DefaultCreateClassification = "unclassified"

// ResolveCreateClassification returns the marking a new conversation will be
// created under, together with whether that marking was DEFAULTED rather than
// chosen by the caller.
//
// The bool is the point. A function that returned only the string would be the
// same silent conversion in a nicer wrapper; callers need to be able to say in
// an audit record which of the two happened, and a caller that ignores it has
// visibly ignored it.
//
// A non-empty value is validated, never trusted: an unrecognised marking would
// otherwise sail past every table that switches on the known set and land in
// the store, where the export gate would refuse it forever with no way to tell
// the user why.
func ResolveCreateClassification(requested string) (value string, defaulted bool, err error) {
	if requested == "" {
		return DefaultCreateClassification, true, nil
	}
	if err := ValidateClassification(requested); err != nil {
		return "", false, err
	}
	return requested, false, nil
}
