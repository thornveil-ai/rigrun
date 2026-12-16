// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bytes"
	"encoding/json"
	"hash/fnv"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// P1-20.
//
// SetEmbeddingFunc had one production caller — main.go, the TUI. The HTTP
// server took cache.Default() and nothing ever installed an embedding function
// on it, so both semantic branches in CacheManager (the one in Lookup and the
// one in Store) were guarded by a nil that was never non-nil. The semantic
// cache on the server could not hit, could not even be written to, and
// GET /cache/stats reported `"enabled": true` the whole time.
//
// Every assertion below goes through POST /v1/chat/completions on a real
// socket. Revert the wiring in NewServer and the repeat question reaches the
// backend a second time.

// wordEmbedServer is a stand-in for the embedding host, speaking Ollama's
// /api/embeddings shape.
//
// It computes a real, normalised bag-of-words vector rather than returning a
// constant, so cosine similarity between two queries is an actual measurement
// of how much they share. That matters: a stub that returns the same vector
// for every input would make the cache "hit" no matter what the code did, and
// would prove nothing. Here a repeat question hits because it genuinely scores
// above the threshold, and an unrelated question genuinely does not.
func wordEmbedServer(t *testing.T) (*httptest.Server, *int64) {
	t.Helper()
	var calls int64

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/embeddings", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(&calls, 1)
		var req struct {
			Model  string `json:"model"`
			Prompt string `json:"prompt"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string][]float64{"embedding": bagOfWords(req.Prompt)})
	})

	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return ts, &calls
}

// bagOfWords projects text onto 128 dimensions by word and L2-normalises.
func bagOfWords(text string) []float64 {
	const dims = 128
	v := make([]float64, dims)
	for _, word := range strings.Fields(strings.ToLower(text)) {
		word = strings.Trim(word, ".,?!;:\"'")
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
	return v
}

// countingChatBackend serves Ollama-shaped chat and counts how many times the
// model was actually asked to generate.
func countingChatBackend(t *testing.T, reply string) (*httptest.Server, *int64) {
	t.Helper()
	var calls int64

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tags", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(llm.ListModelsResponse{
			Models: []llm.ModelInfo{{Name: "gemma4:e4b", Size: 4_000_000_000}},
		})
	})
	mux.HandleFunc("POST /api/chat", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(&calls, 1)
		w.Header().Set("Content-Type", "application/x-ndjson")
		line, _ := json.Marshal(map[string]interface{}{
			"model":   "gemma4:e4b",
			"message": map[string]string{"role": "assistant", "content": reply},
			"done":    false,
		})
		w.Write(append(line, '\n'))
		final, _ := json.Marshal(map[string]interface{}{
			"model":             "gemma4:e4b",
			"message":           map[string]string{"role": "assistant", "content": ""},
			"done":              true,
			"done_reason":       "stop",
			"prompt_eval_count": 10,
			"eval_count":        4,
		})
		w.Write(append(final, '\n'))
	})

	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return ts, &calls
}

// chatOnce posts a non-streaming completion and returns the model field and
// the assistant text.
func chatOnce(t *testing.T, baseURL, content string) (string, string) {
	t.Helper()
	resp := postChat(t, baseURL, "gemma4:e4b", content)
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /v1/chat/completions = %d, want 200. body: %s", resp.StatusCode, body)
	}
	var out ChatCompletionResponse
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decoding the completion: %v. body: %s", err, body)
	}
	if len(out.Choices) == 0 {
		t.Fatalf("completion had no choices. body: %s", body)
	}
	return out.Model, out.Choices[0].Message.Content
}

// cacheStats drives GET /cache/stats through the server's real router,
// including its adminScope gate, and decodes the JSON a client receives.
//
// Recorder rather than a socket because the route requires an admin scope and
// the claim is easiest to attach on the request. It is still the registered
// route and the registered handler.
func cacheStats(t *testing.T, srv *Server) CacheStatsResponse {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/cache/stats", nil)
	req = req.WithContext(httputil.WithClaims(req.Context(), &auth.RigRunClaims{
		Role:  "admin",
		Perms: []string{"admin"},
	}))
	rec := httptest.NewRecorder()
	srv.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("GET /cache/stats = %d, want 200. body: %s", rec.Code, rec.Body.String())
	}
	var out CacheStatsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decoding /cache/stats: %v. body: %s", err, rec.Body.String())
	}
	return out
}

// newSemanticCacheServer builds a server whose cache embedder points at the
// given host. The env is set BEFORE NewServer because that is where the
// wiring under test happens.
func newSemanticCacheServer(t *testing.T, embedURL, chatURL string) *Server {
	t.Helper()
	t.Setenv("RIGRUN_CACHE_EMBED_URL", embedURL)
	t.Setenv("RIGRUN_CACHE_EMBED_MODEL", "test-embed")

	srv := NewServer(0)
	srv.mu.Lock()
	srv.backend = backend.WrapOllamaClient(llm.NewClientWithConfig(&llm.ClientConfig{
		BaseURL:      chatURL,
		DefaultModel: "gemma4:e4b",
	}))
	srv.mu.Unlock()
	srv.WithAuth(NoAuthConfig())
	return srv
}

// TestRepeatQuestionHitsTheSemanticCacheOnTheServerPath is P1-20's verification.
//
// Two DIFFERENT strings: an exact-cache hit is impossible by construction, so
// the only way the second request can be served without touching the backend
// is through the semantic cache, which is the half that had no embedder.
func TestRepeatQuestionHitsTheSemanticCacheOnTheServerPath(t *testing.T) {
	embed, embedCalls := wordEmbedServer(t)
	chat, chatCalls := countingChatBackend(t, "Rotate it with rigrun-serve --rotate-audit-key.")

	srv := newSemanticCacheServer(t, embed.URL, chat.URL)
	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	const first = "How do I rotate the audit HMAC key on the RigRun server"
	const repeat = "How do I rotate the audit HMAC key on the RigRun server please"
	if first == repeat {
		t.Fatal("the two queries must differ, or this test proves only that the exact cache works")
	}

	// Before anything, the wiring must claim to be live. If this is false the
	// rest of the test is measuring a cache that was never asked to work.
	if st := cacheStats(t, srv).Semantic; !st.Active {
		t.Fatalf("semantic caching is not active before any request: reason=%q provider=%q.\n"+
			"P1-20: the server's CacheManager never had an embedding function installed, so this "+
			"is exactly the state the item describes.", st.Reason, st.Provider)
	}

	model, answer := chatOnce(t, ts.URL, first)
	if model == "cache" {
		t.Fatalf("the FIRST question was served from cache; the cache was seeded by something other than this test")
	}
	if n := atomic.LoadInt64(chatCalls); n != 1 {
		t.Fatalf("backend generations after the first question = %d, want 1", n)
	}

	model2, answer2 := chatOnce(t, ts.URL, repeat)

	if n := atomic.LoadInt64(chatCalls); n != 1 {
		t.Fatalf("the repeat question reached the model: backend generations = %d, want 1.\n"+
			"The semantic cache did not serve it. P1-20: nothing calls SetEmbeddingFunc on the "+
			"server's cache manager, so CacheManager.Store never wrote an embedding and "+
			"CacheManager.Lookup never consulted one.", n)
	}
	if model2 != "cache" {
		t.Fatalf("repeat question answered by model=%q, want %q", model2, "cache")
	}
	if answer2 != answer {
		t.Fatalf("cached answer = %q, want the first answer %q", answer2, answer)
	}

	stats := cacheStats(t, srv)
	if stats.SemanticHits != 1 {
		t.Fatalf("/cache/stats semantic_hits = %d, want 1 (exact_hits=%d misses=%d)",
			stats.SemanticHits, stats.ExactHits, stats.Misses)
	}
	if stats.SemanticEntries == 0 {
		t.Fatalf("/cache/stats semantic_entries = 0: Store never wrote an embedding")
	}
	if !stats.Semantic.Active {
		t.Fatalf("/cache/stats reports semantic inactive after a semantic hit: %+v", stats.Semantic)
	}
	if got := atomic.LoadInt64(embedCalls); got < 3 {
		t.Fatalf("the embedder was called %d times; a lookup+store for the first question and a "+
			"lookup for the repeat is at least 3. The cache is not consulting the embedder.", got)
	}
}

// TestUnrelatedQuestionDoesNotHitTheSemanticCache guards the assertion above
// from the obvious way to fake it.
//
// If the threshold were rigged, or the stub returned a constant vector, every
// second question would "hit" and the test above would pass while the feature
// was useless. This is the control.
func TestUnrelatedQuestionDoesNotHitTheSemanticCache(t *testing.T) {
	embed, _ := wordEmbedServer(t)
	chat, chatCalls := countingChatBackend(t, "an answer")

	srv := newSemanticCacheServer(t, embed.URL, chat.URL)
	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	chatOnce(t, ts.URL, "How do I rotate the audit HMAC key on the RigRun server")
	model, _ := chatOnce(t, ts.URL, "What temperature should I bake sourdough at")

	if model == "cache" {
		t.Fatal("an unrelated question was served from the semantic cache; the similarity " +
			"threshold is not being applied")
	}
	if n := atomic.LoadInt64(chatCalls); n != 2 {
		t.Fatalf("backend generations = %d, want 2 (both questions should reach the model)", n)
	}
}

// TestServerReportsWhySemanticCachingIsOff is the no-fallback half of P1-20.
//
// The defect was not that semantic caching was unavailable on a machine with
// no embedding model. It was that the product could not tell you so: the cache
// reported `"enabled": true` and missed forever. With the embedder pointed at
// a host that refuses every request, the server must end up saying that out
// loud rather than quietly degrading.
func TestServerReportsWhySemanticCachingIsOff(t *testing.T) {
	// A host that accepts connections and refuses embeddings — the shape of a
	// running Ollama with the embedding model not pulled.
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"error":"model 'test-embed' not found"}`, http.StatusNotFound)
	}))
	defer broken.Close()

	chat, _ := countingChatBackend(t, "an answer")
	srv := newSemanticCacheServer(t, broken.URL, chat.URL)
	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	// Three questions: enough embedding failures to stop retrying.
	for _, q := range []string{"first question here", "second question here", "third question here"} {
		chatOnce(t, ts.URL, q)
	}

	st := cacheStats(t, srv).Semantic
	if st.Active {
		t.Fatal("semantic caching reports active while every embedding call is failing")
	}
	if st.Reason == "" {
		t.Fatal("semantic caching is off and /cache/stats gives no reason; that silence IS P1-20")
	}
	if !strings.Contains(st.Reason, "embedding") {
		t.Fatalf("the reason %q does not name the embedder, so it does not tell an operator what to fix", st.Reason)
	}
}

