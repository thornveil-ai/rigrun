// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/training"
)

// ChatTurnResolver resolves rated (conversationID, messageID) pairs at dataset
// build time over the encrypted chat store, acting strictly as the caller in ctx.
type ChatTurnResolver struct {
	chatSvc *chat.Service
}

// NewChatTurnResolver constructs a build-time turn resolver backed by chatSvc.
func NewChatTurnResolver(chatSvc *chat.Service) *ChatTurnResolver {
	return &ChatTurnResolver{chatSvc: chatSvc}
}

// ResolveFeedbackTurn loads conversationID as the authenticated caller in ctx,
// locates messageID and its parent prompt, and enforces soft-delete, role,
// parent-existence, and classification rules without failing the build.
func (r *ChatTurnResolver) ResolveFeedbackTurn(
	ctx context.Context,
	conversationID, messageID string,
) (*training.ResolvedFeedbackTurn, training.TurnSkipReason, error) {
	if strings.HasPrefix(messageID, "streaming-") || strings.HasPrefix(messageID, "optimistic-") {
		return nil, training.SkipReasonTemporaryID, nil
	}
	if r == nil || r.chatSvc == nil || r.chatSvc.Store() == nil || conversationID == "" || messageID == "" {
		return nil, training.SkipReasonMissing, nil
	}

	claims := httputil.ClaimsFromContext(ctx)
	if claims == nil || httputil.IsUnauthenticated(claims.Subject) {
		return nil, training.SkipReasonMissing, nil
	}
	callerID := claims.Subject

	conv, messages, err := r.chatSvc.Store().LoadConversation(conversationID)
	if err != nil || conv == nil || conv.UserID != callerID {
		return nil, training.SkipReasonMissing, nil
	}
	if conv.DeletedAt != nil {
		return nil, training.SkipReasonSoftDeleted, nil
	}

	byID := make(map[string]*chat.Message, len(messages))
	for _, m := range messages {
		if m != nil {
			byID[m.ID] = m
		}
	}

	msg := byID[messageID]
	if msg == nil {
		return nil, training.SkipReasonMissing, nil
	}
	if msg.Role != chat.RoleAssistant {
		return nil, training.SkipReasonNotAssistant, nil
	}

	var parentPrompt string
	var parentClassification *string
	if msg.ParentID != nil && *msg.ParentID != "" && *msg.ParentID != conv.RootID {
		if parent := byID[*msg.ParentID]; parent != nil && parent.Role == chat.RoleUser {
			parentPrompt = parent.Content.Text
			parentClassification = parent.Classification
		}
	}
	if strings.TrimSpace(parentPrompt) == "" {
		return nil, training.SkipReasonNoParent, nil
	}

	// Only conversations at the lowest default classification ("unclassified") and
	// messages not marked higher may feed the dataset.
	if conv.Classification != chat.DefaultCreateClassification {
		return nil, training.SkipReasonClassified, nil
	}
	if msg.Classification != nil && *msg.Classification != chat.DefaultCreateClassification {
		return nil, training.SkipReasonClassified, nil
	}
	if parentClassification != nil && *parentClassification != chat.DefaultCreateClassification {
		return nil, training.SkipReasonClassified, nil
	}

	if strings.TrimSpace(msg.Content.Text) == "" {
		return nil, training.SkipReasonMissing, nil
	}

	var model string
	if msg.Model != nil && *msg.Model != "" {
		model = *msg.Model
	} else {
		model = conv.Model
	}

	return &training.ResolvedFeedbackTurn{
		System:      conv.SystemPrompt,
		Instruction: parentPrompt,
		Output:      msg.Content.Text,
		Model:       model,
	}, training.SkipReasonNone, nil
}
