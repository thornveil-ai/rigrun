// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package modelpool provides VRAM-aware model lifecycle management for Elite mode.
// It tracks loaded models, manages VRAM budgets, and coordinates model loading/eviction
// through the Ollama API. When Elite mode is disabled, the pool is a no-op.
package modelpool

import (
	"context"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// CONFIGURATION

// Config defines the Elite model pool configuration.
type Config struct {
	// Enabled activates Elite mode with VRAM-aware model management.
	Enabled bool `json:"enabled"`

	// PrimaryModel is the main chat model (e.g., "gemma4:31b").
	PrimaryModel string `json:"primary_model"`

	// ClassifierModel is the small model used for query classification.
	ClassifierModel string `json:"classifier_model"`

	// EmbeddingModel is the model used for RAG embeddings.
	EmbeddingModel string `json:"embedding_model"`

	// TotalVRAMMB is the total GPU VRAM in megabytes (e.g., 98304 for 96GB).
	TotalVRAMMB int64 `json:"total_vram_mb"`

	// ReservedMB is VRAM reserved for KV cache and system overhead.
	ReservedMB int64 `json:"reserved_vram_mb"`
}

// DefaultConfig returns a sensible default for development/laptop use.
func DefaultConfig() Config {
	return Config{
		Enabled:         false,
		PrimaryModel:    "gemma4:e4b",
		ClassifierModel: "gemma4:e2b",
		EmbeddingModel:  "",
		TotalVRAMMB:     0, // auto-detect
		ReservedMB:      4096,
	}
}

// MODEL SLOT

// ModelSlot represents a model's state in the pool.
type ModelSlot struct {
	Name     string `json:"name"`      // Ollama model name
	Role     string `json:"role"`      // "primary", "classifier", "embedding", "finetuned", "secondary"
	SizeVRAM int64  `json:"size_vram"` // Bytes currently in VRAM
	SizeDisk int64  `json:"size_disk"` // Bytes on disk
	IsLoaded bool   `json:"is_loaded"` // Currently in VRAM
	LoadedAt int64  `json:"loaded_at"` // Unix timestamp when loaded
	LastUsed int64  `json:"last_used"` // Unix timestamp of last request
}

// POOL STATUS

// Status represents the current state of the model pool.
type Status struct {
	Enabled      bool        `json:"enabled"`
	TotalVRAMMB  int64       `json:"total_vram_mb"`
	UsedVRAMMB   int64       `json:"used_vram_mb"`
	FreeMB       int64       `json:"free_vram_mb"`
	ReservedMB   int64       `json:"reserved_vram_mb"`
	Models       []ModelSlot `json:"models"`
	PrimaryModel string      `json:"primary_model"`
}

// POOL

// Pool manages model lifecycle with VRAM awareness.
// When not enabled, all methods are safe no-ops.
type Pool struct {
	config  Config
	backend backend.FullBackend
	roles   map[string]string // model name → role
	mu      sync.RWMutex
}

// New creates a new model pool. If config.Enabled is false, the pool
// is inert — all methods return immediately without errors.
func New(b backend.FullBackend, config Config) *Pool {
	roles := make(map[string]string)
	if config.PrimaryModel != "" {
		roles[strings.ToLower(config.PrimaryModel)] = "primary"
	}
	if config.ClassifierModel != "" {
		roles[strings.ToLower(config.ClassifierModel)] = "classifier"
	}
	if config.EmbeddingModel != "" {
		roles[strings.ToLower(config.EmbeddingModel)] = "embedding"
	}

	return &Pool{
		config:  config,
		backend: b,
		roles:   roles,
	}
}

// IsEnabled returns whether Elite mode is active.
func (p *Pool) IsEnabled() bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.config.Enabled
}

// PrimaryModel returns the configured primary model name.
func (p *Pool) PrimaryModel() string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.config.PrimaryModel
}

// snapshot returns a copy of the config under the read lock.
//
// Config became mutable when EnableWithVRAM landed, so every read of it has to
// be guarded. Taking one copy per method keeps a single method from observing
// half of an update.
func (p *Pool) snapshot() Config {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.config
}

