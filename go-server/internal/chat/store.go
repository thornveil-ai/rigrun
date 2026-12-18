// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// ERRORS

var (
	// ErrConversationNotFound is returned when a conversation does not exist.
	ErrConversationNotFound = errors.New("conversation not found")

	// ErrMessageNotFound is returned when a message does not exist.
	ErrMessageNotFound = errors.New("message not found")

	// ErrArtifactNotFound is returned when an artifact does not exist.
	ErrArtifactNotFound = errors.New("artifact not found")

	// ErrAccessDenied is returned when a user tries to access another user's conversation.
	ErrAccessDenied = errors.New("access denied")
)

// STORED FILE FORMAT

// storedConversation is the on-disk JSON format for a conversation and its messages.
type storedConversation struct {
	Conversation *Conversation `json:"conversation"`
	Messages     []*Message    `json:"messages"`
	Artifacts    []*Artifact   `json:"artifacts,omitempty"`
}

// CHAT STORE

// ChatStore manages conversation and message persistence.
// Conversations are stored as individual JSON files in ~/.rigrun/chat/{conv_id}.json.
// Each file contains the Conversation metadata and all Messages in a tree.
//
// Files are sealed with AES-256-GCM (internal/security) and written 0600. Both
// halves of that were missing until 2026-08: the 1,555 conversation files in
// this machine's ~/.rigrun/chat were every one of them -rw-r--r-- plaintext
// JSON, with the user's prompts and the model's replies sitting in the clear
// for any process running as any local account. The product's SC-28 control
// narrative claimed encryption at rest the whole time; the one place the
// EncryptionManager was actually wired was a single API-key field in
// orchestrator_stack_store.go. The chat log is the only data in this product
// the user could not reconstruct, which makes it the last thing that should
// have been left unsealed.
type ChatStore struct {
	baseDir string
	mu      sync.RWMutex

	// Encryption state is resolved once, lazily, and cached: on Windows every
	// NewEncryptionManager() is a DPAPI round trip, and a conversation is saved
	// on every single message turn.
	encMu       sync.Mutex
	encResolved bool
	enc         *security.EncryptionManager
	encErr      error
	degraded    error
	warned      bool
}

// NewChatStore creates a ChatStore under envutil.DataDir -- $RIGRUN_DATA_DIR/chat
// when the variable is set, ~/.rigrun/chat otherwise (P5-26).
func NewChatStore() (*ChatStore, error) {
	baseDir, err := envutil.DataPath("chat")
	if err != nil {
		return nil, err
	}
	return NewChatStoreWithDir(baseDir)
}

// NewChatStoreWithDir creates a ChatStore with a custom directory.
//
// The directory is made owner-only, not merely created. Encrypting the files
// (P0-4) closed what the conversations say; it did nothing about the listing,
// and a 0755 ~/.rigrun/chat published one entry per conversation to every
// account on the machine. That is a count, a set of identifiers, and a mtime
// per entry -- when this user talks to the assistant and how much -- from a
// directory that on this machine holds 1,555 of them. On Unix 0755 also grants
// traversal, so an owner-only file inside is still reachable to be opened;
// only the directory bit stops that.
//
// Fails closed rather than degrading to a readable directory: a store the user
// believes is private and is not is worse than a store that refuses to open.
func NewChatStoreWithDir(baseDir string) (*ChatStore, error) {
	if err := security.SecureStateDir(baseDir); err != nil {
		return nil, err
	}
	return &ChatStore{baseDir: baseDir}, nil
}

// ENCRYPTION AT REST

// SetEncryptionManager pins the manager used to seal this store's files,
// bypassing the process-global one.
//
// The global manager keys off ~/.rigrun/master.key via os.UserHomeDir, so
// without an injection point a test either encrypts against the developer's
// real master key or does not exercise encryption at all. Neither is a test.
func (s *ChatStore) SetEncryptionManager(em *security.EncryptionManager) {
	s.encMu.Lock()
	defer s.encMu.Unlock()
	s.enc = em
	s.encErr = nil
	s.degraded = nil
	s.encResolved = true
}

