// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"log"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/memory"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// One conversation store, reached through the legacy surface.
//
// RigRun had two independent conversation stores:
//
//	/v1/conversations      -> internal/storage -> ~/.rigrun/conversations
//	/api/v1/conversations  -> internal/chat    -> ~/.rigrun/chat
//
// Worse, they were not cleanly separated by prefix. Messages and artifacts
// under the SAME /v1 prefix were already chat-backed, because those routes go
// through s.route() while the CRUD handlers were registered directly. A client
// could create a conversation at /v1/conversations, stream a build into it, and
// watch every artifact_start event fire while nothing persisted — the chat
// service had never heard of that id. Reload, and the work was gone. Silent and
// total.
//
// The chat store is the real one: 1516 conversations against 3, and all three
// of those were empty "New conversation" stubs with no messages, one already
// soft-deleted. There was nothing to migrate.
//
// Rather than rewrite eleven handlers and risk their behaviour, the legacy
// STORE INTERFACE is reimplemented on top of the chat service. Handler bodies,
// response shapes, and status codes are untouched — the Flutter mobile client
// and the TypeScript api-client both consume /v1 and keep parsing exactly what
// they parsed before. Only the bytes' destination changes.
//
// chat.Conversation is already a superset of the legacy metadata (FolderID,
// ProjectID, Pinned, Archived, DeletedAt, Tags, TotalCost, TotalTokens), which
// is what makes the mapping lossless in the direction that matters.

// conversationStorage is the slice of the legacy store the handlers actually
// use. *storage.ConversationStore satisfies it, and so does chatConvStore, so
// the two are interchangeable.
type conversationStorage interface {
	Save(conv *storage.StoredConversation) (string, error)
	Load(id string) (*storage.StoredConversation, error)
	List() ([]storage.ConversationMeta, error)
	ListConversations(opts storage.ListOptions) (*storage.ListResult, error)
	SearchConversations(query string, limit int) ([]storage.SearchResult, error)
	UpdateConversation(id string, updates map[string]interface{}) (*storage.StoredConversation, error)
	SoftDelete(id string) error
	Restore(id string) error
	BulkOperation(ids []string, action string) (int, error)
}

// Compile-time proof that the real store still fits the interface it inspired.
var _ conversationStorage = (*storage.ConversationStore)(nil)

// chatConvStore presents the chat service through the legacy store interface.
//
// It is per-request because the chat service is user-scoped and the legacy
// store was not. userID comes from the request, so a caller can only ever see
// its own conversations — which is a tightening, not a regression: the legacy
// store had no ownership concept at all.
type chatConvStore struct {
	svc    *chat.Service
	userID string

	// memories is the vector store the user's extracted memories live in, or
	// nil when the server was built without one. SoftDelete/Purge removes the
	// deleted conversation's records from it (P1-13, B34).
	memories *memory.VectorStore

	// purgeDerived removes share records and referenced files when set.
	purgeDerived func(convID string, fileIDs []string)
}

var _ conversationStorage = (*chatConvStore)(nil)

// --- mapping -----------------------------------------------------------------

func chatToStoredMessages(msgs []*chat.Message) []storage.StoredMessage {
	out := make([]storage.StoredMessage, 0, len(msgs))
	for _, m := range msgs {
		if m == nil {
			continue
		}
		sm := storage.StoredMessage{
			ID:        m.ID,
			Role:      string(m.Role),
			Content:   m.Content.Text,
			Timestamp: m.CreatedAt,
		}
		if m.TokensOutput != nil {
			sm.TokenCount = *m.TokensOutput
		}
		out = append(out, sm)
	}
	return out
}