// EnableWithVRAM turns Elite mode on with a MEASURED VRAM budget, and reports
// whether this call is what changed the state.
//
// P0-163: the pool used to be configured exactly once, at startup, from a GPU
// detection that competes with model loading for the CPU and loses. When that
// detection failed it produced a fabricated 4 GB, the pool enabled itself on
// the fabrication, and there was no second chance — the wrong answer was the
// only answer for the life of the process. The pool now starts DISABLED when
// VRAM is unknown, and this is how a later, correct detection turns it on.
//
// It refuses a non-positive budget outright. There is deliberately no
// "enable with a default budget" variant: the entire defect was a caller that
// wanted SOME number and got an invented one.
func (p *Pool) EnableWithVRAM(totalVRAMMB int64) bool {
	if totalVRAMMB <= 0 {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.config.Enabled && p.config.TotalVRAMMB == totalVRAMMB {
		return false
	}
	p.config.Enabled = true
	p.config.TotalVRAMMB = totalVRAMMB
	return true
}

// SetRole assigns a role to a model name (e.g., "finetuned").
func (p *Pool) SetRole(model, role string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.roles[strings.ToLower(model)] = role
}

// Status returns the current pool state by querying Ollama.
func (p *Pool) Status(ctx context.Context) (*Status, error) {
	cfg := p.snapshot()
	if !cfg.Enabled {
		return &Status{Enabled: false}, nil
	}

	running, err := p.backend.ListRunningModels(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to list running models: %w", err)
	}

	var usedBytes int64
	slots := make([]ModelSlot, 0, len(running))
	for _, m := range running {
		usedBytes += m.SizeVRAM
		role := p.getRole(m.Name)
		slots = append(slots, ModelSlot{
			Name:     m.Name,
			Role:     role,
			SizeVRAM: m.SizeVRAM,
			SizeDisk: m.Size,
			IsLoaded: true,
			LoadedAt: 0, // Ollama doesn't expose this
			LastUsed: time.Now().Unix(),
		})
	}

	usedMB := usedBytes / (1024 * 1024)
	freeMB := cfg.TotalVRAMMB - usedMB - cfg.ReservedMB
	if freeMB < 0 {
		freeMB = 0
	}

	return &Status{
		Enabled:      true,
		TotalVRAMMB:  cfg.TotalVRAMMB,
		UsedVRAMMB:   usedMB,
		FreeMB:       freeMB,
		ReservedMB:   cfg.ReservedMB,
		Models:       slots,
		PrimaryModel: cfg.PrimaryModel,
	}, nil
}

// EnsureLoaded loads a model into VRAM if not already loaded.
// It sends a minimal generate request to trigger Ollama's model loading.
func (p *Pool) EnsureLoaded(ctx context.Context, model string) error {
	if !p.IsEnabled() {
		return nil
	}

	loaded, err := p.backend.IsModelLoaded(ctx, model)
	if err != nil {
		return fmt.Errorf("failed to check model status: %w", err)
	}
	if loaded {
		return nil
	}

	log.Printf("ELITE_POOL | loading %s into VRAM...", model)

	// Send a minimal chat request to trigger model loading.
	// NumPredict=1 generates only 1 token — just enough to load the model.
	msgs := []llm.Message{llm.NewUserMessage("hi")}
	opts := &llm.Options{NumPredict: 1, NumCtx: 128}
	_, err = p.backend.ChatWithOptions(ctx, model, msgs, opts)
	if err != nil {
		return fmt.Errorf("failed to load model %s: %w", model, err)
	}

	log.Printf("ELITE_POOL | %s loaded successfully", model)
	return nil
}

// Evict unloads a model from VRAM by setting keep_alive to 0.
// This tells Ollama to immediately release the model's VRAM.
func (p *Pool) Evict(ctx context.Context, model string) error {
	if !p.IsEnabled() {
		return nil
	}

	log.Printf("ELITE_POOL | evicting %s from VRAM...", model)

	// Send a generate request with keep_alive=0 to unload the model.
	err := p.backend.UnloadModel(ctx, model)
	if err != nil {
		return fmt.Errorf("failed to evict model %s: %w", model, err)
	}

	log.Printf("ELITE_POOL | %s evicted", model)
	return nil
}

// AvailableVRAMMB returns estimated free VRAM in megabytes.
func (p *Pool) AvailableVRAMMB(ctx context.Context) (int64, error) {
	status, err := p.Status(ctx)
	if err != nil {
		return 0, err
	}
	return status.FreeMB, nil
}

// WarmupAll loads all configured models (primary, classifier, embedding) in sequence.
// Intended to be called in a background goroutine at startup.
func (p *Pool) WarmupAll(ctx context.Context) {
	cfg := p.snapshot()
	if !cfg.Enabled {
		return
	}

	models := []struct {
		name string
		role string
	}{
		{cfg.ClassifierModel, "classifier"},
		{cfg.EmbeddingModel, "embedding"},
		{cfg.PrimaryModel, "primary"},
	}

	for _, m := range models {
		if m.name == "" {
			continue
		}
		log.Printf("ELITE_POOL | warming up %s (%s)...", m.name, m.role)
		if err := p.EnsureLoaded(ctx, m.name); err != nil {
			log.Printf("ELITE_POOL | warmup failed for %s: %v", m.name, err)
		}
	}
}

// getRole returns the role for a model name, or "secondary" if unknown.
func (p *Pool) getRole(name string) string {
	p.mu.RLock()
	defer p.mu.RUnlock()

	lower := strings.ToLower(name)
	if role, ok := p.roles[lower]; ok {
		return role
	}
	// Try prefix match (e.g., "gemma4:31b_k" matches "gemma4:31b")
	for model, role := range p.roles {
		if strings.HasPrefix(lower, model) {
			return role
		}
	}
	return "secondary"
}
