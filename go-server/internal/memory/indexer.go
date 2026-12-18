// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package memory

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/util"
)

// BACKGROUND CONVERSATION INDEXER (P1-12)
//
// What was here before was complete, tested by nothing, and called by nothing.
// NewBackgroundIndexer had zero callers repo-wide — not one production site,
// not one test. ServerConfig.BackgroundIndexer existed and Server assigned it
// to a field that was never read. So semantic memory only ever contained facts
// that WriteBackMemory extracted from turns taken after the memory pipeline
// was wired: POST /api/v1/memory/search could not see a single one of the
// 1,555 conversations on this machine's disk, and neither could the memory
// context injected into chat.
//
// Three things about the dead code would have been wrong the moment it was
// switched on, so wiring it as written was not an option:
//
//  1. It read *storage.ConversationStore — the LEGACY store under
//     ~/.rigrun/conversations, which holds 3 conversations here. The server
//     writes chat.ChatStore under ~/.rigrun/chat, which holds 1,555. It would
//     have indexed the wrong store and looked like it worked.
//
//  2. storage.ConversationStore.List does not filter soft-deleted records. Of
//     the 1,555 files, 1,428 are soft-deleted. Indexing them would have made
//     deleted conversations searchable — the opposite of what deleting means.
//
//  3. It embedded each conversation as ONE chunk truncated to 4,096
//     characters, so any message past the opening few thousand characters was
//     not searchable at all.
//
// This version takes a source interface (so the chat store can be indexed, and
// so a test can supply its own), filters and PURGES soft-deleted records, and
// chunks by message window.

// SOURCE

// SourceMessage is one message as the indexer sees it.
type SourceMessage struct {
	ID   string
	Role string
	Text string
}

// SourceConversation is one conversation as the indexer sees it.
type SourceConversation struct {
	ID        string
	UserID    string
	Title     string
	UpdatedAt time.Time
	Messages  []SourceMessage
}

// SourceStats reports what one scan of the source saw.
type SourceStats struct {
	Total       int
	Live        int
	SoftDeleted int
	Unreadable  int
}

// ConversationSource is the history the indexer reads.
//
// Scan must yield only conversations that should be searchable: a source is
// responsible for excluding its own soft-deleted records, because only the
// source knows how it represents deletion. It must return an error rather than
// yielding nothing when it cannot read its backing store — see
// chat.ErrStoreUnreadable.
type ConversationSource interface {
	// Scan calls fn once per indexable conversation.
	Scan(fn func(SourceConversation) error) (SourceStats, error)

	// Name identifies the source in logs and status output.
	Name() string
}

// ConversationLookup is an optional fast-path interface implemented by sources
// that can load a single conversation by ID without scanning the whole store.
// When implemented, NotifyConversation indexes only the updated conversation.
type ConversationLookup interface {
	Get(conversationID string) (SourceConversation, bool, error)
}

// CONFIGURATION

// Environment variables that configure conversation indexing. All optional;
// the zero-configuration defaults index the server's chat history in the
// background shortly after startup, index newly saved turns on a short
// debounce, and run a periodic sweep every 15 minutes.
const (
	// EnvIndexEnabled set to "0"/"false"/"off"/"no" disables the background
	// indexer entirely. Default: on.
	EnvIndexEnabled = "RIGRUN_CONV_INDEX"

	// EnvIndexInterval is how often a periodic sweep pass runs, as a Go duration.
	// Default: 15m.
	EnvIndexInterval = "RIGRUN_CONV_INDEX_INTERVAL"

	// EnvIndexDelay is how long after start the first pass waits, as a Go
	// duration. Default: 10s — long enough that indexing never competes with
	// the first request a user makes.
	EnvIndexDelay = "RIGRUN_CONV_INDEX_DELAY"

	// EnvIndexDebounce is how long after a turn is saved before that
	// conversation is indexed. Coalesces rapid user+assistant saves into one
	// embedding pass while keeping the periodic timer as a background sweep.
	// Default: 1s.
	EnvIndexDebounce = "RIGRUN_CONV_INDEX_DEBOUNCE"

	// EnvIndexBatch caps how many conversations one pass will (re)embed.
	// Default: 250. A pass that hits the cap indexes the rest on the next one.
	EnvIndexBatch = "RIGRUN_CONV_INDEX_BATCH"

	// EnvIndexChunkChars is the target size of one embedded chunk, in
	// characters. Default: 1200.
	EnvIndexChunkChars = "RIGRUN_CONV_INDEX_CHUNK_CHARS"
)

