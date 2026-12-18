// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"time"
)

// SERVICE

// Service provides the business logic layer for conversations and messages.
// It enforces user-scoping (AC-3) and emits audit log entries (AU-3).
type Service struct {
	store *ChatStore
}

// NewService creates a new chat Service backed by the given store.
func NewService(store *ChatStore) *Service {
	return &Service{store: store}
}

// Store returns the underlying ChatStore for direct access by trusted
// internal components (e.g. share handlers that need to load conversations
// without user-scoping for public share views).
func (s *Service) Store() *ChatStore {
	return s.store
}

// REQUEST / RESPONSE TYPES

// CreateConversationRequest holds the fields needed to create a conversation.
type CreateConversationRequest struct {
	Title          string `json:"title"`
	Model          string `json:"model"`
	SystemPrompt   string `json:"system_prompt,omitempty"`
	Classification string `json:"classification,omitempty"`

	// ProjectID assigns the new conversation to a project at birth.
	//
	// P0-1120. This field did not exist, and its absence was the THIRD
	// instance of the shape P3-46 and P0-102 already filed on the update verb:
	// a key the client sends, with nowhere in Go to land, discarded silently
	// by encoding/json, answered 201. Three live call sites send it --
	// sidebar-header.tsx ("New chat" from inside a project), template-picker
	// .tsx ("Start from template" from inside a project) and
	// use-keyboard-navigation.ts (the keyboard new-chat) -- each spreading
	// `...(projectId ? { project_id: projectId } : {})` into the create body.
	// Every one of them created the conversation at ROOT, outside the project
	// the user was standing in, and reported success.
	//
	// It only looked like it worked because a DIFFERENT path repairs it:
	// dragging a conversation onto a project PATCHes /api/v1/conversations/
	// {id}, and UpdateConversationRequest has had ProjectID all along. So the
	// product had one capability -- "put this conversation in that project" --
	// implemented on the update verb and missing from the create verb, which
	// is the same disagreement between two verbs on one resource that P3-193
	// recorded for classification.
	//
	// A plain string, not a pointer: at create there is no "no change" to
	// express. Empty means "not in a project", which is the default anyway.
	ProjectID string `json:"project_id,omitempty"`
}

// UpdateConversationRequest holds optional update fields (nil means no change).
//
// ProjectID convention (Phase 2 sidebar polish, 2026-06-15): the field uses
// *string with the empty-string sentinel for "clear assignment" — nil means
// "no change," *"" means "remove from project," *"<id>" means "set to that
// project." Frontend callers should send an empty string to clear.
type UpdateConversationRequest struct {
	Title        *string  `json:"title,omitempty"`
	Model        *string  `json:"model,omitempty"`
	SystemPrompt *string  `json:"system_prompt,omitempty"`
	Pinned       *bool    `json:"pinned,omitempty"`
	Archived     *bool    `json:"archived,omitempty"`
	Tags         []string `json:"tags,omitempty"`
	ProjectID    *string  `json:"project_id,omitempty"`

	// FolderID moves the conversation into (or out of) a sidebar folder.
	//
	// FINISH.md P3-46. This field did not exist, and its absence was silent in
	// the worst way: folderStore PATCHes {"folder_id": "..."} at this exact
	// resource, Go's decoder dropped the unknown key, the conversation was
	// never touched, and the client got HTTP 200 and reported success. That one
	// missing field killed drag-to-folder, context-menu Move and bulk Move
	// simultaneously, which is why the feature looked comprehensively broken
	// rather than partially. The handler that DID implement folder_id was
	// registered only on the legacy store, which is empty.
	//
	// Same *string empty-string-sentinel convention as ProjectID above, and for
	// the same reason: nil means "no change", *"" means "remove from folder"
	// (back to root), *"<id>" means "move into that folder". A plain string
	// could not express "move to root" at all.
	FolderID *string `json:"folder_id,omitempty"`

	// Classification corrects the conversation's marking.
	//
	// P0-102. This field did not exist, and its absence was not inert: a PATCH
	// carrying {"classification":"secret"} decoded cleanly into a struct with
	// nowhere to put it and returned HTTP 200 for an update it had discarded.
	// The marking was therefore fixed at creation forever -- which matters
	// because it is a guess the user makes BEFORE typing the first message, and
	// because P3-147 found that "Start from Template" produces `unclassified`
	// regardless of the configured default. Those conversations already exist
	// on users' disks and until now could not be corrected.
	//
	// A pointer, so omitting the field is distinguishable from sending one.
	// Sending "" is rejected by ValidateClassification rather than treated as a
	// clear: a marking can be corrected, never erased.
	Classification *string `json:"classification,omitempty"`
}

