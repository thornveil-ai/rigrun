// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package memory

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// P1-12 at the package level. The end-to-end proof lives in internal/server,
// where an old conversation is indexed and then found through the real search
// endpoint; these cover the pieces that end-to-end test cannot isolate.

// fakeSource is a ConversationSource backed by a slice.
type fakeSource struct {
	convs       []SourceConversation
	softDeleted int
	err         error
	scans       int64
}

func (f *fakeSource) Name() string { return "fake" }

func (f *fakeSource) Scan(fn func(SourceConversation) error) (SourceStats, error) {
	atomic.AddInt64(&f.scans, 1)
	stats := SourceStats{
		Total:       len(f.convs) + f.softDeleted,
		Live:        len(f.convs),
		SoftDeleted: f.softDeleted,
	}
	if f.err != nil {
		return stats, f.err
	}
	for _, c := range f.convs {
		if err := fn(c); err != nil {
			return stats, err
		}
	}
	return stats, nil
}

// constEmbedder returns a fixed-width vector; content does not matter for the
// bookkeeping these tests check.
type constEmbedder struct {
	calls int64
	fail  error
}

func (c *constEmbedder) GenerateEmbedding(context.Context, string, string) ([]float64, error) {
	atomic.AddInt64(&c.calls, 1)
	if c.fail != nil {
		return nil, c.fail
	}
	v := make([]float64, 768)
	v[0] = 1
	return v, nil
}

func (c *constEmbedder) ModelExists(context.Context, string) bool { return true }

func newTestIndexer(t *testing.T, src ConversationSource, gen EmbeddingGenerator) (*ConversationIndexer, *VectorStore) {
	t.Helper()
	vs, err := NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("vector store: %v", err)
	}
	idx, err := NewConversationIndexer(src,
		NewEmbeddingServiceWithGenerator(gen, DefaultEmbeddingConfig()),
		vs,
		IndexerConfig{Enabled: true, Interval: time.Hour, BatchSize: 100, ChunkChars: 500, StateDir: t.TempDir()})
	if err != nil {
		t.Fatalf("indexer: %v", err)
	}
	return idx, vs
}

func conv(id string, updated time.Time, texts ...string) SourceConversation {
	c := SourceConversation{ID: id, UserID: "u", Title: "t-" + id, UpdatedAt: updated}
	for i, txt := range texts {
		role := "user"
		if i%2 == 1 {
			role = "assistant"
		}
		c.Messages = append(c.Messages, SourceMessage{ID: id + "-" + string(rune('a'+i)), Role: role, Text: txt})
	}
	return c
}

// TestConstructorRefusesRatherThanReturningAnInertObject.
//
// The whole reason P1-12 existed is that a subsystem can be present and inert
// without anybody noticing.
func TestConstructorRefusesRatherThanReturningAnInertObject(t *testing.T) {
	vs, err := NewVectorStore(t.TempDir())
	if err != nil {
		t.Fatalf("vector store: %v", err)
	}
	embed := NewEmbeddingServiceWithGenerator(&constEmbedder{}, DefaultEmbeddingConfig())

	for _, tc := range []struct {
		name  string
		src   ConversationSource
		embed *EmbeddingService
		vs    *VectorStore
	}{
		{"no source", nil, embed, vs},
		{"no embedder", &fakeSource{}, nil, vs},
		{"no vector store", &fakeSource{}, embed, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := NewConversationIndexer(tc.src, tc.embed, tc.vs, IndexerConfig{Enabled: true})
			if err == nil {
				t.Fatalf("constructor accepted a missing dependency and returned %v", got)
			}
			if !errors.Is(err, ErrIndexerNotConfigured) {
				t.Fatalf("error = %v, want ErrIndexerNotConfigured", err)
			}
		})
	}
}

func TestUnchangedConversationsAreNotReEmbedded(t *testing.T) {
	src := &fakeSource{convs: []SourceConversation{
		conv("a", time.Now().Add(-time.Hour), "question one", "answer one"),
		conv("b", time.Now().Add(-2*time.Hour), "question two", "answer two"),
	}}
	gen := &constEmbedder{}
	idx, _ := newTestIndexer(t, src, gen)

	first, err := idx.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("first pass: %v", err)
	}
	if first.Indexed != 2 {
		t.Fatalf("first pass indexed %d, want 2", first.Indexed)
	}
	afterFirst := atomic.LoadInt64(&gen.calls)

	second, err := idx.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("second pass: %v", err)
	}
	if second.Indexed != 0 || second.Unchanged != 2 {
		t.Fatalf("second pass indexed=%d unchanged=%d, want 0/2", second.Indexed, second.Unchanged)
	}
	if got := atomic.LoadInt64(&gen.calls); got != afterFirst {
		t.Fatalf("the second pass made %d more embedding calls; unchanged conversations must not be re-embedded",
			got-afterFirst)
	}
}