// EncryptionUnavailable reports the sticky reason conversations are being
// written in the clear, or nil when they are sealed.
//
// Exported so a status surface can answer "is SC-28 actually holding right
// now?" at any point in the process's life, rather than only in whatever
// scrollback happened to catch the one-time warning below.
func (s *ChatStore) EncryptionUnavailable() error {
	s.encMu.Lock()
	degraded := s.degraded
	s.encMu.Unlock()
	if degraded != nil {
		return degraded
	}
	_, err := s.encryptor()
	return err
}

// encryptor resolves the encryption manager for this store, once.
func (s *ChatStore) encryptor() (*security.EncryptionManager, error) {
	s.encMu.Lock()
	defer s.encMu.Unlock()

	if s.encResolved {
		return s.enc, s.encErr
	}
	s.encResolved = true

	em := security.GlobalEncryptionManager()
	if !security.GlobalEncryptionManagerHealthy() {
		s.encErr = security.GlobalEncryptionManagerError()
		return nil, s.encErr
	}

	// Mint a master key only when the key store is genuinely empty, and do the
	// whole check-then-create as ONE step process-wide.
	//
	// This used to be spelled out here: check IsInitialized, build a key store,
	// check Exists, call Initialize. Every one of those checks was correct and
	// the sequence was still wrong, because s.encMu is per-store while the
	// manager and the key file are per-process (P0-120). Two ChatStores built
	// at the same moment -- which the product does, and which the share suite
	// did -- both reached Initialize, and the second one rotated the key out
	// from under the first. security.EnsureInitialized now owns that sequence
	// under a process-global lock and still refuses, rather than regenerating,
	// when a key exists but will not load.
	if err := em.EnsureInitialized(); err != nil {
		s.encErr = fmt.Errorf("failed to initialize encryption: %w", err)
		return nil, s.encErr
	}

	s.enc = em
	return s.enc, nil
}

// sealForDisk encrypts a marshalled conversation, or refuses to write it.
//
// This fails closed. The tempting alternative — write plaintext and shout about
// it — trades confidentiality for continuity that does not actually exist: the
// only way encryptor() fails is that the master key is missing or unloadable,
// and that is the same condition under which decodeStored cannot read any
// conversation already sealed on disk. So the fallback would not keep a user's
// history working. It would produce a store where everything old is unreadable
// and everything new is in the clear, which is strictly worse than stopping.
//
// Stopping is also recoverable and legible: the key store can be repaired and
// the save retried, and the caller surfaces a real error instead of the app
// quietly downgrading a control it advertises. A conversation that refuses to
// save is a bad turn; a conversation silently written in the clear under an
// SC-28 claim is a broken promise the user cannot even observe.
func (s *ChatStore) sealForDisk(plain []byte) ([]byte, error) {
	em, err := s.encryptor()
	if err == nil {
		sealed, sealErr := em.Encrypt(plain)
		if sealErr == nil {
			return []byte(security.EncryptedPrefix + base64.StdEncoding.EncodeToString(sealed)), nil
		}
		err = sealErr
	}

	s.encMu.Lock()
	first := !s.warned
	s.warned = true
	s.degraded = err
	s.encMu.Unlock()

	// Once per store. The same key failure recurs on every message turn, and a
	// warning that scrolls a thousand lines is read exactly as often as none.
	if first {
		fmt.Fprintf(os.Stderr,
			"[SECURITY CRITICAL] cannot encrypt conversations in %s: %v\n"+
				"[SECURITY CRITICAL] refusing to store chat history in the clear; NIST SC-28 requires encryption at rest.\n"+
				"[SECURITY CRITICAL] repair the master key store to restore saving.\n",
			s.baseDir, err)
		_ = security.AuditLogEvent("", "CHAT_SAVE_REFUSED_UNENCRYPTABLE", map[string]string{
			"dir":   s.baseDir,
			"error": err.Error(),
		})
	}

	return nil, fmt.Errorf("refusing to save chat history unencrypted: %w", err)
}