// AddMessageRequest holds the fields needed to add a message.
//
// PROVENANCE (FINISH.md P0-104)
//
// Model, Tier, TokensInput, TokensOutput and Cost are the answer to "where did
// my data go". Message has carried all five fields since the chat engine was
// written and this request carried NONE of them, so the renderer showed a model
// name for as long as the stream lived and then lost it: reload a conversation
// and you could not tell which model wrote any answer in your own history. The
// footer that renders them was never broken -- it was reading fields the server
// had no way to be told.
//
// They are pointers so that "not reported" is distinguishable from "reported as
// zero". A turn that was cancelled before the first token has no model and says
// so by omitting the field; it does not claim a model of "".
//
// What these values ARE: the server's own routing report, echoed back by the
// client that received it on the routing_info and done SSE events. What they
// are NOT: an authority. The tamper-evident audit log is the record of where a
// request actually went; this is the copy kept next to the message so the user
// can see it. Tier is validated against ValidMessageTiers so a value the server
// never emits cannot be written into a conversation, but a client that lies
// about its own conversation is lying to itself.
type AddMessageRequest struct {
	ParentID *string         `json:"parent_id,omitempty"`
	Role     MessageRole     `json:"role"`
	Content  MessageContent  `json:"content"`
	Metadata json.RawMessage `json:"metadata,omitempty"`

	// Model is the model that produced this message, as the server reported it
	// on the stream -- not the model the caller asked for. P1-32 is the reason
	// that distinction is spelled out: echoing the requested name back is what
	// turned an AC-4 downgrade into "model":"opus" over a local answer.
	Model *string `json:"model,omitempty"`
	// Tier is the routing tier that served this message (see ValidMessageTiers).
	Tier *string `json:"tier,omitempty"`
	// TokensInput / TokensOutput are the usage figures for this turn.
	//
	// COST IS NOT HERE, AND ITS ABSENCE IS THE FIX (FINISH.md P3-3220,
	// P3-3204, P3-1892). It used to be a third *float64 the CLIENT computed,
	// out of a pricing table in packages/chat-engine that the Go table had
	// already drifted from by 21 entries -- and whose eight bare model names
	// never matched the `provider/model` ids the product actually sends, so
	// every cloud turn reported a cost of zero and the footer rendered
	// nothing. The owner's decision (2026-09-21) is one table, in Go.
	//
	// AddMessage now DERIVES the cost from Model and these two counts, which
	// is the only arrangement where the party that knows the price is the
	// party that states it. A client sending `cost` is simply ignored:
	// encoding/json drops unknown fields, so an older renderer keeps working
	// and stops being believed at the same moment.
	TokensInput  *int `json:"tokens_input,omitempty"`
	TokensOutput *int `json:"tokens_output,omitempty"`
}

// ID GENERATION

