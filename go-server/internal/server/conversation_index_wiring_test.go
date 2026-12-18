// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"hash/fnv"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/memory"
)

// P1-12.
//
// memory.NewBackgroundIndexer had ZERO callers repo-wide — no production site
// and no test. ServerConfig.BackgroundIndexer existed and Server assigned it
// to a field nothing ever read. The consequence was that semantic memory
// contained only facts WriteBackMemory extracted from turns taken while the
// process was up: a conversation from six months ago that had never been
// re-opened was invisible to POST /api/v1/memory/search and to the memory
// context injected into chat.
//
// The tests here seed a chat store with an old conversation, drive the real
// index endpoint, and then ask the real search endpoint for it.

// bagOfWordsEmbedder is a deterministic stand-in for the embedding model.
//
// memory.EmbeddingService exposes NewEmbeddingServiceWithGenerator precisely so
// a test does not need a running Ollama. The vectors are a real, normalised
// bag of words rather than a constant, so a match here is an actual similarity
// measurement and an unrelated query genuinely scores low.
type bagOfWordsEmbedder struct{}

func (bagOfWordsEmbedder) GenerateEmbedding(_ context.Context, _ string, text string) ([]float64, error) {
	const dims = 768 // memory.EmbeddingService rejects any other width
	v := make([]float64, dims)
	for _, word := range strings.Fields(strings.ToLower(text)) {
		word = strings.Trim(word, ".,?!;:\"'()[]")
		if word == "" {
			continue
		}
		h := fnv.New64a()
		h.Write([]byte(word))
		v[h.Sum64()%dims]++
	}
	var mag float64
	for _, x := range v {
		mag += x * x
	}
	if mag > 0 {
		mag = math.Sqrt(mag)
		for i := range v {
			v[i] /= mag
		}
	}
	return v, nil
}

func (bagOfWordsEmbedder) ModelExists(context.Context, string) bool { return true }

// seedConversation writes a conversation straight to the store, the way a
// conversation left on disk by an earlier run of the product looks.
func seedIndexableConversation(t *testing.T, store *chat.ChatStore, id, title string, updated time.Time, deleted bool, turns ...string) {
	t.Helper()

	conv := &chat.Conversation{
		ID:             id,
		UserID:         "test-user",
		Title:          title,
		Model:          "gemma4:e4b",
		Classification: "unclassified",
		CreatedAt:      updated,
		UpdatedAt:      updated,
		MessageCount:   len(turns),
	}
	if deleted {
		d := updated.Add(time.Hour)
		conv.DeletedAt = &d
	}

	msgs := make([]*chat.Message, 0, len(turns))
	for i, text := range turns {
		role := chat.RoleUser
		if i%2 == 1 {
			role = chat.RoleAssistant
		}
		msgs = append(msgs, &chat.Message{
			ID:             id + "-m" + string(rune('a'+i)),
			ConversationID: id,
			Role:           role,
			Content:        chat.MessageContent{Type: "text", Text: text},
			CreatedAt:      updated,
			Status:         chat.StatusDelivered,
		})
	}

	if err := store.SaveConversation(conv, msgs); err != nil {
		t.Fatalf("seeding conversation %s: %v", id, err)
	}
}

// indexRig is a server with a real chat store, a real vector store and a live
// conversation indexer.
type indexRig struct {
	srv     *Server
	store   *chat.ChatStore
	vectors *memory.VectorStore
	indexer *memory.ConversationIndexer
}

func newIndexRig(t *testing.T) *indexRig {
	t.Helper()

	store, err := chat.NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("chat store: %v", err)
	}
	vectors, err := memory.NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("vector store: %v", err)
	}
	embed := memory.NewEmbeddingServiceWithGenerator(bagOfWordsEmbedder{}, memory.DefaultEmbeddingConfig())

	// StartDelay 0 and a long interval: these tests drive RunOnce through the
	// HTTP endpoint rather than waiting on a ticker.
	idx, err := memory.NewConversationIndexer(
		memory.NewChatStoreSource(store), embed, vectors,
		memory.IndexerConfig{
			Enabled:    true,
			Interval:   time.Hour,
			StartDelay: 0,
			BatchSize:  memory.DefaultIndexBatch,
			ChunkChars: memory.DefaultIndexChunkChars,
			StateDir:   t.TempDir(),
		})
	if err != nil {
		t.Fatalf("conversation indexer: %v", err)
	}

	srv := NewServerWithConfig(0, ServerConfig{
		Auth:              NoAuthConfig(),
		ChatService:       chat.NewService(store),
		VectorStore:       vectors,
		EmbeddingService:  embed,
		BackgroundIndexer: idx,
	})
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	return &indexRig{srv: srv, store: store, vectors: vectors, indexer: idx}
}

func (r *indexRig) do(t *testing.T, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rdr *bytes.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshalling %s %s: %v", method, path, err)
		}
		rdr = bytes.NewReader(b)
	} else {
		rdr = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, rdr)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.srv.router.ServeHTTP(rec, req)
	return rec
}