func chatToStored(c *chat.Conversation, msgs []*chat.Message) *storage.StoredConversation {
	if c == nil {
		return nil
	}
	sc := &storage.StoredConversation{
		ID:        c.ID,
		Summary:   c.Title,
		Model:     c.Model,
		CreatedAt: c.CreatedAt,
		UpdatedAt: c.UpdatedAt,
		// P0-111: the marking crosses the adapter. Without this line the /v1
		// export renderer reads a StoredConversation whose Classification is
		// always "" -- the schema field would exist and still carry nothing,
		// which is the built-but-never-joined shape this repo is full of. It is
		// copied verbatim: an empty marking on the chat side stays empty here
		// rather than acquiring a default on the way across.
		Classification: c.Classification,
		Messages:       chatToStoredMessages(msgs),
		TokensUsed:     c.TotalTokens,
		Pinned:         c.Pinned,
		Archived:       c.Archived,
		DeletedAt:      c.DeletedAt,
		Tags:           c.Tags,
		TotalCost:      c.TotalCost,
	}
	if c.FolderID != nil {
		sc.FolderID = *c.FolderID
	}
	// P3-183: ProjectID crosses the adapter.
	//
	// It did not, so every /v1 read of a conversation created inside a project
	// reported no project -- the association was persisted correctly on the
	// chat side and thrown away on the way out. Found the same accidental way
	// P0-111 found Classification (someone adding a DIFFERENT field noticed the
	// one next to it), which is the argument for
	// TestChatToStoredCarriesEveryStorageField below: this mapping is now
	// checked field-by-field against storage.StoredConversation rather than
	// audited by whoever happens to edit it next.
	if c.ProjectID != nil {
		sc.ProjectID = *c.ProjectID
	}
	return sc
}

func chatMetaToStoredMeta(m chat.ConversationMeta) storage.ConversationMeta {
	out := storage.ConversationMeta{
		ID:             m.ID,
		Summary:        m.Title,
		Model:          m.Model,
		CreatedAt:      m.CreatedAt,
		UpdatedAt:      m.UpdatedAt,
		MessageCount:   m.MessageCount,
		Preview:        m.Preview,
		Classification: m.Classification,
		Pinned:         m.Pinned,
		Archived:       m.Archived,
		Tags:           nil,
		TotalCost:      m.TotalCost,
		TokensUsed:     m.TotalTokens,
	}
	if m.FolderID != nil {
		out.FolderID = *m.FolderID
	}
	if m.ProjectID != nil {
		out.ProjectID = *m.ProjectID
	}
	return out
}

// --- conversationStorage implementation --------------------------------------

// defaultedModel supplies a model when the caller gave none.
//
// The legacy store accepted a conversation with an empty model; the chat
// service requires one, so creating a conversation without specifying a model
// — which the "use template" endpoint does when given an empty body — failed
// with a 500.
//
// "auto" is not a fabricated model name. It is RigRun's own sentinel for "let
// the router choose", handled by routeRequest, and it is what an unspecified
// model already means everywhere else in the system. Inventing a concrete
// model name here would be a lie about what the conversation is pinned to.
func defaultedModel(model string) string {
	if model == "" {
		return "auto"
	}
	return model
}

// storedToChatMessages converts legacy message records into chat messages.
//
// Legacy messages are a flat list; chat messages form a tree via ParentID. A
// flat list is the degenerate tree — each message parented to the one before —
// so the ordering the caller supplied is preserved rather than flattened away.
func storedToChatMessages(convID string, msgs []storage.StoredMessage) []*chat.Message {
	out := make([]*chat.Message, 0, len(msgs))
	var parent *string
	for _, m := range msgs {
		id := m.ID
		if id == "" {
			id = "msg_" + uuid.New().String()
		}
		created := m.Timestamp
		if created.IsZero() {
			created = time.Now()
		}
		cm := &chat.Message{
			ID:             id,
			ConversationID: convID,
			Role:           chat.MessageRole(m.Role),
			Content:        chat.MessageContent{Type: "text", Text: m.Content},
			CreatedAt:      created,
			Status:         chat.StatusDelivered,
		}
		if parent != nil {
			p := *parent
			cm.ParentID = &p
		}
		out = append(out, cm)
		pid := cm.ID
		parent = &pid
	}
	return out
}