// Defaults for the values above.
const (
	DefaultIndexInterval   = 15 * time.Minute
	DefaultIndexDelay      = 10 * time.Second
	DefaultIndexDebounce   = 1 * time.Second
	DefaultIndexBatch      = 250
	DefaultIndexChunkChars = 1200
)

// IndexerConfig configures a ConversationIndexer.
type IndexerConfig struct {
	Enabled    bool
	Interval   time.Duration
	StartDelay time.Duration
	Debounce   time.Duration
	BatchSize  int
	ChunkChars int

	// StateDir is where the incremental index state is persisted. Empty means
	// the indexer keeps state in memory only and re-embeds after a restart.
	StateDir string
}

// IndexerConfigFromEnv resolves the indexer configuration.
func IndexerConfigFromEnv(stateDir string) IndexerConfig {
	cfg := IndexerConfig{
		Enabled:    true,
		Interval:   DefaultIndexInterval,
		StartDelay: DefaultIndexDelay,
		Debounce:   DefaultIndexDebounce,
		BatchSize:  DefaultIndexBatch,
		ChunkChars: DefaultIndexChunkChars,
		StateDir:   stateDir,
	}

	switch strings.ToLower(strings.TrimSpace(os.Getenv(EnvIndexEnabled))) {
	case "0", "false", "off", "no":
		cfg.Enabled = false
	}
	if d, ok := envDuration(EnvIndexInterval); ok {
		cfg.Interval = d
	}
	if d, ok := envDuration(EnvIndexDelay); ok {
		cfg.StartDelay = d
	}
	if d, ok := envDuration(EnvIndexDebounce); ok {
		cfg.Debounce = d
	}
	if n, ok := envInt(EnvIndexBatch); ok {
		cfg.BatchSize = n
	}
	if n, ok := envInt(EnvIndexChunkChars); ok {
		cfg.ChunkChars = n
	}
	return cfg
}

func envDuration(key string) (time.Duration, bool) {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return 0, false
	}
	d, err := time.ParseDuration(v)
	if err != nil || d < 0 {
		log.Printf("INDEXER_CONFIG | ignoring %s=%q: not a duration", key, v)
		return 0, false
	}
	return d, true
}

func envInt(key string) (int, bool) {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return 0, false
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		log.Printf("INDEXER_CONFIG | ignoring %s=%q: not a positive integer", key, v)
		return 0, false
	}
	return n, true
}

// STATE

// IndexState tracks what has been indexed so far.
type IndexState struct {
	// IndexedConversations maps conversation ID to a fingerprint of the
	// conversation's content at the time it was indexed. A conversation whose
	// fingerprint is unchanged is not re-embedded.
	IndexedConversations map[string]string `json:"indexed_conversations"`

	// LastRunAt is the timestamp of the last completed pass.
	LastRunAt time.Time `json:"last_run_at"`

	// TotalIndexed counts conversations embedded since the state was created.
	TotalIndexed int `json:"total_indexed"`
}

// PassResult is what one indexing pass did.
type PassResult struct {
	Indexed     int   `json:"indexed"`
	Chunks      int   `json:"chunks"`
	Unchanged   int   `json:"unchanged"`
	Purged      int   `json:"purged"`
	SoftDeleted int   `json:"soft_deleted_skipped"`
	Unreadable  int   `json:"unreadable"`
	Remaining   int   `json:"remaining"`
	DurationMs  int64 `json:"duration_ms"`

	Duration time.Duration `json:"-"`
}

