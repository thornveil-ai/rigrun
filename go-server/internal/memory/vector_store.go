// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package memory

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/cache"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// SOURCE TYPES

// SourceType identifies the origin of a vector record.
type SourceType string

const (
	// SourceTypeMessage is a single chat message.
	SourceTypeMessage SourceType = "message"
	// SourceTypeConversation is a full conversation summary.
	SourceTypeConversation SourceType = "conversation"
	// SourceTypeMemoryFact is an extracted factual memory.
	SourceTypeMemoryFact SourceType = "memory_fact"
	// SourceTypeChunk is a conversation chunk (multiple messages).
	SourceTypeChunk SourceType = "chunk"
	// SourceTypeResearch is an indexed research report.
	SourceTypeResearch SourceType = "research"
)

// VECTOR RECORD

// VectorRecord represents a single vector entry in the store.
type VectorRecord struct {
	ID             string            `json:"id"`
	SourceType     SourceType        `json:"source_type"`
	SourceID       string            `json:"source_id"`
	ConversationID string            `json:"conversation_id,omitempty"`
	Text           string            `json:"text"`
	Embedding      []float64         `json:"embedding"`
	Classification string            `json:"classification,omitempty"`
	UserID         string            `json:"user_id,omitempty"`
	CreatedAt      time.Time         `json:"created_at"`
	Metadata       map[string]string `json:"metadata,omitempty"`
}

// SEARCH TYPES

// SearchResult represents a vector search result with similarity score.
type SearchResult struct {
	Record     VectorRecord `json:"record"`
	Similarity float64      `json:"similarity"`
	Rank       int          `json:"rank"`
}

// SearchOptions controls the vector search behavior.
type SearchOptions struct {
	TopK                  int        `json:"top_k"`
	MinSimilarity         float64    `json:"min_similarity"`
	FilterSourceType      SourceType `json:"filter_source_type,omitempty"`
	FilterConversationID  string     `json:"filter_conversation_id,omitempty"`
	FilterClassification  string     `json:"filter_classification,omitempty"`
	ExcludeConversationID string     `json:"exclude_conversation_id,omitempty"`

	// A-RAG hierarchical retrieval support (ArXiv 2602.03442)
	KeywordMode bool     `json:"keyword_mode,omitempty"`
	Keywords    []string `json:"keywords,omitempty"`
}

