// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// WHOLE-STORE SCAN (P1-12)
//
// Every other read path here is user-scoped, because every other read path
// serves a request that has a user. A background indexer has no request and no
// user: it runs at startup over whatever is on disk. Rather than have it walk
// the directory itself — which is how it would end up reading ciphertext,
// since the files are sealed and only decodeStored knows that — it asks the
// store.
//
// The pass is deliberately single-read. The dead BackgroundIndexer this
// replaces called convStore.Load twice for every already-indexed conversation
// (once to check the last message id, once to load it again), which on this
// machine's 1,555 files would have been 3,110 reads and 3,110 decryptions per
// pass to discover that nothing had changed.

// LiveConversation is one conversation as it exists on disk, decrypted.
type LiveConversation struct {
	Conversation *Conversation
	Messages     []*Message
}

// ScanStats reports what a scan saw. The counts are the honest ones: a caller
// that indexed 127 conversations out of 1,555 files should be able to say why
// the other 1,428 are missing without guessing.
type ScanStats struct {
	// Files is the number of *.json entries in the store directory.
	Files int

	// Live is the number handed to the callback.
	Live int

	// SoftDeleted is the number skipped because DeletedAt is set. These are
	// conversations the user deleted; surfacing them in a search would be a
	// bug, not a feature.
	SoftDeleted int

	// Unreadable is the number that could not be read or decoded.
	Unreadable int
}

// ErrStoreUnreadable is returned when a scan could not decode a single file.
var ErrStoreUnreadable = fmt.Errorf("no conversation in the store could be read")

// ScanLive calls fn for every conversation on disk that has not been
// soft-deleted, across all users, in directory order.
//
// A callback error aborts the scan and is returned with the partial stats.
//
// Refusing outright when nothing at all could be decoded is the point of the
// error: the failure mode this guards against is a master key that will not
// load, under which every file is opaque and a caller that tolerated
// per-file errors would report a serene, successful pass over zero
// conversations. An indexer that indexes nothing must not look like an indexer
// with nothing to do.
func (s *ChatStore) ScanLive(fn func(LiveConversation) error) (ScanStats, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	var stats ScanStats

	entries, err := os.ReadDir(s.baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return stats, nil
		}
		return stats, err
	}

	var lastDecodeErr error

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		stats.Files++

		data, err := os.ReadFile(filepath.Join(s.baseDir, entry.Name()))
		if err != nil {
			stats.Unreadable++
			lastDecodeErr = err
			continue
		}

		var stored storedConversation
		if err := s.decodeStored(data, &stored); err != nil {
			stats.Unreadable++
			lastDecodeErr = err
			continue
		}
		if stored.Conversation == nil {
			stats.Unreadable++
			continue
		}
		if stored.Conversation.DeletedAt != nil {
			stats.SoftDeleted++
			continue
		}

		stats.Live++
		if err := fn(LiveConversation{Conversation: stored.Conversation, Messages: stored.Messages}); err != nil {
			return stats, err
		}
	}

	if stats.Files > 0 && stats.Unreadable == stats.Files {
		return stats, fmt.Errorf("%w: all %d files in %s failed to decode (last error: %v)",
			ErrStoreUnreadable, stats.Files, s.baseDir, lastDecodeErr)
	}

	return stats, nil
}