// IndexerStatus is the reportable state of the indexer.
type IndexerStatus struct {
	// Enabled reports whether the background loop is configured to run.
	Enabled bool `json:"enabled"`

	// Running reports whether the background loop is currently started.
	Running bool `json:"running"`

	// Source names where history is read from.
	Source string `json:"source"`

	// Reason explains why the indexer cannot answer for the whole history,
	// when it cannot. Empty otherwise. This exists so "search found nothing"
	// is never ambiguous between "there is nothing" and "the indexer has
	// never run".
	Reason string `json:"reason,omitempty"`

	// LastRunAt is when the last pass completed. Zero if none has.
	LastRunAt time.Time `json:"last_run_at"`

	// LastError is the error from the most recent pass, if it failed.
	LastError string `json:"last_error,omitempty"`

	// ConversationsIndexed is how many conversations are currently represented
	// in the vector store by this indexer.
	ConversationsIndexed int `json:"conversations_indexed"`

	// TotalIndexed counts embeddings performed over the life of the state.
	TotalIndexed int `json:"total_indexed"`

	// LastPass describes the most recent pass.
	LastPass *PassResult `json:"last_pass,omitempty"`

	// IntervalSeconds, BatchSize and ChunkChars echo the effective
	// configuration so an operator can see what the environment produced
	// without restarting to find out.
	IntervalSeconds int `json:"interval_seconds"`
	BatchSize       int `json:"batch_size"`
	ChunkChars      int `json:"chunk_chars"`
}

// INDEXER

// ConversationIndexer embeds conversation history into the vector store so
// that semantic search covers everything the user has ever said, not only what
// they have said since the process started.
type ConversationIndexer struct {
	source      ConversationSource
	embedSvc    *EmbeddingService
	vectorStore *VectorStore
	cfg         IndexerConfig

	mu       sync.Mutex
	state    *IndexState
	lastErr  error
	lastPass *PassResult
	running  bool

	passMu    sync.Mutex // serialises passes; a manual pass must not race the ticker
	stop      chan struct{}
	stopOnce  sync.Once
	stoppedWg sync.WaitGroup

	// R2: short-debounce per-conversation trigger so newly saved turns become
	// searchable within seconds while the periodic ticker remains as a sweep.
	pendingMu     sync.Mutex
	pendingConvs  map[string]struct{}
	debounceTimer *time.Timer
	stopped       bool
}

// ErrIndexerNotConfigured is returned when the indexer cannot be built because
// a dependency is missing.
var ErrIndexerNotConfigured = errors.New("conversation indexer not configured")

// NewConversationIndexer builds an indexer.
//
// It returns an error rather than a disabled object when a dependency is
// missing. The whole reason P1-12 existed is that a subsystem can be present
// and inert without anybody noticing; a constructor that quietly hands back
// something that will never do anything is how that happens again.
func NewConversationIndexer(
	source ConversationSource,
	embedSvc *EmbeddingService,
	vectorStore *VectorStore,
	cfg IndexerConfig,
) (*ConversationIndexer, error) {
	switch {
	case source == nil:
		return nil, fmt.Errorf("%w: no conversation source", ErrIndexerNotConfigured)
	case embedSvc == nil:
		return nil, fmt.Errorf("%w: no embedding service (start the embedding host, or unset RIGRUN_MEMORY_DISABLE)", ErrIndexerNotConfigured)
	case vectorStore == nil:
		return nil, fmt.Errorf("%w: no vector store", ErrIndexerNotConfigured)
	}

	if cfg.Interval <= 0 {
		cfg.Interval = DefaultIndexInterval
	}
	if cfg.Debounce <= 0 {
		cfg.Debounce = DefaultIndexDebounce
	}
	if cfg.BatchSize <= 0 {
		cfg.BatchSize = DefaultIndexBatch
	}
	if cfg.ChunkChars <= 0 {
		cfg.ChunkChars = DefaultIndexChunkChars
	}

	idx := &ConversationIndexer{
		source:       source,
		embedSvc:     embedSvc,
		vectorStore:  vectorStore,
		cfg:          cfg,
		state:        &IndexState{IndexedConversations: map[string]string{}},
		stop:         make(chan struct{}),
		pendingConvs: make(map[string]struct{}),
	}
	idx.loadState()
	return idx, nil
}