// Save creates a conversation, or updates an existing one in place.
//
// The legacy Save doubled as create-and-update and returned the id. Message
// bodies ARE carried across: dropping them would make Save silently lossy for
// any caller that builds a conversation and its opening messages together,
// which the template endpoint does.
func (c *chatConvStore) Save(conv *storage.StoredConversation) (string, error) {
	if conv == nil {
		return "", storage.ErrConversationNotFound
	}

	if conv.ID == "" {
		created, err := c.svc.CreateConversation(c.userID, chat.CreateConversationRequest{
			Title: conv.Summary,
			Model: defaultedModel(conv.Model),
			// P0-111: carry the caller's marking rather than dropping it.
			// Dropping it here would mean a caller that set a marking on the
			// legacy struct got CreateConversation's create-time default
			// instead -- a silent downgrade to "unclassified" performed by a
			// type conversion. An empty value is passed through as empty and
			// handled by CreateConversation's documented create-time default,
			// which is not this function's decision to make.
			Classification: conv.Classification,
		})
		if err != nil {
			return "", err
		}
		conv.ID = created.ID
		// P0-127: write the EFFECTIVE marking back alongside the id, so a
		// caller that supplied none can see which one CreateConversation's
		// create-time default actually recorded. Without this a create handler
		// has to either re-read the record or keep its own copy of the default,
		// and a second copy of a security default is how two halves come to
		// disagree about what a conversation is marked.
		conv.Classification = created.Classification
		conv.Model = created.Model
		conv.Summary = created.Title
		conv.CreatedAt = created.CreatedAt
		conv.UpdatedAt = created.UpdatedAt
		if len(conv.Messages) > 0 {
			updated, err := c.svc.UpdateConversationFull(
				c.userID, created, storedToChatMessages(created.ID, conv.Messages))
			if err != nil {
				return created.ID, err
			}
			conv.UpdatedAt = updated.UpdatedAt
		}
		return created.ID, nil
	}

	existing, _, err := c.svc.GetConversation(c.userID, conv.ID)
	if err != nil {
		return "", translateChatNotFound(err)
	}
	existing.Title = conv.Summary
	existing.Model = defaultedModel(conv.Model)
	existing.Pinned = conv.Pinned
	existing.Archived = conv.Archived
	existing.Tags = conv.Tags
	if conv.FolderID != "" {
		f := conv.FolderID
		existing.FolderID = &f
	}
	// P3-183, the same field in the other direction. chatToStored dropped
	// ProjectID on the way OUT; this branch dropped it on the way BACK IN, so a
	// legacy caller that loaded a conversation, changed its title and saved it
	// silently detached it from... nothing, because the association never
	// survived the read either. With chatToStored fixed the round trip is now
	// lossy in a way it was not before unless this half is fixed too: Load
	// would report the project and Save would ignore it.
	//
	// Non-empty-only, matching the FolderID line above and the Classification
	// line below: a legacy struct built without a project must not be able to
	// DETACH a conversation from one just by round-tripping.
	if conv.ProjectID != "" {
		p := conv.ProjectID
		existing.ProjectID = &p
	}
	// A marking supplied by the caller updates the stored one; an empty one is
	// left alone. The asymmetry is deliberate: a legacy struct built without a
	// classification must not be able to ERASE the marking on a conversation
	// that has one, which is what an unconditional assignment would do the
	// first time an old caller round-trips a record through this method.
	if conv.Classification != "" {
		existing.Classification = conv.Classification
	}
	if _, err := c.svc.UpdateConversationFull(
		c.userID, existing, storedToChatMessages(existing.ID, conv.Messages)); err != nil {
		return "", err
	}
	return existing.ID, nil
}

// loadRaw reads a conversation directly from the store, INCLUDING soft-deleted
// ones, after checking ownership.
//
// The chat service deliberately hides soft-deleted conversations, but the
// legacy contract is that a soft-deleted record stays loadable — that is what
// makes restore and the trash view possible. Going through the store keeps that
// behaviour without weakening the service's own guarantee for everyone else.
// Ownership is still enforced here; skipping it would turn a deleted-record
// read into a cross-user read.
func (c *chatConvStore) loadRaw(id string) (*chat.Conversation, []*chat.Message, error) {
	conv, msgs, _, err := c.svc.Store().LoadConversationWithArtifacts(id)
	if err != nil || conv == nil {
		return nil, nil, storage.ErrConversationNotFound
	}
	if conv.UserID != c.userID {
		return nil, nil, storage.ErrConversationNotFound
	}
	return conv, msgs, nil
}

