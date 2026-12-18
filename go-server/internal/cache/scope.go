// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cache

import "time"

// CACHE SCOPES
//
// A cache entry is only interchangeable with a request that has the same
// answer AND the same right to see it. Before this the cache had neither
// notion: the key was the raw text of the last user message, so a response
// generated for one classification, one user and one model was served to any
// request that repeated the question.
//
// That was already a cross-classification hazard with exact matching. Giving
// the server a working semantic cache (P1-20) made it a much larger one,
// because "what is in the incident file" and "tell me about the incident
// file" embed to nearly the same vector — one asked under CUI and one asked
// unclassified would match each other.
//
// Prefixing the key does NOT solve this for the semantic half. The semantic
// cache matches on the embedding of the QUERY, and two strings differing only
// by a scope prefix embed almost identically; the prefix would be noise, not a
// partition. So the scope is carried as a separate field on the entry and
// compared exactly, and only entries in the same scope are candidates for a
// similarity match.
//
// The exact cache can key on the scope directly, since it compares hashes.

// scopedKey is the exact cache's key for a query within a scope. NUL cannot
// appear in either part, so a scope of "a" with a query of "\x00b" cannot
// collide with a scope of "a\x00" and a query of "b".
func scopedKey(scope, query string) string {
	if scope == "" {
		return query
	}
	return scope + "\x00" + query
}

// AddScoped adds an entry that only requests in the same scope may match.
func (c *SemanticCache) AddScoped(scope, query, response, tier string, embedding []float64) {
	c.AddWithTTLScoped(scope, query, response, tier, embedding, SemanticDefaultTTL)
}

// AddWithTTLScoped adds a scoped entry with an explicit TTL.
func (c *SemanticCache) AddWithTTLScoped(scope, query, response, tier string, embedding []float64, ttl time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()

	now := time.Now()
	entry := &SemanticEntry{
		Query:     query,
		Response:  response,
		Embedding: embedding,
		Tier:      tier,
		Scope:     scope,
		CreatedAt: now,
		ExpiresAt: now.Add(ttl),
		TTL:       ttl,
	}

	if len(c.entries) >= c.maxSize {
		c.entries = c.entries[1:]
	}
	c.entries = append(c.entries, entry)
}

// FindSimilarScoped returns the most similar entry WITHIN scope.
//
// An entry from another scope is not a near miss to be reported with a lower
// score; it is not a candidate at all.
func (c *SemanticCache) FindSimilarScoped(scope string, embedding []float64) (*SemanticEntry, float64, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()

	if len(c.entries) == 0 {
		return nil, 0, false
	}

	now := time.Now()
	var bestEntry *SemanticEntry
	bestSimilarity := c.threshold

	for _, entry := range c.entries {
		if entry.Scope != scope {
			continue
		}
		if now.After(entry.ExpiresAt) {
			continue
		}
		if len(entry.Embedding) != len(embedding) {
			continue
		}

		similarity := CosineSimilarity(embedding, entry.Embedding)
		if similarity > bestSimilarity {
			bestSimilarity = similarity
			bestEntry = entry
			if similarity > highMatchThreshold {
				break
			}
		}
	}

	if bestEntry == nil {
		return nil, 0, false
	}
	return bestEntry, bestSimilarity, true
}