// decodeStored parses a conversation file in either on-disk form.
//
// Everything written before this change is bare JSON, and a user does not lose
// a year of history because they upgraded, so the plaintext form is read
// forever rather than migrated in a batch. Migration is a side effect of the
// next save: SaveConversation reads, then writes through sealForDisk, so a
// conversation seals itself the first time it is touched.
func (s *ChatStore) decodeStored(data []byte, out *storedConversation) error {
	if bytes.HasPrefix(data, []byte(security.EncryptedPrefix)) {
		em, err := s.encryptor()
		if err != nil {
			return fmt.Errorf("conversation is encrypted and the key is unavailable: %w", err)
		}
		raw, err := base64.StdEncoding.DecodeString(string(data[len(security.EncryptedPrefix):]))
		if err != nil {
			return fmt.Errorf("corrupt encrypted conversation: %w", err)
		}
		plain, err := em.Decrypt(raw)
		if err != nil {
			return err
		}
		data = plain
	}
	return json.Unmarshal(data, out)
}

// SAVE

// SaveConversation persists a conversation and its messages to disk.
// Existing artifacts are preserved from the on-disk file.
func (s *ChatStore) SaveConversation(conv *Conversation, messages []*Message) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	// Preserve existing artifacts from disk.
	var existing []*Artifact
	if data, err := os.ReadFile(s.filePath(conv.ID)); err == nil {
		var prev storedConversation
		if err := s.decodeStored(data, &prev); err == nil {
			existing = prev.Artifacts
		}
	}

	return s.saveConversationLocked(conv, messages, existing)
}

// SaveConversationWithArtifacts persists a conversation, its messages, and artifacts to disk.
func (s *ChatStore) SaveConversationWithArtifacts(conv *Conversation, messages []*Message, artifacts []*Artifact) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveConversationLocked(conv, messages, artifacts)
}

// saveConversationLocked writes the conversation file. Caller must hold s.mu.
func (s *ChatStore) saveConversationLocked(conv *Conversation, messages []*Message, artifacts []*Artifact) error {
	stored := &storedConversation{
		Conversation: conv,
		Messages:     messages,
		Artifacts:    artifacts,
	}

	data, err := json.MarshalIndent(stored, "", "  ")
	if err != nil {
		return err
	}

	data, err = s.sealForDisk(data)
	if err != nil {
		return err
	}

	filePath := s.filePath(conv.ID)

	// Write to temp file and rename for atomicity.
	// The temp file carries the final 0600 too — it lives in the same directory
	// under a predictable name, so relaxing it "just until the rename" would
	// leave the same readable window this change exists to close. The mode
	// argument only applies to a file being created, and rename carries the
	// temp file's mode onto the target, so a 0644 temp left behind by a crashed
	// save would silently keep re-imposing the old mode: drop it first.
	tmpPath := filePath + ".tmp"
	_ = os.Remove(tmpPath)
	if err := os.WriteFile(tmpPath, data, 0600); err != nil {
		return err
	}
	return os.Rename(tmpPath, filePath)
}

// LOAD

// LoadConversation loads a conversation and its messages from disk.
func (s *ChatStore) LoadConversation(id string) (*Conversation, []*Message, error) {
	conv, messages, _, err := s.LoadConversationWithArtifacts(id)
	return conv, messages, err
}

// LoadConversationWithArtifacts loads a conversation, its messages, and artifacts from disk.
func (s *ChatStore) LoadConversationWithArtifacts(id string) (*Conversation, []*Message, []*Artifact, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	data, err := os.ReadFile(s.filePath(id))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil, nil, ErrConversationNotFound
		}
		return nil, nil, nil, err
	}

	var stored storedConversation
	if err := s.decodeStored(data, &stored); err != nil {
		return nil, nil, nil, err
	}

	// Rebuild the Children slice for each message from parent references.
	s.rebuildChildren(stored.Messages)

	return stored.Conversation, stored.Messages, stored.Artifacts, nil
}

// rebuildChildren populates the Children slice on each message by scanning ParentIDs.
func (s *ChatStore) rebuildChildren(messages []*Message) {
	index := make(map[string]*Message, len(messages))
	for _, msg := range messages {
		msg.Children = nil // reset
		index[msg.ID] = msg
	}
	for _, msg := range messages {
		if msg.ParentID != nil {
			if parent, ok := index[*msg.ParentID]; ok {
				parent.Children = append(parent.Children, msg.ID)
			}
		}
	}
}