// searchMemory drives POST /api/v1/memory/search — the endpoint the desktop
// memory panel and the chat context injector both use.
func (r *indexRig) searchMemory(t *testing.T, query string, minSim float64) MemorySearchResponse {
	t.Helper()
	rec := r.do(t, http.MethodPost, "/api/v1/memory/search", MemorySearchRequest{
		Query:         query,
		TopK:          20,
		MinSimilarity: minSim,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/memory/search = %d, want 200. body: %s", rec.Code, rec.Body.String())
	}
	var out MemorySearchResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decoding memory search: %v. body: %s", err, rec.Body.String())
	}
	return out
}

func (r *indexRig) indexNow(t *testing.T) MemoryIndexStatusResponse {
	t.Helper()
	rec := r.do(t, http.MethodPost, "/api/v1/memory/index", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/memory/index = %d, want 200. body: %s", rec.Code, rec.Body.String())
	}
	var out MemoryIndexStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decoding index status: %v. body: %s", err, rec.Body.String())
	}
	return out
}

// TestSearchFindsAMessageFromAnOldConversationNeverReopened is P1-12's
// verification, stated verbatim in the ledger.
//
// The conversation is eight months old, was never re-opened in this process,
// and nothing in the chat pipeline ever wrote a memory fact about it. The only
// way its text reaches POST /api/v1/memory/search is the background indexer.
func TestSearchFindsAMessageFromAnOldConversationNeverReopened(t *testing.T) {
	rig := newIndexRig(t)

	old := time.Now().Add(-8 * 30 * 24 * time.Hour)
	seedIndexableConversation(t, rig.store, "conv_old_thermal", "Thermal drone detection", old, false,
		"What backbone did we settle on for the thermal detector",
		"You settled on ConvNeXt-Tiny with an FCOS head for thermal drone detection.",
		"And what mAP did the teacher reach",
		"The teacher reached 77.29 mAP at 50 on Anti-UAV410.")

	// Nothing indexed yet: this is the state the product shipped in.
	if before := rig.searchMemory(t, "thermal drone detection backbone", 0.1); before.TotalResults != 0 {
		t.Fatalf("memory search returned %d results before any indexing pass; the store should be empty", before.TotalResults)
	}

	status := rig.indexNow(t)
	if status.LastPass == nil || status.LastPass.Indexed != 1 {
		t.Fatalf("index pass indexed %v conversations, want 1. status: %+v", status.LastPass, status)
	}

	got := rig.searchMemory(t, "thermal drone detection backbone", 0.1)
	if got.TotalResults == 0 {
		t.Fatalf("memory search found nothing after indexing.\n" +
			"P1-12: memory.NewBackgroundIndexer had zero callers, so conversations already on " +
			"disk were never embedded and only turns taken since process start were searchable.")
	}

	var found bool
	for _, r := range got.Results {
		if r.ConversationID == "conv_old_thermal" && strings.Contains(r.Text, "ConvNeXt-Tiny") {
			found = true
		}
	}
	if !found {
		t.Fatalf("no result carried the old conversation's message text. results: %+v", got.Results)
	}
}

// TestSoftDeletedConversationsAreNotSearchable is the other half.
//
// 1,428 of the 1,555 conversations in this machine's ~/.rigrun/chat are
// soft-deleted. The dead indexer read storage.ConversationStore.List, which
// does not filter DeletedAt, so switching it on as written would have made
// every deleted conversation searchable again.
func TestSoftDeletedConversationsAreNotSearchable(t *testing.T) {
	rig := newIndexRig(t)

	const phrase = "the passphrase for the archive is hunter2 and should not resurface"
	old := time.Now().Add(-200 * 24 * time.Hour)

	seedIndexableConversation(t, rig.store, "conv_deleted", "Deleted by the user", old, true,
		"remember this", phrase)
	seedIndexableConversation(t, rig.store, "conv_kept", "Kept", old, false,
		"unrelated question about sourdough hydration", "Use 75 percent hydration.")

	status := rig.indexNow(t)
	if status.LastPass == nil {
		t.Fatal("no pass result returned")
	}
	if status.LastPass.SoftDeleted != 1 {
		t.Fatalf("pass reported %d soft-deleted conversations skipped, want 1. status: %+v",
			status.LastPass.SoftDeleted, status.LastPass)
	}
	if status.LastPass.Indexed != 1 {
		t.Fatalf("pass indexed %d conversations, want 1 (only the live one)", status.LastPass.Indexed)
	}

	got := rig.searchMemory(t, phrase, 0.01)
	for _, r := range got.Results {
		if r.ConversationID == "conv_deleted" || strings.Contains(r.Text, "hunter2") {
			t.Fatalf("a soft-deleted conversation is semantically searchable: %+v", r)
		}
	}
}