// TestEditingTheLastMessageReIndexes is the fingerprint fix.
//
// The dead implementation compared only the LAST MESSAGE ID. Editing a message
// keeps its id, so an edit left stale text in semantic search forever.
func TestEditingTheLastMessageReIndexes(t *testing.T) {
	updated := time.Now().Add(-time.Hour)
	src := &fakeSource{convs: []SourceConversation{conv("a", updated, "q", "the original answer")}}
	idx, _ := newTestIndexer(t, src, &constEmbedder{})

	if _, err := idx.RunOnce(context.Background()); err != nil {
		t.Fatalf("first pass: %v", err)
	}

	// Same message id, different text — exactly what an edit produces.
	src.convs[0].Messages[1].Text = "a completely different answer"

	second, err := idx.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("second pass: %v", err)
	}
	if second.Indexed != 1 {
		t.Fatalf("an edited message did not trigger re-indexing: indexed=%d unchanged=%d",
			second.Indexed, second.Unchanged)
	}
}

func TestBatchSizeCapsAPassAndReportsTheRemainder(t *testing.T) {
	var convs []SourceConversation
	for i := 0; i < 5; i++ {
		convs = append(convs, conv(string(rune('a'+i)), time.Now().Add(-time.Duration(i)*time.Hour), "q", "a"))
	}
	src := &fakeSource{convs: convs}

	vs, _ := NewVectorStore(t.TempDir())
	idx, err := NewConversationIndexer(src,
		NewEmbeddingServiceWithGenerator(&constEmbedder{}, DefaultEmbeddingConfig()), vs,
		IndexerConfig{Enabled: true, Interval: time.Hour, BatchSize: 2, ChunkChars: 500})
	if err != nil {
		t.Fatalf("indexer: %v", err)
	}

	first, _ := idx.RunOnce(context.Background())
	if first.Indexed != 2 || first.Remaining != 3 {
		t.Fatalf("pass 1 indexed=%d remaining=%d, want 2/3", first.Indexed, first.Remaining)
	}
	if st := idx.Status(); !strings.Contains(st.Reason, "waiting") {
		t.Fatalf("status does not mention the backlog: %q", st.Reason)
	}

	second, _ := idx.RunOnce(context.Background())
	if second.Indexed != 2 || second.Remaining != 1 {
		t.Fatalf("pass 2 indexed=%d remaining=%d, want 2/1", second.Indexed, second.Remaining)
	}

	third, _ := idx.RunOnce(context.Background())
	if third.Indexed != 1 || third.Remaining != 0 {
		t.Fatalf("pass 3 indexed=%d remaining=%d, want 1/0", third.Indexed, third.Remaining)
	}
}

func TestAFailingEmbedderIsReportedNotSwallowed(t *testing.T) {
	src := &fakeSource{convs: []SourceConversation{conv("a", time.Now(), "q", "a")}}
	idx, _ := newTestIndexer(t, src, &constEmbedder{fail: errors.New("model not found")})

	if _, err := idx.RunOnce(context.Background()); err == nil {
		t.Fatal("a pass in which every embedding failed reported success")
	}
	st := idx.Status()
	if st.LastError == "" || !strings.Contains(st.LastError, "model not found") {
		t.Fatalf("status does not carry the embedding failure: %+v", st)
	}
}

func TestSourceFailureAbortsThePass(t *testing.T) {
	boom := errors.New("all files failed to decode")
	src := &fakeSource{err: boom}
	idx, _ := newTestIndexer(t, src, &constEmbedder{})

	if _, err := idx.RunOnce(context.Background()); !errors.Is(err, boom) {
		t.Fatalf("error = %v, want the source error; a store that cannot be read must not "+
			"look like a store with nothing in it", err)
	}
}