// RETENTION -- A STATED DECISION, NOT AN OMISSION (FINISH.md P0-1692)
//
// USER CONTENT IS KEPT UNTIL THE USER DELETES IT. This store has no TTL, no
// scheduled purge, no age-based sweep and no retention configuration, and that
// is deliberate. Do not add one without the owner: deleting a user's own
// writing on a timer is the single most destructive default a chat product can
// have, and nobody has asked for it.
//
// The row this closes was filed because the ABSENCE was silent, not because it
// was wrong. Audit records (AU-11), API keys and the semantic cache all carry
// retention; user content is the one thing that does not, so the behaviour had
// already been chosen by default for the whole life of the product and was
// simply never written down. It is written down now, here and in README.md
// under "How long your conversations are kept", and
// p0_1692_retention_is_stated_test.go fails if either statement disappears or
// if a purge-by-age appears in this file.
//
// WHAT THIS SENTENCE DOES NOT PROMISE, and the distinction is load-bearing:
// "until the user deletes it" describes RETENTION, not erasure. Every delete
// route in the product reaches Service.DeleteConversation, which is a SOFT
// delete -- see PermanentDelete below, which is the only code that removes the
// bytes and still has zero callers (P3-222, open, and an owner decision). A
// reader of this comment must not conclude that a deleted conversation is gone
// from disk.

// DELETE

// THE SECOND SOFT DELETE IS GONE -- FINISH.md P3-222, owner decision
// 2026-09-21, carried out here.
//
// `ChatStore.DeleteConversation(id string)` used to sit at this spot: a
// SECOND, divergent copy of the soft delete `Service.DeleteConversation`
// performs, with one difference that matters. The Service checks
// `conv.UserID != userID` and returns ErrAccessDenied; this one took no userID
// and checked nothing. It had zero callers anywhere, not even a test, so it
// was never exploitable -- but it was a loaded ownership bypass sitting one
// call away from any future handler that went looking for "the store's delete"
// and found a shorter signature than the Service's.
//
// The decision was explicit that it is DELETED rather than wired or grown an
// owner check: there is already one correct soft delete and every route
// reaches it. A second implementation of a capability is the defect
// `npm run front-door:gate` exists to find, and the only thing worse than a
// dead function is a dead function that would be wrong if it were called.
//
// This is NOT the function P3-218 meant. That is PermanentDelete, below, which
// stays.

// PermanentDelete removes the conversation file from disk.
//
// ZERO CALLERS -- registered for 37H's wiring gate, and NOT deliberate. This is
// the real gap behind P3-218's "a delete that deletes".
//
// This is the only code in the product that removes a conversation's bytes.
// Nothing reaches it: every delete route -- /v1, the chat routes, and the store
// adapter -- lands on Service.DeleteConversation, which sets DeletedAt and
// rewrites the same file. So a user who asks to delete a conversation gets a
// row that ListConversations hides while the content, including whatever
// marking it carried, stays on disk indefinitely.
//
// Deliberately still unwired HERE. Reaching it needs three things this function
// does not have and cannot invent: an ownership check (it takes no userID, the
// same hole as DeleteConversation above), a decision about what a purge does to
// the shares and audit records that reference the conversation, and a decision
// about whether "delete" in the UI means this or means what it means today.
// That is a product decision with an audit-retention question inside it, not a
// missing call, and guessing it here would be worse than the gap.
func (s *ChatStore) PermanentDelete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	filePath := s.filePath(id)
	if err := os.Remove(filePath); err != nil {
		if os.IsNotExist(err) {
			return ErrConversationNotFound
		}
		return err
	}
	return nil
}

// LIST

