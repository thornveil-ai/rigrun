// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cache

import (
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/config"
)

// P1-20 wiring.
//
// The server used to take cache.Default() — a process-wide singleton built by
// NewCacheManager(nil, nil) — and never install an embedding function on it.
// FromEnv replaces that with a manager whose semantic half is either working
// or is explicitly, reportably off.
//
// Zero configuration is the intended case. On a machine running Ollama with an
// embedding model pulled, semantic caching works with no environment variables
// set at all. On a machine without one it does not silently pretend to: the
// first embedding attempts fail, the manager switches semantic caching off
// after semanticFailureLimit of them, and GET /cache/stats reports the reason.

// Environment variables that configure the cache. All optional.
const (
	// EnvSemantic turns the semantic half on or off outright.
	// "off"/"0"/"false"/"no" disables it; anything else (including unset)
	// leaves it on. Default: on.
	EnvSemantic = "RIGRUN_CACHE_SEMANTIC"

	// EnvEmbedProvider selects the embedding source: "ollama" (default) or
	// "hash". "hash" is the FNV n-gram projection in SimpleHashEmbedding — it
	// matches lexically, not semantically, and is only honest to use when
	// asked for by name, which is why it is not a fallback.
	EnvEmbedProvider = "RIGRUN_CACHE_EMBED_PROVIDER"

	// EnvEmbedURL is the embedding host. Default: RIGRUN_EMBED_URL if set
	// (the same host the memory pipeline uses), else http://127.0.0.1:11434.
	EnvEmbedURL = "RIGRUN_CACHE_EMBED_URL"

	// EnvEmbedModel is the embedding model. Default: RIGRUN_EMBED_MODEL if
	// set, else nomic-embed-text.
	EnvEmbedModel = "RIGRUN_CACHE_EMBED_MODEL"

	// EnvThreshold is the cosine similarity a query must reach to count as a
	// semantic hit, 0 < t <= 1. Default: 0.92.
	EnvThreshold = "RIGRUN_CACHE_SEMANTIC_THRESHOLD"

	// EnvMaxEntries caps the number of embeddings held. Default: 500.
	EnvMaxEntries = "RIGRUN_CACHE_SEMANTIC_MAX"
)

// DefaultEmbedURL is the embedding host used when nothing is configured.
const DefaultEmbedURL = "http://127.0.0.1:11434"

// DefaultEmbedModel is the embedding model used when nothing is configured.
const DefaultEmbedModel = "nomic-embed-text"

// Config is the resolved cache configuration.
type Config struct {
	// SemanticEnabled reports whether the operator wants semantic caching.
	SemanticEnabled bool

	// Provider is "ollama" or "hash".
	Provider string

	// EmbedURL and EmbedModel apply to the ollama provider.
	EmbedURL   string
	EmbedModel string

	// Threshold is the cosine similarity required for a hit.
	Threshold float64

	// MaxEntries caps the semantic cache.
	MaxEntries int

	// Enabled is the whole manager: false means no caching at all.
	Enabled bool

	// TTL is how long an exact-cache entry lives. Zero keeps the built-in
	// default.
	TTL time.Duration
}