// Start begins the background loop. Calling it twice is a no-op.
func (idx *ConversationIndexer) Start() {
	if !idx.cfg.Enabled {
		log.Printf("INDEXER_DISABLED | %s is off; conversation history will NOT be semantically searchable", EnvIndexEnabled)
		return
	}

	idx.mu.Lock()
	if idx.running {
		idx.mu.Unlock()
		return
	}
	idx.running = true
	idx.mu.Unlock()

	idx.stoppedWg.Add(1)
	go func() {
		defer idx.stoppedWg.Done()

		if idx.cfg.StartDelay > 0 {
			select {
			case <-time.After(idx.cfg.StartDelay):
			case <-idx.stop:
				return
			}
		}

		idx.runPass(context.Background())

		ticker := time.NewTicker(idx.cfg.Interval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				idx.runPass(context.Background())
			case <-idx.stop:
				return
			}
		}
	}()
}

// Stop halts the background loop and waits for an in-flight pass or debounced
// turn index to finish. Safe to call multiple times, and safe on an indexer
// that was never started.
func (idx *ConversationIndexer) Stop() {
	idx.pendingMu.Lock()
	idx.stopped = true
	if idx.debounceTimer != nil {
		idx.debounceTimer.Stop()
		idx.debounceTimer = nil
	}
	idx.pendingConvs = map[string]struct{}{}
	idx.pendingMu.Unlock()

	idx.stopOnce.Do(func() { close(idx.stop) })
	idx.stoppedWg.Wait()
	idx.mu.Lock()
	idx.running = false
	idx.mu.Unlock()
}

// NotifyConversation schedules a short-debounced index of conversationID so
// newly saved or edited turns become visible to semantic search and cross-chat
// memory within seconds instead of waiting for the 15-minute periodic sweep.
// Safe to call concurrently from request handlers.
func (idx *ConversationIndexer) NotifyConversation(conversationID string) {
	if idx == nil || !idx.cfg.Enabled {
		return
	}
	conversationID = strings.TrimSpace(conversationID)
	if conversationID == "" {
		return
	}

	idx.pendingMu.Lock()
	defer idx.pendingMu.Unlock()
	if idx.stopped {
		return
	}
	if idx.pendingConvs == nil {
		idx.pendingConvs = make(map[string]struct{})
	}
	idx.pendingConvs[conversationID] = struct{}{}

	if idx.debounceTimer != nil {
		idx.debounceTimer.Reset(idx.cfg.Debounce)
		return
	}
	idx.debounceTimer = time.AfterFunc(idx.cfg.Debounce, idx.flushPendingConversations)
}

