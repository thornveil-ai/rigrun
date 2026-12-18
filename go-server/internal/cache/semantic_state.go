// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cache

import (
	"fmt"
	"log"
)

// P1-20: the semantic half of the cache could never hit on the server.
//
// SetEmbeddingFunc had exactly one production caller — main.go, the TUI. The
// HTTP server took cache.Default(), which is NewCacheManager(nil, nil), and
// nothing ever installed an embedding function on it. So on the server:
//
//   - Lookup's semantic branch is guarded by `embedFunc != nil` and was never
//     entered, so every semantically-similar repeat question was a miss.
//   - Store's semantic branch has the same guard, so the semantic cache was
//     never written either — SemanticCacheSize() was structurally always 0.
//   - GET /cache/stats reported `"enabled": true` the whole time, because
//     IsEnabled() describes the manager, not the semantic half.
//
// A cache that cannot hit and says nothing is worse than no cache: it costs a
// hash lookup on every request and it makes the stats endpoint lie. So the
// manager now carries an explicit, reportable answer to "is semantic caching
// actually working right now, and if not, why not?" — and it volunteers that
// answer in the log the first time it is asked to do something it cannot do.

// semanticFailureLimit is how many consecutive embedding errors are tolerated
// before semantic caching switches itself off and says why.
//
// A transient blip should not permanently disable the feature, and a genuinely
// absent embedding model should not be retried on every single request for the
// life of the process — each retry is a TCP connect plus a timeout on the
// request path. Three is enough to ride out a restart of the embedding host
// and few enough that a misconfiguration is reported within seconds.
const semanticFailureLimit = 3

// Reasons reported by SemanticState when semantic caching is not active.
const (
	// SemanticReasonNoEmbedder is the P1-20 condition itself.
	SemanticReasonNoEmbedder = "no embedding function is configured; semantic lookups can never hit"

	// SemanticReasonNoCache means the manager was built without a semantic cache.
	SemanticReasonNoCache = "no semantic cache is attached to this manager"

	// SemanticReasonDisabled means the whole manager is disabled.
	SemanticReasonDisabled = "the cache manager is disabled"
)

// SemanticState describes whether semantic caching can currently do anything.
//
// Active is the only field a caller should branch on. Provider and Reason
// exist so the answer can be shown to a human without them having to read the
// server log.
type SemanticState struct {
	// Active reports whether a semantic lookup could hit right now.
	Active bool `json:"active"`

	// Provider names the embedding source, e.g. "ollama:nomic-embed-text".
	// Empty when none is configured.
	Provider string `json:"provider,omitempty"`

	// Reason explains why Active is false. Empty when Active is true.
	Reason string `json:"reason,omitempty"`

	// Threshold is the cosine similarity a query must reach to hit.
	Threshold float64 `json:"threshold"`

	// Entries is the number of embeddings currently held.
	Entries int `json:"entries"`

	// ConsecutiveFailures counts embedding errors since the last success.
	ConsecutiveFailures int `json:"consecutive_failures,omitempty"`
}

// SetEmbeddingProvider installs a named embedding function and re-enables
// semantic caching if a previous failure had switched it off.
//
// Prefer this over SetEmbeddingFunc: the name is what /cache/stats reports, and
// "which embedder is this" is the first question asked when the hit rate looks
// wrong. SetEmbeddingFunc remains for the TUI, which has exactly one.
func (m *CacheManager) SetEmbeddingProvider(name string, fn EmbeddingFunc) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.embedFunc = fn
	m.embedName = name
	m.semanticDisabled = false
	m.semanticReason = ""
	m.embedFailures = 0
	m.warnedNoEmbed = false
}

// DisableSemantic switches semantic caching off and records why.
//
// The reason is not decoration. This is the call a wiring layer makes when it
// determines no embedder is available, and it is what turns P1-20's silent
// permanent miss into something a user can see in GET /cache/stats.
func (m *CacheManager) DisableSemantic(reason string) {
	if reason == "" {
		reason = "semantic caching disabled"
	}
	m.mu.Lock()
	already := m.semanticDisabled && m.semanticReason == reason
	m.semanticDisabled = true
	m.semanticReason = reason
	m.embedFunc = nil
	m.mu.Unlock()

	if !already {
		log.Printf("[cache] semantic caching OFF: %s", reason)
	}
}

// SemanticState reports whether semantic caching can currently hit.
func (m *CacheManager) SemanticState() SemanticState {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.semanticStateLocked()
}

// semanticStateLocked requires m.mu held (read or write).
func (m *CacheManager) semanticStateLocked() SemanticState {
	st := SemanticState{
		Provider:            m.embedName,
		ConsecutiveFailures: m.embedFailures,
	}
	if m.semantic != nil {
		st.Threshold = m.semantic.Threshold()
		st.Entries = m.semantic.Len()
	}

	switch {
	case !m.enabled:
		st.Reason = SemanticReasonDisabled
	case m.semantic == nil:
		st.Reason = SemanticReasonNoCache
	case m.semanticDisabled:
		st.Reason = m.semanticReason
		if st.Reason == "" {
			st.Reason = "semantic caching disabled"
		}
	case m.embedFunc == nil:
		st.Reason = SemanticReasonNoEmbedder
	default:
		st.Active = true
	}
	return st
}

// semanticEmbedder returns the embedding function to use for this operation,
// or nil with the reason it cannot run.
//
// The first time it is asked while no embedder is configured it logs, once.
// That single line is the difference between P1-20 and a cache that is
// deliberately off: the defect was not that semantic caching was unavailable,
// it was that nothing anywhere said so.
func (m *CacheManager) semanticEmbedder() EmbeddingFunc {
	m.mu.RLock()
	fn := m.embedFunc
	sem := m.semantic
	disabled := m.semanticDisabled
	warned := m.warnedNoEmbed
	m.mu.RUnlock()

	if sem == nil || disabled {
		return nil
	}
	if fn != nil {
		return fn
	}

	if !warned {
		m.mu.Lock()
		shout := !m.warnedNoEmbed
		m.warnedNoEmbed = true
		m.mu.Unlock()
		if shout {
			log.Printf("[cache] semantic cache is attached but %s. "+
				"Every semantically-similar repeat question will MISS. "+
				"Configure an embedder (RIGRUN_CACHE_EMBED_PROVIDER / RIGRUN_CACHE_EMBED_URL / "+
				"RIGRUN_CACHE_EMBED_MODEL) or call SetEmbeddingProvider.", SemanticReasonNoEmbedder)
		}
	}
	return nil
}

// noteEmbedFailure records an embedding error and switches semantic caching off
// once the failures stop looking transient.
func (m *CacheManager) noteEmbedFailure(err error) {
	m.mu.Lock()
	m.embedFailures++
	n := m.embedFailures
	name := m.embedName
	trip := n >= semanticFailureLimit && !m.semanticDisabled
	m.mu.Unlock()

	if !trip {
		return
	}
	provider := name
	if provider == "" {
		provider = "the configured embedder"
	}
	m.DisableSemantic(fmt.Sprintf(
		"%d consecutive embedding failures from %s (last error: %v); "+
			"fix the embedder and restart, or set RIGRUN_CACHE_SEMANTIC=off to stop trying",
		n, provider, err))
}

// noteEmbedSuccess clears the consecutive-failure counter.
func (m *CacheManager) noteEmbedSuccess() {
	m.mu.RLock()
	zero := m.embedFailures == 0
	m.mu.RUnlock()
	if zero {
		return
	}
	m.mu.Lock()
	m.embedFailures = 0
	m.mu.Unlock()
}