// ConfigFromEnv resolves the cache configuration.
//
// Precedence, matching how P1-3 resolved the daily budget: environment
// variable, then ~/.rigrun/config.toml, then the built-in default.
//
// The file layer is not decoration. config.example.toml has shipped a
// [cache] section with semantic_enabled and semantic_threshold since before
// any of this, and nothing on the server ever read either one —
// config.CacheConfig was consumed only by `rigrun config` for display. So a
// user who set semantic_enabled = false got semantic caching anyway (or
// rather, got the P1-20 nothing), and a user who tuned semantic_threshold
// changed no behaviour at all.
func ConfigFromEnv() Config {
	cfg := Config{
		SemanticEnabled: true,
		Provider:        "ollama",
		EmbedURL:        firstNonEmpty(os.Getenv(EnvEmbedURL), os.Getenv("RIGRUN_EMBED_URL"), DefaultEmbedURL),
		EmbedModel:      firstNonEmpty(os.Getenv(EnvEmbedModel), os.Getenv("RIGRUN_EMBED_MODEL"), DefaultEmbedModel),
		Threshold:       SemanticDefaultThreshold,
		MaxEntries:      SemanticDefaultMaxSize,
		Enabled:         true,
	}

	// File layer. A read failure is not fatal: an unreadable config should not
	// take the cache down, but it should be visible.
	if fileCfg, err := config.Load(); err == nil && fileCfg != nil {
		cfg.Enabled = fileCfg.Cache.Enabled
		cfg.SemanticEnabled = fileCfg.Cache.SemanticEnabled
		if t := fileCfg.Cache.SemanticThreshold; t > 0 && t <= 1 {
			cfg.Threshold = t
		}
		if n := fileCfg.Cache.MaxSize; n > 0 {
			cfg.MaxEntries = n
		}
		if h := fileCfg.Cache.TTLHours; h > 0 {
			cfg.TTL = time.Duration(h) * time.Hour
		}
	} else if err != nil {
		log.Printf("[cache] config unreadable (%v) — using defaults; set the [cache] section in ~/.rigrun/config.toml", err)
	}

	switch strings.ToLower(strings.TrimSpace(os.Getenv(EnvSemantic))) {
	case "off", "0", "false", "no":
		cfg.SemanticEnabled = false
	}

	if p := strings.ToLower(strings.TrimSpace(os.Getenv(EnvEmbedProvider))); p != "" {
		cfg.Provider = p
	}

	if v := strings.TrimSpace(os.Getenv(EnvThreshold)); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil && f > 0 && f <= 1 {
			cfg.Threshold = f
		}
	}
	if v := strings.TrimSpace(os.Getenv(EnvMaxEntries)); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			cfg.MaxEntries = n
		}
	}
	return cfg
}

// NewFromConfig builds a cache manager with its semantic half wired according
// to cfg. It never returns a manager whose semantic state is undecided.
//
// An unknown provider name is refused rather than silently treated as one of
// the known ones: a typo in RIGRUN_CACHE_EMBED_PROVIDER that quietly fell back
// to the hash projection would reintroduce exactly the class of defect P1-20
// is — the feature appears configured and does something other than what was
// asked for.
func NewFromConfig(cfg Config) *CacheManager {
	m := NewCacheManager(nil, NewSemanticCache(cfg.Threshold, cfg.MaxEntries))

	if cfg.TTL > 0 {
		m.exact.SetTTL(cfg.TTL)
	}
	if !cfg.Enabled {
		m.Disable()
		m.DisableSemantic("caching is disabled ([cache] enabled = false)")
		return m
	}

	if !cfg.SemanticEnabled {
		m.DisableSemantic(EnvSemantic + " is off, or [cache] semantic_enabled = false")
		return m
	}

	switch cfg.Provider {
	case "ollama":
		p := NewOllamaEmbeddingProvider(cfg.EmbedURL, cfg.EmbedModel)
		m.SetEmbeddingProvider(p.Name()+" @ "+cfg.EmbedURL, p.Embed)
	case "hash":
		// Explicitly requested. Named so nobody reading /cache/stats mistakes
		// lexical n-gram matching for semantic matching.
		m.SetEmbeddingProvider("hash (lexical n-grams, NOT semantic)", SimpleHashEmbedding)
	default:
		m.DisableSemantic(fmt.Sprintf(
			"unknown %s=%q; expected \"ollama\" or \"hash\"", EnvEmbedProvider, cfg.Provider))
	}
	return m
}

// NewFromEnv builds a cache manager from the environment.
func NewFromEnv() *CacheManager {
	return NewFromConfig(ConfigFromEnv())
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