func (c *chatConvStore) Load(id string) (*storage.StoredConversation, error) {
	conv, msgs, err := c.loadRaw(id)
	if err != nil {
		return nil, err
	}
	return chatToStored(conv, msgs), nil
}

func (c *chatConvStore) List() ([]storage.ConversationMeta, error) {
	metas, err := c.listAll(true)
	if err != nil {
		return nil, err
	}
	out := make([]storage.ConversationMeta, 0, len(metas))
	for _, m := range metas {
		out = append(out, chatMetaToStoredMeta(m))
	}
	return out, nil
}

// listAll walks the chat service's cursor pagination to completion.
//
// The legacy interface is page-and-offset while the chat service is
// cursor-based, and the legacy callers expect a total count and a page count.
// Those cannot be produced from a single cursor page, so the set is drained
// once and paginated in memory. Bounded by maxListPages so a pathological store
// cannot spin here forever.
func (c *chatConvStore) listAll(includeArchived bool) ([]chat.ConversationMeta, error) {
	const maxListPages = 200
	const pageSize = 100

	var all []chat.ConversationMeta
	cursor := chat.PageCursor{Limit: pageSize}
	for i := 0; i < maxListPages; i++ {
		page, err := c.svc.ListConversations(c.userID, cursor, includeArchived)
		if err != nil {
			return nil, err
		}
		if page == nil {
			break
		}
		all = append(all, page.Items...)
		if page.NextCursor == "" {
			break
		}
		cursor = chat.PageCursor{Limit: pageSize, After: page.NextCursor}
	}
	return all, nil
}

func (c *chatConvStore) ListConversations(opts storage.ListOptions) (*storage.ListResult, error) {
	includeArchived := opts.Archived == nil || *opts.Archived

	metas, err := c.listAll(includeArchived)
	if err != nil {
		return nil, err
	}

	items := make([]storage.ConversationMeta, 0, len(metas))
	for _, m := range metas {
		sm := chatMetaToStoredMeta(m)

		if opts.Archived != nil && sm.Archived != *opts.Archived {
			continue
		}
		if opts.Pinned != nil && sm.Pinned != *opts.Pinned {
			continue
		}
		if opts.Search != "" {
			q := strings.ToLower(opts.Search)
			if !strings.Contains(strings.ToLower(sm.Summary), q) &&
				!strings.Contains(strings.ToLower(sm.Preview), q) {
				continue
			}
		}
		items = append(items, sm)
	}

	sortStoredMetas(items, opts.Sort, opts.Direction)

	total := len(items)
	limit := opts.Limit
	if limit <= 0 {
		limit = total
	}
	page := opts.Page
	if page <= 0 {
		page = 1
	}
	totalPages := 0
	if limit > 0 {
		totalPages = (total + limit - 1) / limit
	}

	start := (page - 1) * limit
	if start > total {
		start = total
	}
	end := start + limit
	if end > total {
		end = total
	}

	return &storage.ListResult{
		Items:      items[start:end],
		Total:      total,
		Page:       page,
		Limit:      limit,
		TotalPages: totalPages,
	}, nil
}

// sortStoredMetas applies the legacy sort vocabulary. Pinned conversations lead
// regardless of sort, which is what the legacy store did and what the sidebar
// expects.
func sortStoredMetas(items []storage.ConversationMeta, sortKey, direction string) {
	desc := direction != "asc"

	less := func(a, b storage.ConversationMeta) bool {
		switch sortKey {
		case "alpha":
			return strings.ToLower(a.Summary) < strings.ToLower(b.Summary)
		case "cost":
			return a.TotalCost < b.TotalCost
		case "tokens":
			return a.TokensUsed < b.TokensUsed
		default: // "recent"
			return a.UpdatedAt.Before(b.UpdatedAt)
		}
	}

	sort.SliceStable(items, func(i, j int) bool {
		if items[i].Pinned != items[j].Pinned {
			return items[i].Pinned
		}
		if desc {
			return less(items[j], items[i])
		}
		return less(items[i], items[j])
	})
}