// TestDefaultServerCacheHasAnEmbedderConfigured pins the wiring change itself.
//
// Reverting NewServer to cache.Default() makes this fail: that manager has an
// embedFunc of nil and always will, because nothing outside main.go ever calls
// SetEmbeddingFunc.
func TestDefaultServerCacheHasAnEmbedderConfigured(t *testing.T) {
	srv := NewServer(0)
	st := srv.cache.SemanticState()

	if st.Reason == "no embedding function is configured; semantic lookups can never hit" {
		t.Fatal("the server's cache manager has no embedding function: P1-20 is un-fixed. " +
			"NewServer must build a manager with a resolved embedder, not cache.Default().")
	}
	if st.Provider == "" {
		t.Fatalf("the server's cache reports no embedding provider: %+v", st)
	}
}

// CACHE PLACEMENT AND SCOPE
//
// Wiring the semantic cache (P1-20) exposed that the cache lookup sat about a
// hundred lines before s.routeRequest, so a hit skipped classification
// enforcement, the daily budget gate and the circuit breaker. The exact cache
// had the same hole; it needed a byte-identical repeat, so it went unnoticed.
// The tests below fail if the lookup moves back above routing, or if the scope
// is dropped from the key.

// TestCachedAnswerIsNotServedAcrossClassifications is the sharp one.
//
// The same question asked under two classifications must not be answered from
// one cache entry. Under the old unscoped key the second request was served
// from the first, which is a cross-classification disclosure through a
// performance optimisation.
func TestCachedAnswerIsNotServedAcrossClassifications(t *testing.T) {
	embed, _ := wordEmbedServer(t)
	chat, chatCalls := countingChatBackend(t, "the answer")

	srv := newSemanticCacheServer(t, embed.URL, chat.URL)
	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	const question = "what does the incident report say about the perimeter breach"

	ask := func(classification string) string {
		t.Helper()
		body, _ := json.Marshal(ChatCompletionRequest{
			Model:    "gemma4:e4b",
			Messages: []ChatMessage{{Role: "user", Content: question}},
		})
		req, err := http.NewRequest("POST", ts.URL+"/v1/chat/completions", bytes.NewReader(body))
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		if classification != "" {
			req.Header.Set("X-Classification", classification)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST: %v", err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /v1/chat/completions (%s) = %d: %s", classification, resp.StatusCode, raw)
		}
		var out ChatCompletionResponse
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("decode: %v", err)
		}
		return out.Model
	}

	ask("UNCLASSIFIED")
	if n := atomic.LoadInt64(chatCalls); n != 1 {
		t.Fatalf("first request: backend generations = %d, want 1", n)
	}

	if model := ask("CUI"); model == "cache" {
		t.Fatal("a CUI request was answered from a cache entry produced for an UNCLASSIFIED " +
			"request. The cache key does not include the classification, so an answer crosses " +
			"the boundary the whole AC-4 apparatus exists to hold.")
	}
	if n := atomic.LoadInt64(chatCalls); n != 2 {
		t.Fatalf("the CUI request did not reach the model: backend generations = %d, want 2", n)
	}

	// And the reverse direction: the CUI answer must not leak back down.
	if model := ask("UNCLASSIFIED"); model != "cache" {
		t.Fatalf("the repeated UNCLASSIFIED question was not served from its OWN scope "+
			"(model=%q); scoping must partition the cache, not disable it", model)
	}
}

