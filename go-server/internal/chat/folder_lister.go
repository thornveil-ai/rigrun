// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// FolderLister exposes the small slice of conversation state the folders
// service needs, backed by the chat store.
//
// Folders used to read internal/storage directly, which was also where the /v1
// HTTP endpoints wrote. Those endpoints now write the chat store, so that
// concrete dependency silently returned an empty list: "does this folder still
// contain conversations?" answered no every time, and force-delete's warning —
// the thing that stops a delete orphaning its contents — never fired.
//
// Kept here rather than in internal/server so the folders package can depend on
// it without importing the HTTP server.
type FolderLister struct {
	svc *Service
}

// NewFolderLister returns a lister over the chat service, or nil when there is
// no service to back it. Nil is meaningful: the folders service reports
// "conversation storage not configured" rather than silently answering "no
// conversations", which is what made the missing warning invisible.
func NewFolderLister(svc *Service) *FolderLister {
	if svc == nil {
		return nil
	}
	return &FolderLister{svc: svc}
}

// ListForUser returns conversation metadata for one user in the legacy shape.
//
// Archived conversations are included: an archived conversation still belongs
// to its folder, and deleting the folder would still orphan it.
func (l *FolderLister) ListForUser(userID string) ([]storage.ConversationMeta, error) {
	const maxPages = 200
	const pageSize = 100

	out := make([]storage.ConversationMeta, 0, pageSize)
	cursor := PageCursor{Limit: pageSize}
	for i := 0; i < maxPages; i++ {
		page, err := l.svc.ListConversations(userID, cursor, true)
		if err != nil {
			return nil, err
		}
		if page == nil {
			break
		}
		for _, m := range page.Items {
			meta := storage.ConversationMeta{
				ID:           m.ID,
				Summary:      m.Title,
				Model:        m.Model,
				CreatedAt:    m.CreatedAt,
				UpdatedAt:    m.UpdatedAt,
				MessageCount: m.MessageCount,
				Archived:     m.Archived,
				Pinned:       m.Pinned,
			}
			// FolderID is the only field folders actually reads, so it is the
			// one that must be right.
			if conv, _, err := l.svc.GetConversation(userID, m.ID); err == nil && conv != nil && conv.FolderID != nil {
				meta.FolderID = *conv.FolderID
			}
			out = append(out, meta)
		}
		if page.NextCursor == "" {
			break
		}
		cursor = PageCursor{Limit: pageSize, After: page.NextCursor}
	}
	return out, nil
}

// MoveToRoot clears a conversation's folder assignment.
func (l *FolderLister) MoveToRoot(userID, convID string) error {
	conv, msgs, err := l.svc.GetConversation(userID, convID)
	if err != nil {
		return err
	}
	conv.FolderID = nil
	_, err = l.svc.UpdateConversationFull(userID, conv, msgs)
	return err
}