// P0-260: both of these used to answer an entropy failure with
// fmt.Sprintf("..._%x", time.Now().UnixNano()) -- a GUESSABLE id minted at the
// exact moment the system reported it could not produce an unguessable one. A
// conversation id is the whole of the URL that reads, forks and deletes a
// conversation, and a message id addresses a single turn inside it, so both are
// capabilities and not merely labels. The argument the old comment implied --
// "this can never happen" -- is the argument AGAINST the fallback: a branch
// that never runs cannot be worth a silently weakened security property, and if
// it does run, minting predictable ids is the last thing that should happen
// next. Both fail closed; every caller already returns an error.
func generateConvID() (string, error) {
	b := make([]byte, 8)
	if _, err := randRead(b); err != nil {
		return "", fmt.Errorf("cannot mint a conversation id: the system entropy source failed: %w", err)
	}
	return "conv_" + hex.EncodeToString(b), nil
}

func generateMsgID() (string, error) {
	b := make([]byte, 8)
	if _, err := randRead(b); err != nil {
		return "", fmt.Errorf("cannot mint a message id: the system entropy source failed: %w", err)
	}
	return "msg_" + hex.EncodeToString(b), nil
}

// randRead is crypto/rand.Read behind a seam, so the entropy-failure branches
// in this package are REACHABLE from a test rather than only assertable by
// reading the source. Unexported and never reassigned outside _test.go.
var randRead = rand.Read

// CONVERSATION OPERATIONS

// CreateConversation creates a new conversation owned by the given user.
func (s *Service) CreateConversation(userID string, req CreateConversationRequest) (*Conversation, error) {
	if err := ValidateCreateConversation(req); err != nil {
		return nil, err
	}

	// P3-192: the create-time default comes from the ONE place allowed to turn
	// an absent marking into a concrete one, and this call site keeps the
	// `defaulted` flag so the audit record can say which of the two happened.
	// The literal used to be written here AND in ValidateCreateConversation --
	// two copies of a security default, either of which could have been edited
	// alone.
	classification, classificationDefaulted, err := ResolveCreateClassification(req.Classification)
	if err != nil {
		return nil, err
	}

	now := time.Now()
	rootID, err := generateMsgID()
	if err != nil {
		return nil, err
	}
	convID, err := generateConvID()
	if err != nil {
		return nil, err
	}

	conv := &Conversation{
		ID:             convID,
		UserID:         userID,
		Title:          req.Title,
		Model:          req.Model,
		SystemPrompt:   req.SystemPrompt,
		Classification: classification,
		CreatedAt:      now,
		UpdatedAt:      now,
		RootID:         rootID,
	}

	// P0-1120: honour the project the caller created this conversation in.
	// Assigned here rather than in the literal above because Conversation
	// .ProjectID is a *string whose nil means "not in a project" -- taking the
	// address of an empty req.ProjectID would put every rootless conversation
	// in a project named "".
	if req.ProjectID != "" {
		projectID := req.ProjectID
		conv.ProjectID = &projectID
	}

	// Create the root sentinel message (system role, empty content)
	rootMsg := &Message{
		ID:             rootID,
		ConversationID: conv.ID,
		Role:           RoleSystem,
		Content:        MessageContent{Type: "text", Text: req.SystemPrompt},
		CreatedAt:      now,
		Status:         StatusDelivered,
	}

	messages := []*Message{rootMsg}

	if err := s.store.SaveConversation(conv, messages); err != nil {
		return nil, err
	}

	// P3-192: the marking AND where it came from. "This conversation is
	// UNCLASSIFIED because the user said so" and "...because nobody said
	// anything and the service picked" are different facts with different
	// weight in an incident review, and this line reported neither.
	classificationSource := "request"
	if classificationDefaulted {
		classificationSource = "default"
	}
	log.Printf("AUDIT | action=create_conversation user=%s conv=%s classification=%s classification_source=%s",
		userID, conv.ID, conv.Classification, classificationSource)
	return conv, nil
}

// GetConversation retrieves a conversation and its messages, enforcing user scoping.
func (s *Service) GetConversation(userID, convID string) (*Conversation, []*Message, error) {
	conv, messages, err := s.store.LoadConversation(convID)
	if err != nil {
		return nil, nil, err
	}
	if conv.UserID != userID {
		return nil, nil, ErrAccessDenied
	}
	if conv.DeletedAt != nil {
		return nil, nil, ErrConversationNotFound
	}
	return conv, messages, nil
}