// defaultMinSimilarity is the cosine floor for semantic memory search.
//
// Tuning: question-form queries against statement-form stored facts score
// ~0.55–0.72 with nomic-embed-text (measured: "what motorcycle do I ride…"
// vs a stored fact = 0.67). 0.75 filtered essentially every cross-form match
// (nothing recalled); 0.55 flooded chat context with weak cross-conversation
// snippets. 0.65 (the RAG pipeline's own floor) is the principled middle —
// but there is no single perfect threshold, so operators can override it with
// RIGRUN_MEMORY_MIN_SIMILARITY (clamped to [0,1]) to trade recall vs precision
// for their corpus.
func defaultMinSimilarity() float64 {
	const fallback = 0.65
	v := strings.TrimSpace(os.Getenv("RIGRUN_MEMORY_MIN_SIMILARITY"))
	if v == "" {
		return fallback
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil || f < 0 || f > 1 {
		return fallback
	}
	return f
}

// DefaultSearchOptions returns the default search options.
func DefaultSearchOptions() *SearchOptions {
	return &SearchOptions{
		TopK:          10,
		MinSimilarity: defaultMinSimilarity(),
	}
}

// VECTOR STORE

// VectorStore provides in-memory vector storage with JSON persistence.
type VectorStore struct {
	baseDir string
	mu      sync.RWMutex
	records []*VectorRecord
	idIndex map[string]int
	dirty   bool
}

// NewVectorStore creates a new VectorStore backed by the given directory.
func NewVectorStore(baseDir string) (*VectorStore, error) {
	if err := os.MkdirAll(baseDir, 0700); err != nil {
		return nil, fmt.Errorf("failed to create vector store directory: %w", err)
	}

	vs := &VectorStore{
		baseDir: baseDir,
		records: make([]*VectorRecord, 0),
		idIndex: make(map[string]int),
	}

	if err := vs.load(); err != nil {
		// If the file doesn't exist, that's fine - start fresh
		if !os.IsNotExist(err) {
			return nil, fmt.Errorf("failed to load vector store: %w", err)
		}
	}

	return vs, nil
}

// Insert adds a new vector record to the store.
func (vs *VectorStore) Insert(record *VectorRecord) error {
	vs.mu.Lock()
	defer vs.mu.Unlock()

	if record.ID == "" {
		id, err := generateVectorID()
		if err != nil {
			return err
		}
		record.ID = id
	}

	// Check for duplicate ID
	if _, exists := vs.idIndex[record.ID]; exists {
		return fmt.Errorf("duplicate vector ID: %s", record.ID)
	}

	if record.CreatedAt.IsZero() {
		record.CreatedAt = time.Now()
	}

	vs.idIndex[record.ID] = len(vs.records)
	vs.records = append(vs.records, record)
	vs.dirty = true
	return nil
}

// Search performs a brute-force cosine similarity search.
//
// TODO(perf): For collections exceeding ~1000 records the O(n) linear scan
// becomes a bottleneck. Integrate an Approximate Nearest Neighbor (ANN) index
// (e.g., HNSW via github.com/viterin/vek or an external vector DB) to bring
// search down to O(log n). The current implementation is acceptable for the
// typical in-process memory store size but should not be used for large-scale
// deployments without ANN indexing.
func (vs *VectorStore) Search(queryEmbedding []float64, opts *SearchOptions) ([]SearchResult, error) {
	if opts == nil {
		opts = DefaultSearchOptions()
	}

	vs.mu.RLock()
	defer vs.mu.RUnlock()

	// Early-exit optimization: for large collections, maintain a bounded
	// min-heap of TopK results and skip records that cannot beat the current
	// worst result. This avoids accumulating and sorting all matching records.
	topK := opts.TopK
	if topK <= 0 {
		topK = 10 // sensible default to avoid unbounded accumulation
	}

	var results []SearchResult
	worstInResults := opts.MinSimilarity // threshold starts at MinSimilarity

	for _, record := range vs.records {
		// Apply filters
		if opts.FilterSourceType != "" && record.SourceType != opts.FilterSourceType {
			continue
		}
		if opts.FilterConversationID != "" && record.ConversationID != opts.FilterConversationID {
			continue
		}
		if opts.ExcludeConversationID != "" && record.ConversationID == opts.ExcludeConversationID {
			continue
		}
		if opts.FilterClassification != "" {
			if !classificationAllowed(record.Classification, opts.FilterClassification) {
				continue
			}
		}

		// A-RAG keyword mode: match by text content instead of embedding similarity
		if opts.KeywordMode && len(opts.Keywords) > 0 {
			textLower := strings.ToLower(record.Text)
			matched := 0
			for _, kw := range opts.Keywords {
				if strings.Contains(textLower, strings.ToLower(kw)) {
					matched++
				}
			}
			if matched == 0 {
				continue
			}
			similarity := float64(matched) / float64(len(opts.Keywords))
			results = append(results, SearchResult{
				Record:     *record,
				Similarity: similarity,
			})
			continue
		}

		// Skip records with mismatched dimensions (can happen after embedding model fallback)
		if len(queryEmbedding) != len(record.Embedding) {
			continue
		}
		similarity := cache.CosineSimilarity(queryEmbedding, record.Embedding)
		if similarity < worstInResults {
			continue
		}

		results = append(results, SearchResult{
			Record:     *record,
			Similarity: similarity,
		})

		// When we have collected more than TopK results, trim to TopK and
		// raise the floor so subsequent records are skipped faster.
		if len(results) > topK*2 {
			sort.Slice(results, func(i, j int) bool {
				return results[i].Similarity > results[j].Similarity
			})
			results = results[:topK]
			worstInResults = results[topK-1].Similarity
		}
	}

	// Final sort by similarity descending
	sort.Slice(results, func(i, j int) bool {
		return results[i].Similarity > results[j].Similarity
	})

	// Limit to TopK
	if opts.TopK > 0 && len(results) > opts.TopK {
		results = results[:opts.TopK]
	}

	// Assign ranks
	for i := range results {
		results[i].Rank = i + 1
	}

	return results, nil
}

// GetBySourceID retrieves a record by its SourceID with classification filtering.
// Used by A-RAG chunk_read for direct record access (ArXiv 2602.03442).
func (vs *VectorStore) GetBySourceID(sourceID string, classification string) (*VectorRecord, error) {
	vs.mu.RLock()
	defer vs.mu.RUnlock()

	for _, record := range vs.records {
		if record.SourceID == sourceID {
			if classification != "" && !classificationAllowed(record.Classification, classification) {
				return nil, fmt.Errorf("classification mismatch: record is %s, request is %s",
					record.Classification, classification)
			}
			return record, nil
		}
	}
	return nil, nil
}

// Delete removes a vector record by ID using O(1) swap-with-last removal.
func (vs *VectorStore) Delete(id string) error {
	vs.mu.Lock()
	defer vs.mu.Unlock()

	idx, exists := vs.idIndex[id]
	if !exists {
		return fmt.Errorf("vector record not found: %s", id)
	}

	lastIdx := len(vs.records) - 1

	if idx != lastIdx {
		// Swap with last element
		vs.records[idx] = vs.records[lastIdx]
		vs.idIndex[vs.records[idx].ID] = idx
	}

	// Remove last element
	vs.records = vs.records[:lastIdx]
	delete(vs.idIndex, id)
	vs.dirty = true
	return nil
}

// DeleteBySource removes all records matching the given source type and source ID.
// Returns the number of records deleted.
//
// Narrower than DeleteByConversation on purpose: re-indexing a conversation
// replaces its conversation vectors and must NOT take the memory facts
// extracted from it with them.
func (vs *VectorStore) DeleteBySource(sourceType SourceType, sourceID string) (int, error) {
	vs.mu.Lock()
	defer vs.mu.Unlock()

	return vs.deleteWhereLocked(func(r *VectorRecord) bool {
		return r.SourceType == sourceType && r.SourceID == sourceID
	}), nil
}

// DeleteByConversation removes EVERY record derived from one conversation,
// whatever source type it was stored under. Returns the number deleted.
//
// P1-13: deleting a conversation used to leave its extracted memories behind.
// The conversation indexer purged SourceTypeConversation vectors on its next
// pass, but the facts mined from the same messages -- SourceTypeMemoryFact,
// written by WriteBackMemory on every assistant turn -- were keyed to the
// conversation and nothing ever removed them. They stayed semantically
// searchable and kept surfacing in the context of later chats, which is
// precisely what a user deleting a conversation is asking not to happen.
//
// It matches on ConversationID rather than SourceID because that is the field
// every writer sets to the conversation: the indexer, the fact extractor and
// the heuristic write-back path all populate it. A record with no
// ConversationID belongs to no conversation and is never touched.
func (vs *VectorStore) DeleteByConversation(conversationID string) (int, error) {
	if conversationID == "" {
		// Every record with no conversation would match. Refuse rather than
		// empty the store.
		return 0, fmt.Errorf("DeleteByConversation requires a conversation ID")
	}

	vs.mu.Lock()
	defer vs.mu.Unlock()

	return vs.deleteWhereLocked(func(r *VectorRecord) bool {
		return r.ConversationID == conversationID
	}), nil
}

// deleteWhereLocked removes every record the predicate selects and returns how
// many went. Caller holds vs.mu.
func (vs *VectorStore) deleteWhereLocked(match func(*VectorRecord) bool) int {
	// Collect IDs first: the swap-with-last removal below reorders the slice,
	// so it cannot be driven by a range over that same slice.
	var toDelete []string
	for _, record := range vs.records {
		if match(record) {
			toDelete = append(toDelete, record.ID)
		}
	}

	for _, id := range toDelete {
		idx, ok := vs.idIndex[id]
		if !ok {
			continue
		}
		lastIdx := len(vs.records) - 1

		if idx != lastIdx {
			// Swap with last element
			vs.records[idx] = vs.records[lastIdx]
			vs.idIndex[vs.records[idx].ID] = idx
		}

		vs.records = vs.records[:lastIdx]
		delete(vs.idIndex, id)
	}

	if len(toDelete) > 0 {
		vs.dirty = true
	}
	return len(toDelete)
}

// Flush writes the current state to disk if dirty.
func (vs *VectorStore) Flush() error {
	vs.mu.Lock()
	defer vs.mu.Unlock()

	if !vs.dirty {
		return nil
	}

	data, err := json.Marshal(vs.records)
	if err != nil {
		return fmt.Errorf("failed to marshal vector records: %w", err)
	}

	filePath := filepath.Join(vs.baseDir, "vectors.json")
	if err := util.AtomicWriteFile(filePath, data, 0600); err != nil {
		return fmt.Errorf("failed to write vector store: %w", err)
	}

	vs.dirty = false
	return nil
}

// Len returns the number of records in the store.
func (vs *VectorStore) Len() int {
	vs.mu.RLock()
	defer vs.mu.RUnlock()
	return len(vs.records)
}

// List returns a paginated slice of records sorted by creation time (newest first).
// offset is the number of records to skip, limit is the max to return.
// Also returns the total record count for pagination headers.
func (vs *VectorStore) List(offset, limit int, classificationFilter string) ([]VectorRecord, int) {
	return vs.ListFiltered(offset, limit, classificationFilter, nil)
}

// ListFiltered is List with an additional source-type restriction.
//
// P0-1040. GET /v1/memory had no way to ask for one KIND of record, so the
// desktop's "Extracted Facts" panel listed the WHOLE store: the conversation
// indexer's SourceTypeConversation rows are fixed-character slices of the raw
// transcript (see ConversationIndexer.indexConversation), and those slices
// carry whatever the assistant emitted -- artifact markup, a security nonce,
// a token cut in half at the chunk boundary. The panel then labelled all of it
// "N facts extracted from your conversations".
//
// The chunks are search infrastructure. They were never facts about the user
// and they should never have been in that list. A caller that wants the facts
// asks for SourceTypeMemoryFact; a nil/empty sourceTypes keeps the previous
// behaviour exactly, so no existing caller changes.
func (vs *VectorStore) ListFiltered(offset, limit int, classificationFilter string, sourceTypes []SourceType) ([]VectorRecord, int) {
	vs.mu.RLock()
	defer vs.mu.RUnlock()

	var wanted map[SourceType]bool
	if len(sourceTypes) > 0 {
		wanted = make(map[SourceType]bool, len(sourceTypes))
		for _, st := range sourceTypes {
			wanted[st] = true
		}
	}

	// Filter by classification if specified.
	var filtered []*VectorRecord
	for _, r := range vs.records {
		if wanted != nil && !wanted[r.SourceType] {
			continue
		}
		if classificationFilter != "" {
			if !classificationAllowed(r.Classification, classificationFilter) {
				continue
			}
		}
		filtered = append(filtered, r)
	}

	// Sort by CreatedAt descending (newest first).
	sort.Slice(filtered, func(i, j int) bool {
		return filtered[i].CreatedAt.After(filtered[j].CreatedAt)
	})

	total := len(filtered)
	if offset >= total {
		return nil, total
	}
	end := offset + limit
	if end > total {
		end = total
	}

	out := make([]VectorRecord, end-offset)
	for i, r := range filtered[offset:end] {
		out[i] = *r
	}
	return out, total
}

// PRIVATE HELPERS

// load reads the vector store from disk and rebuilds the ID index.
func (vs *VectorStore) load() error {
	filePath := filepath.Join(vs.baseDir, "vectors.json")

	data, err := os.ReadFile(filePath)
	if err != nil {
		return err
	}

	var records []*VectorRecord
	if err := json.Unmarshal(data, &records); err != nil {
		return fmt.Errorf("failed to unmarshal vector records: %w", err)
	}

	vs.records = records
	vs.idIndex = make(map[string]int, len(records))
	for i, record := range records {
		vs.idIndex[record.ID] = i
	}

	return nil
}

// generateVectorID creates a unique vector record ID.
//
// P0-260. The fallback this replaced substituted time.Now().UnixNano(). That is
// not a nanosecond clock on Windows, the platform this product ships on:
// measured on the development box the wall clock advances in 0.500 ms steps,
// and 200,000 consecutive UnixNano() calls returned FIVE distinct values. So
// the fallback was a COLLISION generator as well as a predictable one.
//
// Insert refuses a duplicate ID outright ("duplicate vector ID: %s"), so under
// the old fallback a memory store whose entropy had failed would have accepted
// exactly one record per 0.5 ms and rejected every other insert with an error
// that named the wrong cause.
func generateVectorID() (string, error) {
	b := make([]byte, 12)
	if _, err := randRead(b); err != nil {
		return "", fmt.Errorf("cannot mint a vector id: the system entropy source failed: %w", err)
	}
	return "vec_" + hex.EncodeToString(b), nil
}
// randRead is crypto/rand.Read behind a seam, so the entropy-failure branch
// above is REACHABLE from a test rather than only assertable by reading the
// source. Unexported and never reassigned outside _test.go.
var randRead = rand.Read

// classificationAllowed checks whether a record's classification level is at or
// below the maximum allowed level.
func classificationAllowed(recordClass, maxClass string) bool {
	levels := map[string]int{
		"":             0,
		"unclassified": 0,
		"cui":          1,
		"confidential": 2,
		"secret":       3,
		"top_secret":   4,
	}

	// FINISH.md P3-88. Both sides are normalised HERE, at the single
	// chokepoint every classification comparison passes through, rather than
	// at any one caller. The map is lowercase-keyed, so an unnormalised
	// "UNCLASSIFIED" missed it and this returned false -- and the failure is
	// silent in both directions: an unnormalised CEILING filtered out every
	// record (the /memory/search bug), and an unnormalised RECORD would hide
	// that record from every reader. Fixing only the caller that was known to
	// be wrong would have left the record side one bad ingest away from the
	// same outcome.
	//
	// Genuinely unknown values still deny. This normalises spelling, it does
	// not widen what is accepted.
	recordLevel, ok1 := levels[strings.ToLower(strings.TrimSpace(recordClass))]
	maxLevel, ok2 := levels[strings.ToLower(strings.TrimSpace(maxClass))]
	if !ok1 || !ok2 {
		return false
	}

	return recordLevel <= maxLevel
}