func TestStatePersistsAcrossRestart(t *testing.T) {
	stateDir := t.TempDir()
	src := &fakeSource{convs: []SourceConversation{conv("a", time.Now(), "q", "a")}}
	vsDir := t.TempDir()

	build := func() *ConversationIndexer {
		vs, err := NewVectorStore(vsDir)
		if err != nil {
			t.Fatalf("vector store: %v", err)
		}
		idx, err := NewConversationIndexer(src,
			NewEmbeddingServiceWithGenerator(&constEmbedder{}, DefaultEmbeddingConfig()), vs,
			IndexerConfig{Enabled: true, Interval: time.Hour, BatchSize: 10, ChunkChars: 500, StateDir: stateDir})
		if err != nil {
			t.Fatalf("indexer: %v", err)
		}
		return idx
	}

	if r, _ := build().RunOnce(context.Background()); r.Indexed != 1 {
		t.Fatalf("first process indexed %d, want 1", r.Indexed)
	}
	if r, _ := build().RunOnce(context.Background()); r.Unchanged != 1 {
		t.Fatalf("a fresh process re-embedded an unchanged conversation: %+v; "+
			"restarting the server must not re-embed the entire history", r)
	}
}

func TestStopIsSafeWithoutStart(t *testing.T) {
	idx, _ := newTestIndexer(t, &fakeSource{}, &constEmbedder{})
	idx.Stop()
	idx.Stop() // idempotent
}

func TestChunkingWindowsLongConversations(t *testing.T) {
	long := strings.Repeat("x", 5000)
	c := conv("a", time.Now(), "short question", long, "another question", "another answer")

	chunks := chunkConversation(c, 1200)
	if len(chunks) < 5 {
		t.Fatalf("a %d-character conversation produced %d chunks at a 1200-char window", 5000, len(chunks))
	}

	// Nothing may be silently dropped: the tail must survive.
	joined := strings.Join(chunks, "")
	if !strings.Contains(joined, "another answer") {
		t.Fatal("the last message did not survive chunking; the old implementation truncated at 4096 chars")
	}
	for i, ch := range chunks {
		if len(ch) > 1200+len("Conversation: t-a\n")+16 {
			t.Fatalf("chunk %d is %d characters, well over the window", i, len(ch))
		}
	}
}

func TestChunksCarryTheConversationTitle(t *testing.T) {
	c := conv("a", time.Now(), strings.Repeat("alpha ", 300), strings.Repeat("beta ", 300))
	chunks := chunkConversation(c, 600)
	if len(chunks) < 2 {
		t.Fatalf("expected several chunks, got %d", len(chunks))
	}
	for i, ch := range chunks {
		if !strings.HasPrefix(ch, "Conversation: t-a") {
			t.Fatalf("chunk %d does not carry the title, so a mid-conversation chunk loses its subject: %.60q", i, ch)
		}
	}
}

func TestIndexerConfigFromEnvDefaults(t *testing.T) {
	for _, k := range []string{EnvIndexEnabled, EnvIndexInterval, EnvIndexDelay, EnvIndexBatch, EnvIndexChunkChars} {
		t.Setenv(k, "")
	}
	cfg := IndexerConfigFromEnv("/tmp/state")
	if !cfg.Enabled {
		t.Error("indexing is off by default; history should become searchable with no configuration")
	}
	if cfg.Interval != DefaultIndexInterval || cfg.StartDelay != DefaultIndexDelay ||
		cfg.BatchSize != DefaultIndexBatch || cfg.ChunkChars != DefaultIndexChunkChars {
		t.Errorf("defaults drifted: %+v", cfg)
	}
}

func TestIndexerConfigFromEnvOverrides(t *testing.T) {
	t.Setenv(EnvIndexEnabled, "off")
	t.Setenv(EnvIndexInterval, "90s")
	t.Setenv(EnvIndexBatch, "7")
	t.Setenv(EnvIndexChunkChars, "800")

	cfg := IndexerConfigFromEnv("")
	if cfg.Enabled {
		t.Errorf("%s=off did not disable indexing", EnvIndexEnabled)
	}
	if cfg.Interval != 90*time.Second || cfg.BatchSize != 7 || cfg.ChunkChars != 800 {
		t.Errorf("overrides not applied: %+v", cfg)
	}
}

func TestDisabledIndexerSaysSo(t *testing.T) {
	vs, _ := NewVectorStore(t.TempDir())
	idx, err := NewConversationIndexer(&fakeSource{},
		NewEmbeddingServiceWithGenerator(&constEmbedder{}, DefaultEmbeddingConfig()), vs,
		IndexerConfig{Enabled: false})
	if err != nil {
		t.Fatalf("indexer: %v", err)
	}

	idx.Start()
	st := idx.Status()
	if st.Running {
		t.Fatal("a disabled indexer reports itself running")
	}
	if !strings.Contains(st.Reason, EnvIndexEnabled) {
		t.Fatalf("a disabled indexer does not say why: %q", st.Reason)
	}
}