// UpdateConversation applies partial updates to a conversation.
func (s *Service) UpdateConversation(userID, convID string, req UpdateConversationRequest) (*Conversation, error) {
	conv, messages, err := s.store.LoadConversation(convID)
	if err != nil {
		return nil, err
	}
	if conv.UserID != userID {
		return nil, ErrAccessDenied
	}
	if conv.DeletedAt != nil {
		return nil, ErrConversationNotFound
	}

	// Apply updates
	if req.Title != nil {
		if err := ValidateTitle(*req.Title); err != nil {
			return nil, err
		}
		conv.Title = *req.Title
	}
	if req.Model != nil {
		if err := ValidateModel(*req.Model); err != nil {
			return nil, err
		}
		conv.Model = *req.Model
	}
	if req.SystemPrompt != nil {
		conv.SystemPrompt = *req.SystemPrompt
		for _, m := range messages {
			if m.ID == conv.RootID && m.Role == "system" {
				m.Content = MessageContent{Type: "text", Text: *req.SystemPrompt}
				break
			}
		}
	}
	if req.Pinned != nil {
		conv.Pinned = *req.Pinned
	}
	if req.Archived != nil {
		conv.Archived = *req.Archived
	}
	if req.Tags != nil {
		if err := ValidateTags(req.Tags); err != nil {
			return nil, err
		}
		conv.Tags = req.Tags
	}
	if req.ProjectID != nil {
		if *req.ProjectID == "" {
			conv.ProjectID = nil // empty string = clear assignment
		} else {
			pid := *req.ProjectID
			conv.ProjectID = &pid
		}
	}
	// P3-46: the move actually happens now. Mirrors ProjectID's sentinel
	// exactly -- an empty string returns the conversation to the sidebar root,
	// which is the "Remove from folder" action, and is distinct from omitting
	// the field.
	if req.FolderID != nil {
		if *req.FolderID == "" {
			conv.FolderID = nil // empty string = back to root
		} else {
			fid := *req.FolderID
			conv.FolderID = &fid
		}
	}
	// P0-102: the marking is correctable. ValidateClassification rejects "" and
	// anything outside ValidClassifications, so this cannot clear a marking or
	// set one the rest of the server would not recognise -- an unrecognised
	// value would sail past every gate that switches on the known set.
	if req.Classification != nil {
		if err := ValidateClassification(*req.Classification); err != nil {
			return nil, err
		}
		conv.Classification = *req.Classification
	}

	conv.UpdatedAt = time.Now()

	if err := s.store.SaveConversation(conv, messages); err != nil {
		return nil, err
	}

	log.Printf("AUDIT | action=update_conversation user=%s conv=%s", userID, convID)
	return conv, nil
}

// DeleteConversation soft-deletes a conversation.
func (s *Service) DeleteConversation(userID, convID string) error {
	conv, messages, err := s.store.LoadConversation(convID)
	if err != nil {
		return err
	}
	if conv.UserID != userID {
		return ErrAccessDenied
	}

	now := time.Now()
	conv.DeletedAt = &now
	conv.UpdatedAt = now

	if err := s.store.SaveConversation(conv, messages); err != nil {
		return err
	}

	log.Printf("AUDIT | action=delete_conversation user=%s conv=%s", userID, convID)
	return nil
}

// PurgeConversation verifies ownership, collects any file IDs referenced in the
// conversation's messages, and permanently removes the conversation file from disk.
func (s *Service) PurgeConversation(userID, convID string) ([]string, error) {
	conv, messages, err := s.store.LoadConversation(convID)
	if err != nil {
		return nil, err
	}
	if conv.UserID != userID {
		return nil, ErrAccessDenied
	}

	fileIDs := collectConversationFileIDs(messages)
	if err := s.store.PermanentDelete(convID); err != nil {
		return nil, err
	}

	log.Printf("AUDIT | action=purge_conversation user=%s conv=%s files=%d", userID, convID, len(fileIDs))
	return fileIDs, nil
}

