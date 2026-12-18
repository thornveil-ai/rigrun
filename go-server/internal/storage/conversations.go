// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package storage provides conversation persistence for rigrun TUI.
package storage

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// STORED CONVERSATION TYPE

// StoredConversation represents a persisted conversation.
type StoredConversation struct {
	// Identity
	ID        string    `json:"id"`
	Summary   string    `json:"summary"`
	Model     string    `json:"model"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`

	// Classification is the conversation-level marking.
	//
	// P0-111. This field's ABSENCE was the defect. GET /v1/conversations/{id}/export
	// renders Markdown, JSON and plain text from this struct, and there was no
	// conversation-level marking in it -- only StoredMessage.Classification,
	// which is per-message provenance and optional. So that renderer could not
	// be marked by fixing the renderer; the schema had to grow a field first.
	//
	// MIGRATION -- what happens to records already on disk.
	//
	// Records written before this field exists decode with Classification == ""
	// and are NOT rewritten. Nothing backfills them, and nothing may: assigning
	// "unclassified" to a conversation whose marking was never recorded is
	// precisely the defect this row exists to fix (see import_handler.go, which
	// used to do exactly that), wearing a migration's clothes.
	//
	// The consequence is stated plainly rather than smoothed over: an unmarked
	// conversation is UNEXPORTABLE. chat.CheckExportAllowed returns
	// ErrMissingClassification for "", every export route refuses, and the
	// remedy is a human deciding -- PATCH {"classification":"..."} , which is
	// audited as conversation.reclassify. ConversationMeta carries the field
	// too, so a client can show which conversations are awaiting that decision
	// instead of discovering it at the moment of export.
	//
	// In practice the reachable surface is small: /v1 and /api/v1 conversations
	// are both served from the chat store through chatConvStore, and
	// chat.Service.CreateConversation has always assigned a marking. The files
	// that can be unmarked are ~/.rigrun/conversations/*.json written by the CLI
	// session commands, and any hand-edited record.
	Classification string `json:"classification,omitempty"`

	// Messages
	Messages []StoredMessage `json:"messages"`

	// Context tracking
	TokensUsed int      `json:"tokens_used,omitempty"`
	Mentions   []string `json:"mentions,omitempty"`

	// Stage 11 Wave 1: Conversation management fields
	Pinned    bool       `json:"pinned,omitempty"`
	PinOrder  int        `json:"pin_order,omitempty"`
	Archived  bool       `json:"archived,omitempty"`
	DeletedAt *time.Time `json:"deleted_at,omitempty"`
	Tags      []string   `json:"tags,omitempty"`
	TotalCost float64    `json:"total_cost,omitempty"`
	FolderID  string     `json:"folder_id,omitempty"`
	ProjectID string     `json:"project_id,omitempty"` // Feature 4: Projects/Workspaces
}

// StoredMessage represents a persisted message.
type StoredMessage struct {
	ID        string    `json:"id"`
	Role      string    `json:"role"` // "user", "assistant", "system", "tool"
	Content   string    `json:"content"`
	Timestamp time.Time `json:"timestamp"`

	// Statistics (for assistant messages)
	TokenCount   int     `json:"token_count,omitempty"`
	DurationMs   int64   `json:"duration_ms,omitempty"`
	TokensPerSec float64 `json:"tokens_per_sec,omitempty"`
	TTFTMs       int64   `json:"ttft_ms,omitempty"`

	// Tool information
	ToolName   string `json:"tool_name,omitempty"`
	ToolInput  string `json:"tool_input,omitempty"`
	ToolResult string `json:"tool_result,omitempty"`
	IsSuccess  bool   `json:"is_success,omitempty"`

	// Phase 0.5 (2026-06-12): optional per-message classification provenance.
	// nil = inherit from parent conversation (the default). Set explicitly when
	// a human attests that this specific message contributed a higher
	// classification level than the conversation's existing high-water mark.
	// See internal/chat/types.go Message.Classification for the full rationale.
	Classification *string `json:"classification,omitempty"`
}

