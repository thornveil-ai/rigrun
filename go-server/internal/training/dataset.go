// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package training

import (
	"context"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/feedback"
)

// DATASET BUILDER

// DatasetBuilder converts feedback, conversations, and test results into
// training-ready datasets. It queries the feedback store for approved and
// corrected responses, then outputs them in instruction-tuning format.
type DatasetBuilder struct {
	feedbackStore *feedback.Store
	resolver      FeedbackTurnResolver
	mu            sync.Mutex
	lastBuild     *BuildStatus
	entries       []DatasetEntry
}

// NewDatasetBuilder creates a new builder backed by the given feedback store.
func NewDatasetBuilder(fbStore *feedback.Store) *DatasetBuilder {
	return &DatasetBuilder{
		feedbackStore: fbStore,
	}
}

// WithTurnResolver attaches a build-time chat turn resolver so plain SQLite
// feedback.db never needs to store prompt/response text.
func (b *DatasetBuilder) WithTurnResolver(resolver FeedbackTurnResolver) *DatasetBuilder {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.resolver = resolver
	return b
}

// Build constructs a dataset from all available sources.
// This is safe to call from a goroutine — it holds a mutex.
func (b *DatasetBuilder) Build(ctx context.Context) (*BuildStatus, error) {
	b.mu.Lock()
	defer b.mu.Unlock()

	buildID := fmt.Sprintf("build-%d", time.Now().Unix())
	status := &BuildStatus{
		ID:         buildID,
		Status:     "building",
		ByCategory: make(map[string]int),
		StartedAt:  time.Now(),
	}
	b.lastBuild = status

	log.Printf("DATASET_BUILD | starting build %s", buildID)

	var allEntries []DatasetEntry

	// Source 1: Feedback store — positive feedback + corrected negatives
	feedbackEntries, err := b.buildFromFeedback(ctx, status)
	if err != nil {
		status.Status = "failed"
		status.Error = err.Error()
		return status, err
	}
	allEntries = append(allEntries, feedbackEntries...)

	// Deduplicate by instruction text (keep highest quality)
	allEntries = deduplicateEntries(allEntries)

	// Store results
	b.entries = allEntries
	status.TotalEntries = len(allEntries)
	for _, e := range allEntries {
		status.ByCategory[e.Category]++
	}
	status.Status = "complete"
	status.CompletedAt = time.Now()

	log.Printf("DATASET_BUILD | complete: %d entries (%v)", status.TotalEntries, status.ByCategory)
	return status, nil
}

func recordSkipReason(status *BuildStatus, reason TurnSkipReason) {
	switch reason {
	case SkipReasonTemporaryID:
		status.SkippedTemporaryID++
	case SkipReasonSoftDeleted:
		status.SkippedSoftDeleted++
	case SkipReasonNotAssistant:
		status.SkippedNotAssistant++
	case SkipReasonNoParent:
		status.SkippedNoParent++
	case SkipReasonClassified:
		status.SkippedClassified++
	default:
		status.SkippedMissing++
	}
}

// buildFromFeedback queries the feedback store for trainable entries.
func (b *DatasetBuilder) buildFromFeedback(ctx context.Context, status *BuildStatus) ([]DatasetEntry, error) {
	if b.feedbackStore == nil {
		return nil, nil
	}

	var entries []DatasetEntry
	offset := 0
	pageSize := 500

	// When a turn resolver is configured, resolve prompt/response at build time from the
	// encrypted chat store so plain SQLite feedback.db never stores chat text.
	if b.resolver != nil {
		for {
			page, err := b.feedbackStore.ListFeedback(ctx, "", pageSize, offset)
			if err != nil {
				return nil, fmt.Errorf("list feedback: %w", err)
			}
			if len(page) == 0 {
				break
			}

			for _, fb := range page {
				if fb.Rating != "positive" && !(fb.Rating == "negative" && fb.Correction != "") {
					continue // skip uncorrected negatives
				}

				resolved, skipReason, rErr := b.resolver.ResolveFeedbackTurn(ctx, fb.ConversationID, fb.MessageID)
				if rErr != nil {
					recordSkipReason(status, SkipReasonMissing)
					continue
				}
				if skipReason != SkipReasonNone || resolved == nil {
					recordSkipReason(status, skipReason)
					continue
				}

				model := fb.Model
				if model == "" {
					model = resolved.Model
				}
				entry := DatasetEntry{
					System:      resolved.System,
					Instruction: resolved.Instruction,
					Model:       model,
					Source:      "feedback",
				}
				if fb.Rating == "positive" {
					entry.Output = resolved.Output
					entry.Category = "conversation"
					entry.Quality = 1.0
				} else {
					entry.Output = fb.Correction
					entry.Rejected = resolved.Output
					entry.Category = "correction"
					entry.Quality = 0.9
				}

				if entry.Instruction != "" && entry.Output != "" {
					entries = append(entries, entry)
				}
			}

			offset += len(page)
			if len(page) < pageSize {
				break
			}
		}
		return entries, nil
	}

	// Fallback when no resolver is attached (standalone unit tests seeding prompt/response directly).
	for {
		page, err := b.feedbackStore.ListTrainable(ctx, pageSize, offset)
		if err != nil {
			return nil, fmt.Errorf("list trainable feedback: %w", err)
		}
		if len(page) == 0 {
			break
		}

		for _, fb := range page {
			entry := DatasetEntry{
				Instruction: fb.Prompt,
				Model:       fb.Model,
				Source:      "feedback",
			}

			if fb.Rating == "positive" {
				// Positive: use the original response as the training target
				entry.Output = fb.Response
				entry.Category = "conversation"
				entry.Quality = 1.0
			} else if fb.Correction != "" {
				// Negative with correction: use the correction as the training target,
				// and preserve original response as Rejected for SimPO preference pairs.
				entry.Output = fb.Correction
				entry.Rejected = fb.Response
				entry.Category = "correction"
				entry.Quality = 0.9 // slightly lower because correction might not be perfect
			} else {
				continue // skip uncorrected negatives
			}

			if entry.Instruction != "" && entry.Output != "" {
				entries = append(entries, entry)
			}
		}

		offset += len(page)
		if len(page) < pageSize {
			break
		}
	}

	return entries, nil
}

// LastBuild returns the status of the most recent build, or nil.
func (b *DatasetBuilder) LastBuild() *BuildStatus {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.lastBuild
}

// Entries returns the current dataset entries (from the last build).
func (b *DatasetBuilder) Entries() []DatasetEntry {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.entries
}

// EntriesPage returns a paginated slice of dataset entries.
func (b *DatasetBuilder) EntriesPage(offset, limit int) []DatasetEntry {
	b.mu.Lock()
	defer b.mu.Unlock()

	if offset >= len(b.entries) {
		return nil
	}
	end := offset + limit
	if end > len(b.entries) {
		end = len(b.entries)
	}
	return b.entries[offset:end]
}

// deduplicateEntries removes duplicate instructions, keeping the highest quality version.
func deduplicateEntries(entries []DatasetEntry) []DatasetEntry {
	seen := make(map[string]int) // instruction -> index in result
	var result []DatasetEntry

	for _, e := range entries {
		if idx, exists := seen[e.Instruction]; exists {
			// Keep higher quality
			if e.Quality > result[idx].Quality {
				result[idx] = e
			}
		} else {
			seen[e.Instruction] = len(result)
			result = append(result, e)
		}
	}
	return result
}