func collectConversationFileIDs(messages []*Message) []string {
	var out []string
	seen := make(map[string]bool)
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		out = append(out, id)
	}
	for _, msg := range messages {
		if msg == nil || len(msg.Metadata) == 0 {
			continue
		}
		for _, att := range attachmentsOf(msg.Metadata) {
			add(att.FileID)
		}
		var extra struct {
			Codegen struct {
				Files []struct {
					FileID string `json:"file_id"`
				} `json:"files"`
			} `json:"codegen"`
			Imagegen struct {
				Images []struct {
					FileID string `json:"file_id"`
				} `json:"images"`
			} `json:"imagegen"`
		}
		if json.Unmarshal(msg.Metadata, &extra) == nil {
			for _, f := range extra.Codegen.Files {
				add(f.FileID)
			}
			for _, img := range extra.Imagegen.Images {
				add(img.FileID)
			}
		}
	}
	return out
}

// ListConversations lists conversations for a user with pagination.
func (s *Service) ListConversations(userID string, cursor PageCursor, includeArchived bool) (*PagedResult[ConversationMeta], error) {
	return s.store.ListConversations(userID, cursor, includeArchived)
}

// SearchConversations searches conversations for a user by query string.
func (s *Service) SearchConversations(userID, query string, cursor PageCursor) (*PagedResult[ConversationMeta], error) {
	return s.store.Search(userID, query, cursor)
}

// FULL CONVERSATION UPDATE (for branch navigation)

// UpdateConversationFull saves the full conversation and messages state.
// Used by branch navigation which modifies ActiveChildID pointers directly.
func (s *Service) UpdateConversationFull(userID string, conv *Conversation, messages []*Message) (*Conversation, error) {
	if conv.UserID != userID {
		return nil, ErrAccessDenied
	}
	if conv.DeletedAt != nil {
		return nil, ErrConversationNotFound
	}

	conv.UpdatedAt = time.Now()

	if err := s.store.SaveConversation(conv, messages); err != nil {
		return nil, err
	}

	log.Printf("AUDIT | action=update_conversation_full user=%s conv=%s", userID, conv.ID)
	return conv, nil
}

// SaveForkedConversation persists a newly forked conversation and its messages.
func (s *Service) SaveForkedConversation(conv *Conversation, messages []*Message) error {
	if err := s.store.SaveConversation(conv, messages); err != nil {
		return err
	}

	log.Printf("AUDIT | action=save_forked_conversation conv=%s", conv.ID)
	return nil
}

// MESSAGE OPERATIONS

// AddMessage adds a new message to a conversation.
func (s *Service) AddMessage(userID, convID string, req AddMessageRequest) (*Message, error) {
	if err := ValidateAddMessage(req); err != nil {
		return nil, err
	}

	conv, messages, err := s.store.LoadConversation(convID)
	if err != nil {
		return nil, err
	}
	if conv.UserID != userID {
		return nil, ErrAccessDenied
	}
	if conv.DeletedAt != nil {
		return nil, ErrConversationNotFound
	}

	// Validate parent exists if specified; fall back to root if not found
	// (handles race conditions where parent hasn't been persisted yet).
	if req.ParentID != nil {
		found := false
		for _, m := range messages {
			if m.ID == *req.ParentID {
				found = true
				break
			}
		}
		if !found {
			log.Printf("WARN | parent_id=%s not found in conv=%s, defaulting to root", *req.ParentID, convID)
			req.ParentID = nil
		}
	}

	now := time.Now()
	msgID, err := generateMsgID()
	if err != nil {
		return nil, err
	}
	msg := &Message{
		ID:             msgID,
		ConversationID: convID,
		ParentID:       req.ParentID,
		Role:           req.Role,
		Content:        req.Content,
		Metadata:       req.Metadata,
		CreatedAt:      now,
		Status:         StatusDelivered,

		// P0-104. These five were dropped on the floor for the whole life of
		// the chat engine: Message declared them, the store persisted them, the
		// footer rendered them, and nothing ever set them. Copied by reference
		// so an omitted field stays nil rather than becoming a claim of zero.
		Model:        req.Model,
		Tier:         req.Tier,
		TokensInput:  req.TokensInput,
		TokensOutput: req.TokensOutput,
		Cost:         derivedCost(req.Model, req.TokensInput, req.TokensOutput),
	}

	// If no parent specified, default to root
	if msg.ParentID == nil {
		rootID := conv.RootID
		msg.ParentID = &rootID
	}

	// Update parent's active child
	for _, m := range messages {
		if m.ID == *msg.ParentID {
			m.ActiveChildID = &msg.ID
			break
		}
	}

	messages = append(messages, msg)

	// Update conversation metadata
	conv.MessageCount = CountUserMessages(messages)
	conv.UpdatedAt = now

	if err := s.store.SaveConversation(conv, messages); err != nil {
		return nil, err
	}

	log.Printf("AUDIT | action=add_message user=%s conv=%s msg=%s role=%s", userID, convID, msg.ID, msg.Role)
	return msg, nil
}