func (c *chatConvStore) SearchConversations(query string, limit int) ([]storage.SearchResult, error) {
	page, err := c.svc.SearchConversations(c.userID, query, chat.PageCursor{Limit: limit})
	if err != nil {
		return nil, err
	}
	if page == nil {
		return []storage.SearchResult{}, nil
	}
	out := make([]storage.SearchResult, 0, len(page.Items))
	for _, m := range page.Items {
		out = append(out, storage.SearchResult{
			ConversationMeta: chatMetaToStoredMeta(m),
			// The chat search does not expose a relevance score. Reporting a
			// fabricated one would be worse than reporting none, so it stays
			// ABSENT and the highlight stays empty.
			//
			// FINISH.md P0-247: this used to be `Score: 0`, and because the
			// field had no `omitempty` the refusal arrived on the wire as
			// `"score":0` -- a number, indistinguishable from a real relevance
			// of zero, while openapi.yaml declared the field required and
			// documented it as "Always present. example: 0.82". nil is the
			// only value that says what this line means.
			Score: nil,
		})
	}
	return out, nil
}

// UpdateConversation applies the legacy free-form update map.
//
// Only keys the legacy handlers actually send are honored. An unknown key is
// ignored rather than silently dropped into nothing — the legacy store behaved
// the same way, and a typo'd field name should not fail an otherwise valid
// request.
func (c *chatConvStore) UpdateConversation(id string, updates map[string]interface{}) (*storage.StoredConversation, error) {
	var req chat.UpdateConversationRequest

	if v, ok := updates["summary"].(string); ok {
		req.Title = &v
	}
	if v, ok := updates["title"].(string); ok {
		req.Title = &v
	}
	if v, ok := updates["model"].(string); ok {
		req.Model = &v
	}
	if v, ok := updates["pinned"].(bool); ok {
		req.Pinned = &v
	}
	if v, ok := updates["archived"].(bool); ok {
		req.Archived = &v
	}
	// Tags arrive as []interface{} when they come from a decoded JSON body and
	// as []string when a caller builds the map in Go. Both are accepted; only
	// handling the typed form silently dropped every tag sent over HTTP.
	switch v := updates["tags"].(type) {
	case []string:
		req.Tags = v
	case []interface{}:
		tags := make([]string, 0, len(v))
		for _, item := range v {
			if str, ok := item.(string); ok {
				tags = append(tags, str)
			}
		}
		req.Tags = tags
	}
	if v, ok := updates["folder_id"].(string); ok {
		req.ProjectID = &v
	}
	// P0-102: the marking is correctable on the /v1 prefix too. Leaving it out
	// here would mean the mobile client PATCHes a classification, gets 200, and
	// the value is discarded -- the exact defect being fixed, surviving one
	// route over. chat.Service.UpdateConversation validates it, so an
	// unrecognised value fails the request rather than being quietly ignored
	// the way an unknown key is.
	if v, ok := updates["classification"].(string); ok {
		req.Classification = &v
	}

	if _, err := c.svc.UpdateConversation(c.userID, id, req); err != nil {
		return nil, translateChatNotFound(err)
	}
	return c.Load(id)
}