// ListConversations returns conversations for a user with cursor-based pagination.
// If includeArchived is false, archived conversations are filtered out.
// Soft-deleted conversations are always filtered out.
func (s *ChatStore) ListConversations(userID string, cursor PageCursor, includeArchived bool) (*PagedResult[ConversationMeta], error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	entries, err := os.ReadDir(s.baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return &PagedResult[ConversationMeta]{Items: []ConversationMeta{}}, nil
		}
		return nil, err
	}

	var metas []ConversationMeta

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		id := strings.TrimSuffix(entry.Name(), ".json")
		data, err := os.ReadFile(filepath.Join(s.baseDir, entry.Name()))
		if err != nil {
			continue
		}

		var stored storedConversation
		if err := s.decodeStored(data, &stored); err != nil {
			continue
		}

		conv := stored.Conversation
		if conv == nil {
			continue
		}

		// Filter by user
		if conv.UserID != userID {
			continue
		}

		// Filter out soft-deleted
		if conv.DeletedAt != nil {
			continue
		}

		// Filter archived unless requested
		if !includeArchived && conv.Archived {
			continue
		}

		// Build preview from first user text message
		preview := ""
		for _, msg := range stored.Messages {
			if msg.Role == RoleUser && msg.Content.Type == "text" && msg.Content.Text != "" {
				preview = msg.Content.Text
				runes := []rune(preview)
				if len(runes) > 80 {
					preview = string(runes[:77]) + "..."
				}
				break
			}
		}

		metas = append(metas, ConversationMeta{
			ID:             id,
			Title:          displayTitle(conv.Title, preview),
			Model:          conv.Model,
			Preview:        preview,
			Classification: conv.Classification,
			Pinned:         conv.Pinned,
			Archived:       conv.Archived,
			FolderID:       conv.FolderID,
			ProjectID:      conv.ProjectID,
			// P3-218: derived from the messages on disk, not read back from
			// conv.MessageCount. That field is denormalised and every write path
			// has to remember to update it -- one that forgets leaves a
			// conversation reporting a stale count, and a stale ZERO is the
			// dangerous one: the desktop's orphan cleanup deletes a placeholder
			// conversation whose message_count is 0. The messages are already
			// decoded here to build the preview, so deriving costs nothing.
			MessageCount:   CountUserMessages(stored.Messages),
			TotalTokens:    conv.TotalTokens,
			TotalCost:      conv.TotalCost,
			CreatedAt:      conv.CreatedAt,
			UpdatedAt:      conv.UpdatedAt,
		})
	}

	// Sort by pinned first, then by updated_at descending
	sort.Slice(metas, func(i, j int) bool {
		if metas[i].Pinned != metas[j].Pinned {
			return metas[i].Pinned
		}
		return metas[i].UpdatedAt.After(metas[j].UpdatedAt)
	})

	// Apply cursor-based pagination
	return s.paginateMetas(metas, cursor), nil
}

// SEARCH

func researchReportText(meta json.RawMessage) string {
	if len(meta) == 0 {
		return ""
	}
	var payload struct {
		Research struct {
			Title          string `json:"title"`
			ReportMarkdown string `json:"reportMarkdown"`
		} `json:"research"`
	}
	if err := json.Unmarshal(meta, &payload); err != nil {
		return ""
	}
	if payload.Research.Title == "" && payload.Research.ReportMarkdown == "" {
		return ""
	}
	return payload.Research.Title + "\n" + payload.Research.ReportMarkdown
}