// GetMessage retrieves a single message from a conversation.
func (s *Service) GetMessage(userID, convID, msgID string) (*Message, error) {
	conv, messages, err := s.store.LoadConversation(convID)
	if err != nil {
		return nil, err
	}
	if conv.UserID != userID {
		return nil, ErrAccessDenied
	}

	for _, m := range messages {
		if m.ID == msgID {
			return m, nil
		}
	}
	return nil, ErrMessageNotFound
}

// EditMessage edits a message by creating a new sibling branch.
// The original message is preserved; a new message is created with the same parent.
func (s *Service) EditMessage(userID, convID, msgID string, content MessageContent) (*Message, error) {
	conv, messages, err := s.store.LoadConversation(convID)
	if err != nil {
		return nil, err
	}
	if conv.UserID != userID {
		return nil, ErrAccessDenied
	}
	if conv.DeletedAt != nil {
		return nil, ErrConversationNotFound
	}

	// Find the original message
	var original *Message
	for _, m := range messages {
		if m.ID == msgID {
			original = m
			break
		}
	}
	if original == nil {
		return nil, ErrMessageNotFound
	}

	if content.Type == "text" {
		if err := ValidateContentText(content.Text); err != nil {
			return nil, err
		}
	}

	now := time.Now()

	// Mark original as edited
	original.EditedAt = &now

	// Create a new sibling with the same parent
	editedID, err := generateMsgID()
	if err != nil {
		return nil, err
	}
	edited := &Message{
		ID:             editedID,
		ConversationID: convID,
		ParentID:       original.ParentID,
		Role:           original.Role,
		Content:        content,
		CreatedAt:      now,
		Status:         StatusDelivered,
	}

	// Update parent's active child to the new message
	if original.ParentID != nil {
		for _, m := range messages {
			if m.ID == *original.ParentID {
				m.ActiveChildID = &edited.ID
				break
			}
		}
	}

	messages = append(messages, edited)

	conv.MessageCount = CountUserMessages(messages)
	conv.UpdatedAt = now

	if err := s.store.SaveConversation(conv, messages); err != nil {
		return nil, err
	}

	log.Printf("AUDIT | action=edit_message user=%s conv=%s original_msg=%s new_msg=%s", userID, convID, msgID, edited.ID)
	return edited, nil
}

// DeleteMessage removes a message from the conversation.
// In a tree structure, we mark it as deleted rather than removing it,
// to preserve child references. For simplicity, we remove it from the list.
func (s *Service) DeleteMessage(userID, convID, msgID string) error {
	conv, messages, err := s.store.LoadConversation(convID)
	if err != nil {
		return err
	}
	if conv.UserID != userID {
		return ErrAccessDenied
	}

	found := false
	newMessages := make([]*Message, 0, len(messages))
	for _, m := range messages {
		if m.ID == msgID {
			found = true
			continue
		}
		newMessages = append(newMessages, m)
	}
	if !found {
		return ErrMessageNotFound
	}

	conv.MessageCount = CountUserMessages(newMessages)
	conv.UpdatedAt = time.Now()

	if err := s.store.SaveConversation(conv, newMessages); err != nil {
		return err
	}

	log.Printf("AUDIT | action=delete_message user=%s conv=%s msg=%s", userID, convID, msgID)
	return nil
}