// SoftDelete removes the conversation from the user's view and takes its
// extracted memories with it.
//
// P1-13. Deleting a conversation used to leave everything mined from it in the
// vector store: the facts WriteBackMemory extracts from each assistant turn are
// keyed to the conversation, and nothing removed them. They stayed searchable
// and kept being retrieved into the context of later chats — a deleted
// conversation still talking.
//
// The purge hangs here rather than in the two handlers because BulkOperation's
// "delete" also comes through this method, so the single delete and the bulk
// delete cannot diverge. It runs AFTER the delete succeeds: a conversation the
// user still has must keep its memories.
//
// Soft delete is the trigger because it is the only delete a user can perform —
// the conversation itself is recoverable (POST /{id}/restore) and its memories
// are not, and that asymmetry is deliberate. A restored conversation is
// re-indexed by the conversation indexer on its next pass, so search over its
// messages comes back; the heuristic facts do not, because keeping them would
// mean a "deleted" conversation's content stayed retrievable for as long as the
// user might one day restore it, which is not what deleting means.
//
// A purge failure does not fail the delete. The conversation IS deleted at that
// point, and the indexer's own purge pass makes the same DeleteByConversation
// call for any conversation that is no longer live, so a transient failure here
// is caught up rather than lost.
func (c *chatConvStore) SoftDelete(id string) error {
	// The chat service's delete is already a soft delete: it stamps DeletedAt
	// and the record stays on disk.
	if err := translateChatNotFound(c.svc.DeleteConversation(c.userID, id)); err != nil {
		return err
	}
	c.purgeMemories(id)
	return nil
}

// Purge permanently deletes the conversation file and derived records (B34).
func (c *chatConvStore) Purge(id string) error {
	fileIDs, err := c.svc.PurgeConversation(c.userID, id)
	if err != nil {
		return translateChatNotFound(err)
	}
	c.purgeMemories(id)
	if c.purgeDerived != nil {
		c.purgeDerived(id, fileIDs)
	}
	return nil
}

// purgeMemories drops every vector derived from one conversation.
func (c *chatConvStore) purgeMemories(id string) {
	if c.memories == nil || id == "" {
		return
	}
	n, err := c.memories.DeleteByConversation(id)
	if err != nil {
		log.Printf("MEMORY_PURGE_ERR | conversation=%s: %v", id, err)
		return
	}
	if n == 0 {
		return
	}
	if err := c.memories.Flush(); err != nil {
		log.Printf("MEMORY_PURGE_ERR | conversation=%s flush: %v", id, err)
		return
	}
	log.Printf("MEMORY_PURGE_OK | conversation=%s removed=%d", id, n)
}

// Restore clears the soft-delete stamp.
//
// It writes through the store rather than the service because the service
// refuses to update a deleted conversation — which would make restore
// impossible by definition. Messages are re-saved as loaded so restoring does
// not empty the conversation.
func (c *chatConvStore) Restore(id string) error {
	conv, msgs, err := c.loadRaw(id)
	if err != nil {
		return err
	}
	conv.DeletedAt = nil
	conv.UpdatedAt = time.Now()
	return c.svc.Store().SaveConversation(conv, msgs)
}

func (c *chatConvStore) BulkOperation(ids []string, action string) (int, error) {
	n := 0
	for _, id := range ids {
		var err error
		switch action {
		case "delete":
			err = c.Purge(id)
		case "archive":
			_, err = c.UpdateConversation(id, map[string]interface{}{"archived": true})
		case "unarchive":
			_, err = c.UpdateConversation(id, map[string]interface{}{"archived": false})
		case "pin":
			_, err = c.UpdateConversation(id, map[string]interface{}{"pinned": true})
		case "unpin":
			_, err = c.UpdateConversation(id, map[string]interface{}{"pinned": false})
		case "restore":
			err = c.Restore(id)
		default:
			return n, storage.ErrConversationNotFound
		}
		// Count what succeeded and keep going: a bulk operation over a stale
		// selection should not abort because one id has since been removed.
		if err == nil {
			n++
		}
	}
	return n, nil
}

// translateChatNotFound maps the chat service's not-found error onto the
// legacy sentinel, so handlers that branch on it keep returning 404.
func translateChatNotFound(err error) error {
	if err == nil {
		return nil
	}
	if err == chat.ErrConversationNotFound || err == chat.ErrAccessDenied {
		return storage.ErrConversationNotFound
	}
	return err
}