// ConversationMeta contains metadata for listing conversations.
type ConversationMeta struct {
	ID           string    `json:"id"`
	Summary      string    `json:"summary"`
	Model        string    `json:"model"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
	MessageCount int       `json:"message_count"`
	Preview      string    `json:"preview"` // First user message truncated

	// Classification mirrors StoredConversation.Classification. Empty means the
	// marking was never recorded, NOT that the conversation is unclassified --
	// see the field's documentation on StoredConversation. It is carried in the
	// list so a client can surface an unmarked conversation before the user
	// tries to export one and is refused.
	Classification string `json:"classification,omitempty"`

	// Stage 11 Wave 1: Conversation management fields
	Pinned     bool       `json:"pinned,omitempty"`
	PinOrder   int        `json:"pin_order,omitempty"`
	Archived   bool       `json:"archived,omitempty"`
	DeletedAt  *time.Time `json:"deleted_at,omitempty"`
	Tags       []string   `json:"tags,omitempty"`
	TotalCost  float64    `json:"total_cost,omitempty"`
	FolderID   string     `json:"folder_id,omitempty"`
	ProjectID  string     `json:"project_id,omitempty"` // Feature 4: Projects/Workspaces
	TokensUsed int        `json:"tokens_used,omitempty"`
}

// ID VALIDATION (IL5 SECURITY: path traversal prevention)

// ValidateID checks that an ID is safe and does not contain path traversal characters.
// Returns an error if the ID contains '/', '\', '..', null bytes, or other unsafe chars.
func ValidateID(id string) error {
	if id == "" {
		return fmt.Errorf("ID is required")
	}
	if strings.Contains(id, "..") || strings.Contains(id, "/") || strings.Contains(id, "\\") {
		return fmt.Errorf("invalid ID: path traversal detected")
	}
	if strings.Contains(id, "\x00") {
		return fmt.Errorf("invalid ID: null byte detected")
	}
	return nil
}

// CONVERSATION STORE

// ConversationStore handles conversation persistence.
type ConversationStore struct {
	// BaseDir is the directory for storing conversations
	// Default: ~/.rigrun/conversations/
	BaseDir string

	// MaxConversations limits stored conversations (0 = unlimited)
	MaxConversations int
}

// NewConversationStore creates a new conversation store.
func NewConversationStore() (*ConversationStore, error) {
	baseDir, err := envutil.DataPath("conversations")
	if err != nil {
		return nil, err
	}

	// Ensure directory exists
	if err := os.MkdirAll(baseDir, 0700); err != nil {
		return nil, err
	}

	return &ConversationStore{
		BaseDir:          baseDir,
		MaxConversations: 100,
	}, nil
}

// NewConversationStoreWithDir creates a store with a custom directory.
func NewConversationStoreWithDir(baseDir string) (*ConversationStore, error) {
	if err := os.MkdirAll(baseDir, 0700); err != nil {
		return nil, err
	}

	return &ConversationStore{
		BaseDir:          baseDir,
		MaxConversations: 100,
	}, nil
}

// SAVE OPERATIONS

// Save persists a conversation and returns its ID.
func (s *ConversationStore) Save(conv *StoredConversation) (string, error) {
	// Generate ID if not set
	if conv.ID == "" {
		id, err := generateConversationID()
		if err != nil {
			return "", err
		}
		conv.ID = id
	}

	// Auto-generate summary if not set
	if conv.Summary == "" {
		conv.Summary = s.generateSummary(conv)
	}

	// Update timestamp
	conv.UpdatedAt = time.Now()
	if conv.CreatedAt.IsZero() {
		conv.CreatedAt = conv.UpdatedAt
	}

	// Marshal to JSON
	data, err := json.MarshalIndent(conv, "", "  ")
	if err != nil {
		return "", err
	}

	// RELIABILITY: Atomic write with fsync prevents data loss on crash
	filePath := s.filePath(conv.ID)
	if err := util.AtomicWriteFile(filePath, data, 0600); err != nil {
		return "", err
	}

	// Enforce max conversations limit
	if s.MaxConversations > 0 {
		s.enforceLimit()
	}

	return conv.ID, nil
}

// generateSummary creates a summary from the first user message.
func (s *ConversationStore) generateSummary(conv *StoredConversation) string {
	for _, msg := range conv.Messages {
		if msg.Role == "user" && msg.Content != "" {
			content := msg.Content
			// Truncate to 50 characters using rune-based truncation for Unicode safety
			runes := []rune(content)
			if len(runes) > 50 {
				content = string(runes[:47]) + "..."
			}
			// Remove newlines
			content = strings.ReplaceAll(content, "\n", " ")
			content = strings.ReplaceAll(content, "\r", "")
			return content
		}
	}
	return "New conversation"
}

// enforceLimit removes oldest conversations if over limit.
func (s *ConversationStore) enforceLimit() {
	metas, err := s.List()
	if err != nil || len(metas) <= s.MaxConversations {
		return
	}

	// Sort by updated time (oldest first)
	sort.Slice(metas, func(i, j int) bool {
		return metas[i].UpdatedAt.Before(metas[j].UpdatedAt)
	})

	// Delete excess
	excess := len(metas) - s.MaxConversations
	for i := 0; i < excess; i++ {
		s.Delete(metas[i].ID)
	}
}

// LOAD OPERATIONS

// Load retrieves a conversation by ID.
func (s *ConversationStore) Load(id string) (*StoredConversation, error) {
	if err := ValidateID(id); err != nil {
		return nil, ErrConversationNotFound
	}
	filePath := s.filePath(id)

	data, err := os.ReadFile(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrConversationNotFound
		}
		return nil, err
	}

	var conv StoredConversation
	if err := json.Unmarshal(data, &conv); err != nil {
		return nil, err
	}

	return &conv, nil
}

// LoadByIndex loads a conversation by its index in the list (0 = most recent).
func (s *ConversationStore) LoadByIndex(index int) (*StoredConversation, error) {
	metas, err := s.List()
	if err != nil {
		return nil, err
	}

	if index < 0 || index >= len(metas) {
		return nil, ErrConversationNotFound
	}

	return s.Load(metas[index].ID)
}

// LIST OPERATIONS

// List returns all saved conversations (most recent first).
func (s *ConversationStore) List() ([]ConversationMeta, error) {
	entries, err := os.ReadDir(s.BaseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []ConversationMeta{}, nil
		}
		return nil, err
	}

	var metas []ConversationMeta

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		// Extract ID from filename
		id := strings.TrimSuffix(entry.Name(), ".json")

		// Load the conversation to get metadata
		conv, err := s.Load(id)
		if err != nil {
			continue // Skip corrupted files
		}

		// Get first user message as preview
		preview := ""
		for _, msg := range conv.Messages {
			if msg.Role == "user" {
				preview = msg.Content
				// Use rune-based truncation for Unicode safety
				previewRunes := []rune(preview)
				if len(previewRunes) > 80 {
					preview = string(previewRunes[:77]) + "..."
				}
				break
			}
		}

		metas = append(metas, ConversationMeta{
			ID:             conv.ID,
			Summary:        conv.Summary,
			Model:          conv.Model,
			CreatedAt:      conv.CreatedAt,
			UpdatedAt:      conv.UpdatedAt,
			// P3-218: the one rule, applied here too. This store does not
			// itself write a root sentinel, so today this is the same number
			// len() gave -- but the metas it emits are compared against counts
			// from the chat store, and a list whose rule depends on which
			// store filled it is how the two drifted apart in the first place.
			MessageCount:   CountUserMessages(conv.Messages),
			Preview:        preview,
			Classification: conv.Classification,
			Pinned:         conv.Pinned,
			PinOrder:       conv.PinOrder,
			Archived:       conv.Archived,
			DeletedAt:      conv.DeletedAt,
			Tags:           conv.Tags,
			TotalCost:      conv.TotalCost,
			FolderID:       conv.FolderID,
			ProjectID:      conv.ProjectID,
			TokensUsed:     conv.TokensUsed,
		})
	}

	// Sort by updated time (most recent first)
	sort.Slice(metas, func(i, j int) bool {
		return metas[i].UpdatedAt.After(metas[j].UpdatedAt)
	})

	return metas, nil
}

// Search finds conversations matching a query string.
func (s *ConversationStore) Search(query string) ([]ConversationMeta, error) {
	all, err := s.List()
	if err != nil {
		return nil, err
	}

	query = strings.ToLower(query)
	var results []ConversationMeta

	for _, meta := range all {
		// Search in summary and preview
		if strings.Contains(strings.ToLower(meta.Summary), query) ||
			strings.Contains(strings.ToLower(meta.Preview), query) {
			results = append(results, meta)
		}
	}

	return results, nil
}

// DELETE OPERATIONS

// Delete removes a conversation by ID.
func (s *ConversationStore) Delete(id string) error {
	if err := ValidateID(id); err != nil {
		return ErrConversationNotFound
	}
	filePath := s.filePath(id)

	if err := os.Remove(filePath); err != nil {
		if os.IsNotExist(err) {
			return ErrConversationNotFound
		}
		return err
	}

	return nil
}

// Clear removes all saved conversations.
func (s *ConversationStore) Clear() error {
	entries, err := os.ReadDir(s.BaseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}

	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
			filePath := filepath.Join(s.BaseDir, entry.Name())
			os.Remove(filePath)
		}
	}

	return nil
}

// HELPER FUNCTIONS

// filePath returns the file path for a conversation ID.
func (s *ConversationStore) filePath(id string) string {
	return filepath.Join(s.BaseDir, id+".json")
}

// generateConversationID creates a unique conversation ID.
//
// P0-260. The fallback this replaced was fmt.Sprintf("conv_%x", time.Now().UnixNano()).
// time.Now().UnixNano() is NOT a nanosecond clock on Windows, the platform this
// product ships on: measured on the development box it advances in 0.500 ms
// steps, and 200,000 consecutive calls returned FIVE distinct values. Every
// conversation created inside one 0.5 ms window would have received the SAME id, and
// filePath() turns an id straight into a file name -- so the second one
// overwrites the first on disk. This class was a collision bug, not only a
// predictability one.
func generateConversationID() (string, error) {
	bytes := make([]byte, 8)
	if _, err := randRead(bytes); err != nil {
		return "", fmt.Errorf("cannot mint a conversation id: the system entropy source failed: %w", err)
	}
	return "conv_" + hex.EncodeToString(bytes), nil
}

// ERRORS

// ErrConversationNotFound is returned when a conversation doesn't exist.
// Use errors.Is(err, ErrConversationNotFound) to check for this error.
var ErrConversationNotFound = &ConversationError{Message: "conversation not found"}

// ConversationError represents a conversation-related error.
// It implements the error interface and can be compared using errors.Is.
type ConversationError struct {
	Message string
}

// Error implements the error interface.
func (e *ConversationError) Error() string {
	return e.Message
}

// Is implements errors.Is support for comparing conversation errors.
func (e *ConversationError) Is(target error) bool {
	t, ok := target.(*ConversationError)
	if !ok {
		return false
	}
	return e.Message == t.Message
}

// SESSION LIST FORMATTING

// FormatSessionList formats a list of sessions for display in a table format.
// Returns a human-readable string with session ID, creation time, message count, and preview.
func FormatSessionList(sessions []ConversationMeta) string {
	if len(sessions) == 0 {
		return "No sessions found."
	}

	var sb strings.Builder
	sb.WriteString("Sessions:\n")
	sb.WriteString("-----------------------------------------------------\n")
	sb.WriteString(formatPadded("ID", 12) + " " + formatPadded("Created", 20) + " " + formatPadded("Messages", 8) + " Preview\n")
	sb.WriteString("-----------------------------------------------------\n")

	for _, s := range sessions {
		preview := truncateString(s.Preview, 30)
		// Format: ID (truncated to 12 chars), Created time, Message count, Preview
		idStr := s.ID
		if len(idStr) > 12 {
			idStr = idStr[:12]
		}
		createdStr := s.CreatedAt.Format("2006-01-02 15:04")
		msgCountStr := util.IntToStr(s.MessageCount)

		sb.WriteString(formatPadded(idStr, 12) + " " +
			formatPadded(createdStr, 20) + " " +
			formatPadded(msgCountStr, 8) + " " +
			preview + "\n")
	}
	return sb.String()
}

// truncateString truncates a string to maxLen characters, adding "..." if truncated.
// Uses rune-based truncation for proper Unicode handling.
func truncateString(s string, maxLen int) string {
	if maxLen <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxLen {
		return s
	}
	if maxLen <= 3 {
		return string(runes[:maxLen])
	}
	return string(runes[:maxLen-3]) + "..."
}

// formatPadded pads a string to the specified width with spaces.
func formatPadded(s string, width int) string {
	runes := []rune(s)
	if len(runes) >= width {
		return s
	}
	padding := width - len(runes)
	for i := 0; i < padding; i++ {
		s += " "
	}
	return s
}

// SESSION SEARCH (MESSAGE CONTENT)

// SearchMessages searches conversations by message content.
// Returns conversations where any message contains the query string (case-insensitive).
func (s *ConversationStore) SearchMessages(query string) ([]ConversationMeta, error) {
	if query == "" {
		return s.List()
	}

	query = strings.ToLower(query)
	all, err := s.List()
	if err != nil {
		return nil, err
	}

	var results []ConversationMeta

	for _, meta := range all {
		// Load full conversation to search message content
		conv, err := s.Load(meta.ID)
		if err != nil {
			continue
		}

		// Search in all messages
		for _, msg := range conv.Messages {
			if strings.Contains(strings.ToLower(msg.Content), query) {
				results = append(results, meta)
				break // Found a match, move to next conversation
			}
		}
	}

	return results, nil
}

// SESSION EXPORT

// P1-17: StoredConversation.ExportMarkdown was deleted here. It was the only
// one of five conversation-to-Markdown renderers with no caller at all -- no
// HTTP route, no CLI command, no TUI command, one unit test and nothing else.
// The four that remain each sit behind a different live entry point and
// produce visibly different Markdown, so they are a decision rather than a
// cleanup; see the P1-17 notes.

// ExportJSON exports the conversation as a pretty-printed JSON byte array.
// Returns an error if JSON marshaling fails.
func (c *StoredConversation) ExportJSON() ([]byte, error) {
	return json.MarshalIndent(c, "", "  ")
}

// GetPreview returns a preview string from the first user message.
// Returns empty string if no user messages exist.
func (c *StoredConversation) GetPreview() string {
	for _, msg := range c.Messages {
		if msg.Role == "user" && msg.Content != "" {
			return truncateString(msg.Content, 80)
		}
	}
	return ""
}

// IsRootSentinel reports whether the message at index i is the root sentinel
// rather than something a person said.
//
// P3-218. chat.Service.CreateConversation writes a system-role message as the
// root of the message tree -- it anchors the tree and carries the system prompt,
// and it exists before the user has said anything. It is not a turn, and the two
// places that counted messages disagreed about that: the /v1 read path counted
// it and the conversation metadata did not, so one empty conversation reported
// message_count 1 and message_count 0 depending on which route you asked.
//
// The rule lives here, once, in the leaf package both sides can reach.
// internal/chat wraps it for its own message type; internal/server calls it
// through CountUserMessages. It is the same predicate internal/server's import
// handler already used to recognise the root ("messages[0].Role == RoleSystem"),
// which is why it is written as a position-and-role test rather than something
// cleverer: a conversation's messages are stored root-first, and no other
// system-role message is ever written into one.
func IsRootSentinel(i int, role string) bool {
	return i == 0 && role == "system"
}

// CountUserMessages returns the number of messages excluding the root sentinel.
//
// This is what message_count means everywhere it is reported. An empty
// conversation counts 0, which is also what the desktop's orphan-cleanup guard
// (isEmptyConversation) tests for, so the two agree by construction rather than
// by coincidence.
func CountUserMessages(msgs []StoredMessage) int {
	n := 0
	for i, m := range msgs {
		if IsRootSentinel(i, m.Role) {
			continue
		}
		n++
	}
	return n
}

// MessageCount returns the number of messages in the conversation.
//
// Counts every stored record including the root sentinel. Deliberately NOT the
// same thing as CountUserMessages: this one answers "how many records are on
// disk", which is what its callers want. Anything user-facing wants the other.
func (c *StoredConversation) MessageCount() int {
	return len(c.Messages)
}

// STAGE 11 WAVE 1: EXTENDED STORAGE OPERATIONS

// ListOptions controls filtering, sorting, and pagination for listing conversations.
type ListOptions struct {
	// Pagination
	Page  int // 1-based page number
	Limit int // Items per page (0 = all)

	// Sorting
	Sort      string // "recent", "alpha", "cost", "tokens"
	Direction string // "asc", "desc"

	// Filtering
	Search   string // Filter by summary/preview text
	Archived *bool  // nil = all, true = archived only, false = non-archived only
	Pinned   *bool  // nil = all, true = pinned only
	Tags     []string
	FolderID string

	// Include soft-deleted conversations
	IncludeDeleted bool
}

// ListResult contains a paginated list of conversations.
type ListResult struct {
	Items      []ConversationMeta `json:"items"`
	Total      int                `json:"total"`
	Page       int                `json:"page"`
	Limit      int                `json:"limit"`
	TotalPages int                `json:"total_pages"`
}

// SearchResult contains a search hit with relevance info.
type SearchResult struct {
	ConversationMeta
	// Score is the relevance the search produced, or nil when the search path
	// produces none.
	//
	// FINISH.md P0-247. This was `float64` with no `omitempty`, so every result
	// shipped `"score":0` -- including those from the chat-backed adapter,
	// which has no scorer at all and said so in a comment while the wire said
	// 0.0 was a measurement. A pointer keeps the distinction a plain float
	// cannot: absent means nobody scored, and a real scorer can still emit a
	// legitimate 0.0.
	Score     *float64 `json:"score,omitempty"`
	Highlight string   `json:"highlight,omitempty"`
}

// scoreOf reads a SearchResult's relevance, treating "nobody scored this" as
// the bottom of the order rather than as a zero measurement. FINISH.md P0-247.
func scoreOf(r SearchResult) float64 {
	if r.Score == nil {
		return 0
	}
	return *r.Score
}

// ListConversations returns conversations matching the given options.
func (s *ConversationStore) ListConversations(opts ListOptions) (*ListResult, error) {
	// Get all conversations
	allMetas, err := s.List()
	if err != nil {
		return nil, err
	}

	// Apply filters
	var filtered []ConversationMeta
	searchLower := strings.ToLower(opts.Search)

	for _, meta := range allMetas {
		// Skip soft-deleted unless explicitly requested
		if meta.DeletedAt != nil && !opts.IncludeDeleted {
			continue
		}

		// Archived filter
		if opts.Archived != nil {
			if *opts.Archived != meta.Archived {
				continue
			}
		}

		// Pinned filter
		if opts.Pinned != nil {
			if *opts.Pinned != meta.Pinned {
				continue
			}
		}

		// FolderID filter
		if opts.FolderID != "" && meta.FolderID != opts.FolderID {
			continue
		}

		// Tags filter (all specified tags must match)
		if len(opts.Tags) > 0 {
			if !hasAllTags(meta.Tags, opts.Tags) {
				continue
			}
		}

		// Search filter
		if searchLower != "" {
			if !strings.Contains(strings.ToLower(meta.Summary), searchLower) &&
				!strings.Contains(strings.ToLower(meta.Preview), searchLower) {
				continue
			}
		}

		filtered = append(filtered, meta)
	}

	// Apply sorting
	sortConversations(filtered, opts.Sort, opts.Direction)

	// Apply pagination
	total := len(filtered)
	page := opts.Page
	if page < 1 {
		page = 1
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 20
	}

	totalPages := (total + limit - 1) / limit
	if totalPages < 1 {
		totalPages = 1
	}

	start := (page - 1) * limit
	end := start + limit
	if start >= total {
		filtered = []ConversationMeta{}
	} else {
		if end > total {
			end = total
		}
		filtered = filtered[start:end]
	}

	return &ListResult{
		Items:      filtered,
		Total:      total,
		Page:       page,
		Limit:      limit,
		TotalPages: totalPages,
	}, nil
}

// SearchConversations performs full-text search across titles and message content.
func (s *ConversationStore) SearchConversations(query string, limit int) ([]SearchResult, error) {
	if query == "" {
		return []SearchResult{}, nil
	}

	if limit <= 0 {
		limit = 20
	}

	queryLower := strings.ToLower(query)
	allMetas, err := s.List()
	if err != nil {
		return nil, err
	}

	var results []SearchResult

	for _, meta := range allMetas {
		// Skip soft-deleted
		if meta.DeletedAt != nil {
			continue
		}

		var score float64
		var highlight string

		// Score based on title match (higher weight)
		summaryLower := strings.ToLower(meta.Summary)
		if strings.Contains(summaryLower, queryLower) {
			score += 2.0
			highlight = highlightMatch(meta.Summary, query)
		}

		// Score based on preview match
		previewLower := strings.ToLower(meta.Preview)
		if strings.Contains(previewLower, queryLower) {
			score += 1.0
			if highlight == "" {
				highlight = highlightMatch(meta.Preview, query)
			}
		}

		// Score based on message content
		if score == 0 {
			conv, loadErr := s.Load(meta.ID)
			if loadErr != nil {
				continue
			}
			for _, msg := range conv.Messages {
				contentLower := strings.ToLower(msg.Content)
				if strings.Contains(contentLower, queryLower) {
					score += 0.5
					if highlight == "" {
						highlight = highlightMatch(truncateString(msg.Content, 100), query)
					}
					break
				}
			}
		}

		if score > 0 {
			scored := score
			results = append(results, SearchResult{
				ConversationMeta: meta,
				Score:            &scored,
				Highlight:        highlight,
			})
		}
	}

	// Sort by score descending
	// Every result here carries a score by construction (the `score > 0` guard
	// above), so the dereference cannot be nil. scoreOf keeps that true if the
	// guard ever changes.
	sort.Slice(results, func(i, j int) bool {
		return scoreOf(results[i]) > scoreOf(results[j])
	})

	// Apply limit
	if len(results) > limit {
		results = results[:limit]
	}

	return results, nil
}

// UpdateConversation applies partial updates to a conversation.
func (s *ConversationStore) UpdateConversation(id string, updates map[string]interface{}) (*StoredConversation, error) {
	conv, err := s.Load(id)
	if err != nil {
		return nil, err
	}

	// Cannot update soft-deleted conversations
	if conv.DeletedAt != nil {
		return nil, &ConversationError{Message: "conversation is soft-deleted"}
	}

	// Apply updates
	if v, ok := updates["summary"]; ok {
		if str, ok := v.(string); ok {
			conv.Summary = str
		}
	}
	if v, ok := updates["pinned"]; ok {
		if b, ok := v.(bool); ok {
			conv.Pinned = b
		}
	}
	if v, ok := updates["pin_order"]; ok {
		if n, ok := v.(float64); ok {
			conv.PinOrder = int(n)
		}
	}
	if v, ok := updates["archived"]; ok {
		if b, ok := v.(bool); ok {
			conv.Archived = b
		}
	}
	if v, ok := updates["tags"]; ok {
		if tags, ok := v.([]interface{}); ok {
			conv.Tags = make([]string, 0, len(tags))
			for _, t := range tags {
				if str, ok := t.(string); ok {
					conv.Tags = append(conv.Tags, str)
				}
			}
		}
	}
	if v, ok := updates["folder_id"]; ok {
		if str, ok := v.(string); ok {
			conv.FolderID = str
		}
	}

	conv.UpdatedAt = time.Now()

	if _, err := s.Save(conv); err != nil {
		return nil, err
	}

	return conv, nil
}

// SoftDelete marks a conversation as deleted without removing it.
func (s *ConversationStore) SoftDelete(id string) error {
	conv, err := s.Load(id)
	if err != nil {
		return err
	}

	if conv.DeletedAt != nil {
		return nil // Already soft-deleted
	}

	now := time.Now()
	conv.DeletedAt = &now
	conv.UpdatedAt = now

	_, err = s.Save(conv)
	return err
}

// Restore un-deletes a soft-deleted conversation.
func (s *ConversationStore) Restore(id string) error {
	conv, err := s.Load(id)
	if err != nil {
		return err
	}

	if conv.DeletedAt == nil {
		return nil // Not deleted
	}

	conv.DeletedAt = nil
	conv.UpdatedAt = time.Now()

	_, err = s.Save(conv)
	return err
}

// BulkOperation performs an action on multiple conversations.
// Supported actions: "archive", "unarchive", "delete", "restore".
func (s *ConversationStore) BulkOperation(ids []string, action string) (int, error) {
	successCount := 0

	for _, id := range ids {
		var err error
		switch action {
		case "archive":
			_, err = s.UpdateConversation(id, map[string]interface{}{"archived": true})
		case "unarchive":
			_, err = s.UpdateConversation(id, map[string]interface{}{"archived": false})
		case "delete":
			err = s.SoftDelete(id)
		case "restore":
			err = s.Restore(id)
		default:
			return successCount, &ConversationError{Message: "unsupported bulk action: " + action}
		}

		if err != nil {
			// Skip individual errors but continue processing
			continue
		}
		successCount++
	}

	return successCount, nil
}

// STAGE 11 WAVE 1: HELPER FUNCTIONS

// hasAllTags checks if the conversation tags contain all required tags.
func hasAllTags(convTags, required []string) bool {
	tagSet := make(map[string]bool, len(convTags))
	for _, t := range convTags {
		tagSet[t] = true
	}
	for _, r := range required {
		if !tagSet[r] {
			return false
		}
	}
	return true
}

// sortConversations sorts a slice of ConversationMeta in place.
func sortConversations(metas []ConversationMeta, sortField, direction string) {
	if direction == "" {
		direction = "desc"
	}
	asc := direction == "asc"

	sort.Slice(metas, func(i, j int) bool {
		// Pinned conversations always come first
		if metas[i].Pinned != metas[j].Pinned {
			return metas[i].Pinned
		}
		if metas[i].Pinned && metas[j].Pinned {
			// Sort pinned by PinOrder
			if metas[i].PinOrder != metas[j].PinOrder {
				return metas[i].PinOrder < metas[j].PinOrder
			}
		}

		var less bool
		switch sortField {
		case "alpha":
			less = strings.ToLower(metas[i].Summary) < strings.ToLower(metas[j].Summary)
		case "cost":
			less = metas[i].TotalCost < metas[j].TotalCost
		case "tokens":
			less = metas[i].TokensUsed < metas[j].TokensUsed
		default: // "recent" or empty
			less = metas[i].UpdatedAt.Before(metas[j].UpdatedAt)
		}

		if asc {
			return less
		}
		return !less
	})
}

// highlightMatch creates a snippet with the matched text emphasized.
func highlightMatch(text, query string) string {
	textLower := strings.ToLower(text)
	queryLower := strings.ToLower(query)

	idx := strings.Index(textLower, queryLower)
	if idx < 0 {
		return text
	}

	// Create context window around match
	start := idx - 20
	if start < 0 {
		start = 0
	}
	end := idx + len(query) + 20
	runes := []rune(text)
	if end > len(runes) {
		end = len(runes)
	}

	snippet := string(runes[start:end])
	if start > 0 {
		snippet = "..." + snippet
	}
	if end < len(runes) {
		snippet = snippet + "..."
	}

	return snippet
}