// RegenerateMessage creates a placeholder for regeneration with a new sibling.
// The caller is expected to fill in the actual response content later.
func (s *Service) RegenerateMessage(userID, convID, msgID string) (*Message, error) {
	conv, messages, err := s.store.LoadConversation(convID)
	if err != nil {
		return nil, err
	}
	if conv.UserID != userID {
		return nil, ErrAccessDenied
	}
	if conv.DeletedAt != nil {
		return nil, ErrConversationNotFound
	}

	// Find the original message
	var original *Message
	for _, m := range messages {
		if m.ID == msgID {
			original = m
			break
		}
	}
	if original == nil {
		return nil, ErrMessageNotFound
	}

	now := time.Now()

	// Create a new sibling with pending status
	regenID, err := generateMsgID()
	if err != nil {
		return nil, err
	}
	regen := &Message{
		ID:             regenID,
		ConversationID: convID,
		ParentID:       original.ParentID,
		Role:           RoleAssistant,
		Content:        MessageContent{Type: "text", Text: ""},
		CreatedAt:      now,
		Status:         StatusPending,
	}

	// Update parent's active child
	if original.ParentID != nil {
		for _, m := range messages {
			if m.ID == *original.ParentID {
				m.ActiveChildID = &regen.ID
				break
			}
		}
	}

	messages = append(messages, regen)

	conv.MessageCount = CountUserMessages(messages)
	conv.UpdatedAt = now

	if err := s.store.SaveConversation(conv, messages); err != nil {
		return nil, err
	}

	log.Printf("AUDIT | action=regenerate_message user=%s conv=%s original_msg=%s new_msg=%s", userID, convID, msgID, regen.ID)
	return regen, nil
}

// ARTIFACT OPERATIONS

// GetConversationArtifacts retrieves all artifacts for a conversation.
func (s *Service) GetConversationArtifacts(userID, convID string) ([]*Artifact, error) {
	conv, _, artifacts, err := s.store.LoadConversationWithArtifacts(convID)
	if err != nil {
		return nil, err
	}
	if conv.UserID != userID {
		return nil, ErrAccessDenied
	}
	if conv.DeletedAt != nil {
		return nil, ErrConversationNotFound
	}
	if artifacts == nil {
		artifacts = []*Artifact{}
	}
	return artifacts, nil
}

// ArtifactWithContext pairs an artifact with the conversation metadata needed
// for the cross-conversation gallery view (Phase 9.2, 2026-06-12). The
// gallery shows artifacts aggregated across all of a user's conversations
// and needs the parent conversation's id + title for the "open parent
// conversation" affordance on each card.
type ArtifactWithContext struct {
	Artifact          *Artifact
	ConversationID    string
	ConversationTitle string
}

// ListAllUserArtifacts returns every artifact belonging to the given user
// across all their conversations, paired with the parent-conversation
// metadata needed for the gallery view.
//
// Performance: O(n) over the user's conversations. For users with many
// conversations this becomes the bottleneck — a real artifacts index
// (artifact_id → conversation_id pre-computed) would be a Phase 9.2.1
// follow-up. For v1 we iterate.
func (s *Service) ListAllUserArtifacts(userID string, includeArchived bool) ([]ArtifactWithContext, error) {
	// Walk every conversation page.
	var out []ArtifactWithContext
	cursor := PageCursor{}
	for {
		page, err := s.store.ListConversations(userID, cursor, includeArchived)
		if err != nil {
			return nil, err
		}
		for _, meta := range page.Items {
			arts, err := s.GetConversationArtifacts(userID, meta.ID)
			if err != nil {
				// Skip conversations that fail individual lookup
				// (e.g., soft-deleted between list and load) — partial
				// results beat a hard fail.
				continue
			}
			for _, a := range arts {
				out = append(out, ArtifactWithContext{
					Artifact:          a,
					ConversationID:    meta.ID,
					ConversationTitle: meta.Title,
				})
			}
		}
		if page.NextCursor == "" {
			break
		}
		cursor = PageCursor{After: page.NextCursor, Limit: cursor.Limit}
	}
	return out, nil
}