// TestDeletingAConversationPurgesItFromSearch covers the case the pass-level
// filter cannot: a conversation indexed while live and deleted afterwards.
//
// Filtering at scan time alone would leave its vectors in the store forever,
// so the user would delete a conversation and keep finding it.
func TestDeletingAConversationPurgesItFromSearch(t *testing.T) {
	rig := newIndexRig(t)

	old := time.Now().Add(-90 * 24 * time.Hour)
	seedIndexableConversation(t, rig.store, "conv_regret", "Regrettable", old, false,
		"what is the emergency locker combination", "The emergency locker combination is 4417.")

	rig.indexNow(t)
	if got := rig.searchMemory(t, "emergency locker combination", 0.1); got.TotalResults == 0 {
		t.Fatal("the conversation was not searchable before deletion; the rest of this test proves nothing")
	}

	// Delete it the way the product does.
	svc := chat.NewService(rig.store)
	if err := svc.DeleteConversation("test-user", "conv_regret"); err != nil {
		t.Fatalf("deleting the conversation: %v", err)
	}

	status := rig.indexNow(t)
	if status.LastPass == nil || status.LastPass.Purged == 0 {
		t.Fatalf("the pass after deletion purged %v vectors, want at least 1. status: %+v",
			status.LastPass, status)
	}

	got := rig.searchMemory(t, "emergency locker combination", 0.01)
	for _, r := range got.Results {
		if r.ConversationID == "conv_regret" {
			t.Fatalf("a deleted conversation is still semantically searchable: %+v", r)
		}
	}
}

// TestMidConversationMessagesAreSearchable pins the chunking change.
//
// The dead implementation embedded a whole conversation as ONE chunk truncated
// to 4,096 characters, so anything a user said after the opening of a long
// conversation was not searchable at all — and the ledger's verification is
// "search finds a MESSAGE", not "search finds a conversation".
func TestMidConversationMessagesAreSearchable(t *testing.T) {
	rig := newIndexRig(t)

	filler := strings.Repeat("we discussed routine deployment logistics at length. ", 120) // ~6.3k chars
	turns := []string{
		"opening question about nothing in particular",
		filler,
		"one more filler exchange to push the interesting part past the old truncation point",
		filler,
		"where did we put the calibration coefficients for the radiometric sensor",
		"The radiometric calibration coefficients live in configs/radiometric_lut.yaml.",
	}
	seedIndexableConversation(t, rig.store, "conv_long", "Long thread",
		time.Now().Add(-120*24*time.Hour), false, turns...)

	status := rig.indexNow(t)
	if status.LastPass == nil || status.LastPass.Chunks < 2 {
		t.Fatalf("a %d-character conversation produced %v chunks; it must be windowed, not truncated",
			len(strings.Join(turns, "")), status.LastPass)
	}

	got := rig.searchMemory(t, "radiometric calibration coefficients yaml", 0.1)
	var found bool
	for _, r := range got.Results {
		if strings.Contains(r.Text, "radiometric_lut.yaml") {
			found = true
		}
	}
	if !found {
		t.Fatalf("the last message of a long conversation is not searchable; results: %d", got.TotalResults)
	}
}

// TestIndexStatusSaysWhenHistoryIsNotSearchable is the no-silent-failure half.
//
// An empty search result must never be ambiguous between "you never discussed
// that" and "the indexer has never run".
func TestIndexStatusSaysWhenHistoryIsNotSearchable(t *testing.T) {
	rig := newIndexRig(t)

	rec := rig.do(t, http.MethodGet, "/api/v1/memory/index", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/memory/index = %d, want 200. body: %s", rec.Code, rec.Body.String())
	}
	var st MemoryIndexStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decoding status: %v", err)
	}
	if st.Reason == "" {
		t.Fatal("the index has never run and the status endpoint offers no reason; " +
			"that silence is the defect P1-12 describes")
	}
	if st.Source != "chat-store" {
		t.Fatalf("status reports source %q; the server writes conversations to the chat store, "+
			"so indexing anything else would silently index the wrong history", st.Source)
	}

	rig.indexNow(t)

	rec = rig.do(t, http.MethodGet, "/api/v1/memory/index", nil)
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decoding status: %v", err)
	}
	if st.LastRunAt.IsZero() {
		t.Fatal("status still reports no completed pass after one ran")
	}
}

// TestServerWithoutAnIndexerRefusesInsteadOfReturningNothing.
//
// This is the shape of the original defect: every dependency present, the
// indexer absent, and search quietly answering "no results" forever.
func TestServerWithoutAnIndexerRefusesInsteadOfReturningNothing(t *testing.T) {
	srv := NewServerWithConfig(0, ServerConfig{Auth: NoAuthConfig()})
	req := httptest.NewRequest(http.MethodGet, "/api/v1/memory/index", nil)
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("GET /api/v1/memory/index on a server with no indexer = %d, want 503. body: %s",
			rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "searchable") {
		t.Fatalf("the refusal does not say what is broken: %s", rec.Body.String())
	}
}