// Search finds conversations matching a query string in title or message text.
func (s *ChatStore) Search(userID, query string, cursor PageCursor) (*PagedResult[ConversationMeta], error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	query = strings.ToLower(query)

	entries, err := os.ReadDir(s.baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return &PagedResult[ConversationMeta]{Items: []ConversationMeta{}}, nil
		}
		return nil, err
	}

	var metas []ConversationMeta

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		data, err := os.ReadFile(filepath.Join(s.baseDir, entry.Name()))
		if err != nil {
			continue
		}

		var stored storedConversation
		if err := s.decodeStored(data, &stored); err != nil {
			continue
		}

		conv := stored.Conversation
		if conv == nil || conv.UserID != userID || conv.DeletedAt != nil {
			continue
		}

		// Search in title
		matched := strings.Contains(strings.ToLower(conv.Title), query)

		// Search in message content and stored research report metadata
		if !matched {
			for _, msg := range stored.Messages {
				if msg.Content.Type == "text" && strings.Contains(strings.ToLower(msg.Content.Text), query) {
					matched = true
					break
				}
				if rep := researchReportText(msg.Metadata); rep != "" && strings.Contains(strings.ToLower(rep), query) {
					matched = true
					break
				}
			}
		}

		if !matched {
			continue
		}

		preview := ""
		for _, msg := range stored.Messages {
			if msg.Role == RoleUser && msg.Content.Type == "text" && msg.Content.Text != "" {
				preview = msg.Content.Text
				runes := []rune(preview)
				if len(runes) > 80 {
					preview = string(runes[:77]) + "..."
				}
				break
			}
		}

		metas = append(metas, ConversationMeta{
			ID:             conv.ID,
			Title:          displayTitle(conv.Title, preview),
			Model:          conv.Model,
			Preview:        preview,
			Classification: conv.Classification,
			Pinned:         conv.Pinned,
			Archived:       conv.Archived,
			FolderID:       conv.FolderID,
			ProjectID:      conv.ProjectID,
			// P3-218: derived, not read back from the denormalised field. Same
			// reason as ListConversations above.
			MessageCount:   CountUserMessages(stored.Messages),
			TotalTokens:    conv.TotalTokens,
			TotalCost:      conv.TotalCost,
			CreatedAt:      conv.CreatedAt,
			UpdatedAt:      conv.UpdatedAt,
		})
	}

	sort.Slice(metas, func(i, j int) bool {
		return metas[i].UpdatedAt.After(metas[j].UpdatedAt)
	})

	return s.paginateMetas(metas, cursor), nil
}

// HELPERS

func (s *ChatStore) filePath(id string) string {
	return filepath.Join(s.baseDir, id+".json")
}

// paginateMetas applies cursor-based pagination to a slice of ConversationMeta.
func (s *ChatStore) paginateMetas(metas []ConversationMeta, cursor PageCursor) *PagedResult[ConversationMeta] {
	total := len(metas)

	if cursor.Limit <= 0 {
		cursor.Limit = 20
	}
	if cursor.Limit > 100 {
		cursor.Limit = 100
	}

	// Find start index based on "after" cursor (which is a conversation ID)
	startIdx := 0
	if cursor.After != "" {
		for i, m := range metas {
			if m.ID == cursor.After {
				startIdx = i + 1
				break
			}
		}
	}

	// Slice the results
	endIdx := startIdx + cursor.Limit
	if endIdx > total {
		endIdx = total
	}

	if startIdx >= total {
		return &PagedResult[ConversationMeta]{
			Items: []ConversationMeta{},
			Total: total,
		}
	}

	page := metas[startIdx:endIdx]

	result := &PagedResult[ConversationMeta]{
		Items: page,
		Total: total,
	}

	// Set cursors
	if endIdx < total {
		result.NextCursor = page[len(page)-1].ID
	}
	if startIdx > 0 {
		result.PrevCursor = metas[startIdx-1].ID
	}

	return result
}

// displayTitle names a conversation by what it is about.
//
// Nothing ever updated Title after creation, so every conversation kept the
// literal string "New conversation" for its whole life. The sidebar renders
// Title, so eighty conversations appeared as eighty identical rows separated
// only by "11m ago" and "40m ago", and a build that had been running for an
// hour could not be found again after navigating away. The user's words for it
// were "i left the chat and its gone" — nothing was gone; it was unfindable,
// which for them is the same thing.
//
// The text was already being computed one field over, for Preview. This uses it
// when the stored title is still the placeholder, and never overrides a title
// somebody actually chose.
func displayTitle(stored, preview string) string {
	t := strings.TrimSpace(stored)
	if t != "" && t != defaultConversationTitle {
		return t
	}
	p := strings.TrimSpace(preview)
	if p == "" {
		return defaultConversationTitle
	}
	// Shorter than the preview: this goes in a narrow sidebar, where a long
	// string is truncated by CSS at whatever width happens to be available and
	// two different builds can end up looking identical again.
	p = strings.Join(strings.Fields(p), " ")
	if r := []rune(p); len(r) > 60 {
		p = strings.TrimSpace(string(r[:57])) + "..."
	}
	return p
}

const defaultConversationTitle = "New conversation"