// TestCacheHitDoesNotBypassTheRoutingGates.
//
// s.routeRequest is where the daily budget, the circuit breaker and tier
// eligibility are enforced. A cached answer returned before it runs makes all
// three decorative. The proof used here is that the routing tier header, which
// only routeRequest sets, is present on a cache hit.
func TestCacheHitDoesNotBypassTheRoutingGates(t *testing.T) {
	embed, _ := wordEmbedServer(t)
	chat, _ := countingChatBackend(t, "the answer")

	srv := newSemanticCacheServer(t, embed.URL, chat.URL)
	ts := httptest.NewServer(srv.router)
	defer ts.Close()

	resp := postChat(t, ts.URL, "gemma4:e4b", "how do I rebuild the index from scratch")
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	resp2 := postChat(t, ts.URL, "gemma4:e4b", "how do I rebuild the index from scratch")
	defer resp2.Body.Close()
	body, _ := io.ReadAll(resp2.Body)

	var out ChatCompletionResponse
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out.Model != "cache" {
		t.Fatalf("the identical repeat was not served from cache (model=%q); this test needs a hit to be meaningful", out.Model)
	}
	if resp2.Header.Get("X-Routing-Tier") == "" {
		t.Fatal("a cache hit carries no X-Routing-Tier header, which means s.routeRequest never " +
			"ran for it. Routing is where the daily budget, the circuit breaker and AC-4 tier " +
			"eligibility are enforced; a cache hit that skips it is an enforcement bypass.")
	}
}