// GetArtifact retrieves a single artifact from a conversation.
func (s *Service) GetArtifact(userID, convID, artifactID string) (*Artifact, error) {
	artifacts, err := s.GetConversationArtifacts(userID, convID)
	if err != nil {
		return nil, err
	}
	for _, a := range artifacts {
		if a.ID == artifactID {
			return a, nil
		}
	}
	return nil, ErrArtifactNotFound
}

// SaveArtifact persists a new or updated artifact to the conversation.
func (s *Service) SaveArtifact(userID, convID string, artifact *Artifact) error {
	conv, messages, artifacts, err := s.store.LoadConversationWithArtifacts(convID)
	if err != nil {
		return err
	}
	if conv.UserID != userID {
		return ErrAccessDenied
	}
	if conv.DeletedAt != nil {
		return ErrConversationNotFound
	}

	// Update existing or append new.
	found := false
	for i, a := range artifacts {
		if a.ID == artifact.ID {
			artifacts[i] = artifact
			found = true
			break
		}
	}
	if !found {
		artifacts = append(artifacts, artifact)
	}

	conv.UpdatedAt = time.Now()

	if err := s.store.SaveConversationWithArtifacts(conv, messages, artifacts); err != nil {
		return err
	}

	log.Printf("AUDIT | action=save_artifact user=%s conv=%s artifact=%s", userID, convID, artifact.ID)
	return nil
}

// DeleteArtifact removes an artifact from a conversation.
func (s *Service) DeleteArtifact(userID, convID, artifactID string) error {
	conv, messages, artifacts, err := s.store.LoadConversationWithArtifacts(convID)
	if err != nil {
		return err
	}
	if conv.UserID != userID {
		return ErrAccessDenied
	}
	if conv.DeletedAt != nil {
		return ErrConversationNotFound
	}

	found := false
	newArtifacts := make([]*Artifact, 0, len(artifacts))
	for _, a := range artifacts {
		if a.ID == artifactID {
			found = true
			continue
		}
		newArtifacts = append(newArtifacts, a)
	}
	if !found {
		return ErrArtifactNotFound
	}

	conv.UpdatedAt = time.Now()

	if err := s.store.SaveConversationWithArtifacts(conv, messages, newArtifacts); err != nil {
		return err
	}

	log.Printf("AUDIT | action=delete_artifact user=%s conv=%s artifact=%s", userID, convID, artifactID)
	return nil
}

// derivedCost prices a turn from the model that served it and the tokens it
// used, or reports nothing.
//
// FINISH.md P3-3220. THREE CASES, AND ONLY ONE OF THEM IS A NUMBER.
//
//  1. No model, or no token counts -- a turn cancelled before the first
//     token. Nothing is known, so nothing is claimed. nil.
//  2. A model this build cannot price. nil, NOT zero: Message.Cost is a
//     pointer exactly so that unknown and free are distinguishable, and the
//     old client-side table collapsed them, which is how a paid cloud turn
//     came to render as free.
//  3. A priced model. The number, in cents, from the one table.
func derivedCost(model *string, inputTokens, outputTokens *int) *float64 {
	if model == nil || inputTokens == nil || outputTokens == nil {
		return nil
	}
	cents, priced := CalculateCost(*model, *inputTokens, *outputTokens)
	if !priced {
		return nil
	}
	return &cents
}