func (idx *ConversationIndexer) flushPendingConversations() {
	idx.pendingMu.Lock()
	if idx.stopped {
		idx.pendingMu.Unlock()
		return
	}
	idx.debounceTimer = nil
	ids := make([]string, 0, len(idx.pendingConvs))
	for id := range idx.pendingConvs {
		ids = append(ids, id)
	}
	idx.pendingConvs = make(map[string]struct{})
	idx.stoppedWg.Add(1)
	idx.pendingMu.Unlock()

	defer idx.stoppedWg.Done()

	if len(ids) == 0 {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// Fast single-conversation path when the source supports direct lookup;
	// fall back to a regular incremental pass otherwise.
	if _, ok := idx.source.(ConversationLookup); !ok {
		idx.runPass(ctx)
		return
	}

	for _, id := range ids {
		select {
		case <-idx.stop:
			return
		default:
		}
		if _, err := idx.IndexConversation(ctx, id); err != nil {
			log.Printf("INDEXER_ERROR | conversation %s (on-save): %v", id, err)
		}
	}
}

// IndexConversation indexes (or purges if deleted) a single conversation by ID
// synchronously. Serialised against the periodic sweep via passMu.
func (idx *ConversationIndexer) IndexConversation(ctx context.Context, conversationID string) (int, error) {
	lookup, ok := idx.source.(ConversationLookup)
	if !ok {
		res, err := idx.runPassCtx(ctx)
		return res.Chunks, err
	}

	idx.passMu.Lock()
	defer idx.passMu.Unlock()

	started := time.Now()
	conv, exists, err := lookup.Get(conversationID)
	if err != nil {
		return 0, err
	}

	if !exists {
		purged, purgeErr := idx.vectorStore.DeleteByConversation(conversationID)
		if purgeErr != nil {
			return 0, purgeErr
		}
		idx.mu.Lock()
		delete(idx.state.IndexedConversations, conversationID)
		idx.mu.Unlock()
		if purged > 0 {
			if err := idx.vectorStore.Flush(); err != nil {
				return 0, err
			}
			idx.saveState()
			log.Printf("INDEXER_CONVERSATION_PURGED | conversation=%s purged=%d in %v",
				conversationID, purged, time.Since(started).Round(time.Millisecond))
		}
		return 0, nil
	}

	fp := fingerprint(conv)
	idx.mu.Lock()
	prev, already := idx.state.IndexedConversations[conv.ID]
	idx.mu.Unlock()
	if already && prev == fp {
		return 0, nil
	}

	chunks, err := idx.indexConversation(ctx, conv)
	if err != nil {
		return 0, err
	}

	if chunks > 0 {
		if err := idx.vectorStore.Flush(); err != nil {
			return chunks, err
		}
	}

	now := time.Now()
	idx.mu.Lock()
	idx.state.IndexedConversations[conv.ID] = fp
	if chunks > 0 {
		idx.state.TotalIndexed++
	}
	if idx.state.LastRunAt.IsZero() || now.After(idx.state.LastRunAt) {
		idx.state.LastRunAt = now
	}
	idx.lastErr = nil
	idx.mu.Unlock()
	idx.saveState()

	if chunks > 0 {
		log.Printf("INDEXER_CONVERSATION_INDEXED | conversation=%s chunks=%d in %v",
			conv.ID, chunks, time.Since(started).Round(time.Millisecond))
	}
	return chunks, nil
}

// RunOnce performs a single indexing pass synchronously and returns what it
// did. This is what the "index now" endpoint calls, and what a test calls
// instead of waiting on a ticker.
func (idx *ConversationIndexer) RunOnce(ctx context.Context) (PassResult, error) {
	return idx.runPassCtx(ctx)
}

func (idx *ConversationIndexer) runPass(ctx context.Context) {
	if _, err := idx.runPassCtx(ctx); err != nil {
		log.Printf("INDEXER_ERROR | pass failed: %v", err)
	}
}

// Status reports what the indexer is and is not doing.
func (idx *ConversationIndexer) Status() IndexerStatus {
	idx.mu.Lock()
	defer idx.mu.Unlock()

	st := IndexerStatus{
		Enabled:              idx.cfg.Enabled,
		Running:              idx.running,
		Source:               idx.source.Name(),
		LastRunAt:            idx.state.LastRunAt,
		ConversationsIndexed: len(idx.state.IndexedConversations),
		TotalIndexed:         idx.state.TotalIndexed,
		LastPass:             idx.lastPass,
		IntervalSeconds:      int(idx.cfg.Interval / time.Second),
		BatchSize:            idx.cfg.BatchSize,
		ChunkChars:           idx.cfg.ChunkChars,
	}
	if idx.lastErr != nil {
		st.LastError = idx.lastErr.Error()
	}
	switch {
	case !idx.cfg.Enabled:
		st.Reason = EnvIndexEnabled + " is off; conversation history is not being indexed"
	case idx.state.LastRunAt.IsZero() && idx.lastErr == nil:
		st.Reason = "no indexing pass has completed yet; history is not semantically searchable until one does"
	case idx.lastPass != nil && idx.lastPass.Remaining > 0:
		st.Reason = fmt.Sprintf("%d conversations are still waiting for a pass (batch size %d)",
			idx.lastPass.Remaining, idx.cfg.BatchSize)
	}
	return st
}

// Stats returns a copy of the current index state.
func (idx *ConversationIndexer) Stats() IndexState {
	idx.mu.Lock()
	defer idx.mu.Unlock()

	convs := make(map[string]string, len(idx.state.IndexedConversations))
	for k, v := range idx.state.IndexedConversations {
		convs[k] = v
	}
	return IndexState{
		IndexedConversations: convs,
		LastRunAt:            idx.state.LastRunAt,
		TotalIndexed:         idx.state.TotalIndexed,
	}
}

// THE PASS

func (idx *ConversationIndexer) runPassCtx(ctx context.Context) (PassResult, error) {
	// One pass at a time: the manual endpoint and the ticker share this.
	idx.passMu.Lock()
	defer idx.passMu.Unlock()

	started := time.Now()
	var result PassResult

	idx.mu.Lock()
	seen := make(map[string]string, len(idx.state.IndexedConversations))
	for k, v := range idx.state.IndexedConversations {
		seen[k] = v
	}
	idx.mu.Unlock()

	// present holds every conversation ID the source still considers live, so
	// anything indexed previously and now absent (deleted, or soft-deleted
	// since the last pass) can have its vectors removed. Without this, a
	// conversation the user deletes stays semantically searchable forever.
	present := make(map[string]struct{}, len(seen))

	type pending struct {
		conv        SourceConversation
		fingerprint string
	}
	var work []pending

	scan, scanErr := idx.source.Scan(func(conv SourceConversation) error {
		present[conv.ID] = struct{}{}
		fp := fingerprint(conv)
		if prev, ok := seen[conv.ID]; ok && prev == fp {
			result.Unchanged++
			return nil
		}
		work = append(work, pending{conv: conv, fingerprint: fp})
		return nil
	})
	result.SoftDeleted = scan.SoftDeleted
	result.Unreadable = scan.Unreadable

	if scanErr != nil {
		idx.finishPass(started, &result, scanErr)
		return result, scanErr
	}

	// Oldest-updated first, so a capped pass makes uniform progress through
	// history instead of revisiting the same head of the list every time.
	sort.SliceStable(work, func(i, j int) bool {
		return work[i].conv.UpdatedAt.Before(work[j].conv.UpdatedAt)
	})

	// Purge what is no longer live.
	//
	// DeleteByConversation, not DeleteBySource: a conversation that has gone
	// away takes its extracted memory facts with it, not only its index
	// vectors (P1-13). This is the same call the delete path makes, so the
	// catch-up pass and the immediate purge cannot disagree about what
	// "delete the memories" means.
	for id := range seen {
		if _, ok := present[id]; ok {
			continue
		}
		if n, err := idx.vectorStore.DeleteByConversation(id); err != nil {
			log.Printf("INDEXER_WARNING | could not purge vectors for %s: %v", id, err)
		} else if n > 0 {
			result.Purged += n
		}
		idx.mu.Lock()
		delete(idx.state.IndexedConversations, id)
		idx.mu.Unlock()
	}

	if len(work) > idx.cfg.BatchSize {
		result.Remaining = len(work) - idx.cfg.BatchSize
		work = work[:idx.cfg.BatchSize]
	}

	var firstErr error
	for _, item := range work {
		if err := ctx.Err(); err != nil {
			firstErr = err
			break
		}

		chunks, err := idx.indexConversation(ctx, item.conv)
		if err != nil {
			log.Printf("INDEXER_ERROR | conversation %s: %v", item.conv.ID, err)
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if chunks == 0 {
			// Nothing embeddable (an empty conversation). Record the
			// fingerprint anyway so it is not reconsidered every pass.
			idx.mu.Lock()
			idx.state.IndexedConversations[item.conv.ID] = item.fingerprint
			idx.mu.Unlock()
			continue
		}

		result.Indexed++
		result.Chunks += chunks
		idx.mu.Lock()
		idx.state.IndexedConversations[item.conv.ID] = item.fingerprint
		idx.state.TotalIndexed++
		idx.mu.Unlock()
	}

	if result.Indexed > 0 || result.Purged > 0 {
		if err := idx.vectorStore.Flush(); err != nil {
			log.Printf("INDEXER_ERROR | flush: %v", err)
			if firstErr == nil {
				firstErr = err
			}
		}
	}

	idx.finishPass(started, &result, firstErr)

	if result.Indexed > 0 || result.Purged > 0 {
		log.Printf("INDEXER_COMPLETE | indexed=%d chunks=%d purged=%d unchanged=%d soft_deleted_skipped=%d remaining=%d in %v",
			result.Indexed, result.Chunks, result.Purged, result.Unchanged,
			result.SoftDeleted, result.Remaining, result.Duration.Round(time.Millisecond))
	}
	return result, firstErr
}

func (idx *ConversationIndexer) finishPass(started time.Time, result *PassResult, err error) {
	result.Duration = time.Since(started)
	result.DurationMs = result.Duration.Milliseconds()

	idx.mu.Lock()
	idx.lastErr = err
	snapshot := *result
	idx.lastPass = &snapshot
	if err == nil {
		idx.state.LastRunAt = time.Now()
	}
	idx.mu.Unlock()

	if err == nil {
		idx.saveState()
	}
}

// indexConversation replaces every vector for one conversation.
func (idx *ConversationIndexer) indexConversation(ctx context.Context, conv SourceConversation) (int, error) {
	chunks := chunkConversation(conv, idx.cfg.ChunkChars)
	if len(chunks) == 0 {
		return 0, nil
	}

	embeddings := make([][]float64, 0, len(chunks))
	for _, text := range chunks {
		emb, err := idx.embedSvc.Embed(ctx, PrepareForEmbedding(text, 4096))
		if err != nil {
			return 0, fmt.Errorf("embedding chunk: %w", err)
		}
		embeddings = append(embeddings, emb)
	}

	// Replace rather than append. Embedding FIRST means a failure part-way
	// through leaves the previous vectors intact rather than a conversation
	// with half its history missing from search.
	if _, err := idx.vectorStore.DeleteBySource(SourceTypeConversation, conv.ID); err != nil {
		log.Printf("INDEXER_WARNING | could not clear old vectors for %s: %v", conv.ID, err)
	}

	now := time.Now()
	for i, text := range chunks {
		record := &VectorRecord{
			SourceType:     SourceTypeConversation,
			SourceID:       conv.ID,
			ConversationID: conv.ID,
			UserID:         conv.UserID,
			Text:           text,
			Embedding:      embeddings[i],
			CreatedAt:      now,
			Metadata: map[string]string{
				"source":      "conversation_index",
				"title":       conv.Title,
				"chunk":       strconv.Itoa(i),
				"chunk_count": strconv.Itoa(len(chunks)),
				"updated_at":  conv.UpdatedAt.UTC().Format(time.RFC3339),
			},
		}
		if err := idx.vectorStore.Insert(record); err != nil {
			return i, fmt.Errorf("inserting chunk %d: %w", i, err)
		}
	}
	return len(chunks), nil
}

// CHUNKING

// chunkConversation splits a conversation into windows of at most maxChars,
// breaking only between messages.
//
// The dead implementation folded a whole conversation into one 4,096-character
// blob, so a long conversation was searchable only by its opening. A window
// every few messages keeps a specific question findable by what it said, which
// is what "search finds a message from an old conversation" requires.
func chunkConversation(conv SourceConversation, maxChars int) []string {
	if maxChars <= 0 {
		maxChars = DefaultIndexChunkChars
	}

	var chunks []string
	var sb strings.Builder

	flush := func() {
		if sb.Len() == 0 {
			return
		}
		if text := strings.TrimSpace(sb.String()); text != "" {
			chunks = append(chunks, text)
		}
		sb.Reset()
	}

	// Every chunk repeats the title so a chunk from the middle of a
	// conversation still carries what the conversation was about.
	header := ""
	if title := strings.TrimSpace(normalizeWhitespace(conv.Title)); title != "" {
		header = "Conversation: " + title + "\n"
	}

	for _, msg := range conv.Messages {
		text := normalizeWhitespace(msg.Text)
		if text == "" {
			continue
		}

		line := rolePrefix(msg.Role) + text + "\n"

		// A single message larger than the window becomes its own chunks
		// rather than being dropped, or truncating everything after it.
		for len(line) > maxChars {
			flush()
			chunks = append(chunks, strings.TrimSpace(header+line[:maxChars]))
			line = line[maxChars:]
		}

		if sb.Len() > 0 && sb.Len()+len(line) > maxChars {
			flush()
		}
		if sb.Len() == 0 {
			sb.WriteString(header)
		}
		sb.WriteString(line)
	}
	flush()

	return chunks
}

func rolePrefix(role string) string {
	switch strings.ToLower(role) {
	case "user":
		return "User: "
	case "assistant":
		return "Assistant: "
	case "system":
		return "System: "
	case "tool":
		return "Tool: "
	default:
		return ""
	}
}

// fingerprint summarises a conversation's indexable content so an unchanged
// one is not re-embedded.
//
// It covers the message count, total length, last message id and update time
// rather than only the last message id. Under the previous "does the last
// message id match" rule, EDITING the final message kept its id, so stale text
// stayed in semantic search indefinitely.
func fingerprint(conv SourceConversation) string {
	var chars int
	lastID := ""
	for _, m := range conv.Messages {
		chars += len(m.Text)
		lastID = m.ID
	}
	return fmt.Sprintf("%d:%d:%s:%d", len(conv.Messages), chars, lastID, conv.UpdatedAt.UnixNano())
}

// STATE PERSISTENCE

func (idx *ConversationIndexer) statePath() string {
	if idx.cfg.StateDir == "" {
		return ""
	}
	return filepath.Join(idx.cfg.StateDir, "conversation_index_state.json")
}

func (idx *ConversationIndexer) loadState() {
	path := idx.statePath()
	if path == "" {
		return
	}

	data, err := os.ReadFile(path)
	if err != nil {
		return // no state yet
	}

	var state IndexState
	if err := json.Unmarshal(data, &state); err != nil {
		log.Printf("INDEXER_WARNING | index state at %s is unreadable (%v); re-indexing from scratch", path, err)
		return
	}
	if state.IndexedConversations == nil {
		state.IndexedConversations = map[string]string{}
	}

	idx.mu.Lock()
	idx.state = &state
	idx.mu.Unlock()
}

func (idx *ConversationIndexer) saveState() {
	path := idx.statePath()
	if path == "" {
		return
	}

	idx.mu.Lock()
	data, err := json.MarshalIndent(idx.state, "", "  ")
	idx.mu.Unlock()
	if err != nil {
		log.Printf("INDEXER_ERROR | marshalling index state: %v", err)
		return
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		log.Printf("INDEXER_ERROR | creating %s: %v", filepath.Dir(path), err)
		return
	}
	if err := util.AtomicWriteFile(path, data, 0o600); err != nil {
		log.Printf("INDEXER_ERROR | saving index state: %v", err)
	}
}
