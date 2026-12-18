// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package files

import (
	"fmt"
	"os"
	"strings"
)

// PER-USER STORAGE QUOTA (P1-11)
//
// FileMetadataStore.GetStorageUsed has existed, correct and tested, with zero
// callers. This file is what makes it mean something.
//
// Two properties the upload path depends on:
//
//  1. An unset quota is still a quota. Zero configuration resolves to
//     DefaultStorageQuotaBytes, not to unlimited, because a limit nobody has
//     typed is the limit almost everybody is running.
//  2. A quota that cannot be evaluated is not a quota that passed. If the
//     metadata directory cannot be read, StorageUsed returns an error and the
//     upload is refused; it does not read as "this user is using 0 bytes".

const (
	// DefaultStorageQuotaBytes is the per-user cap when nothing is configured.
	//
	// 10 GiB is chosen to be invisible to ordinary use (the largest single
	// upload this API accepts is 500 MB chunked) while still being a real
	// ceiling on a shared host. Operators who want a different number set
	// files.storage_quota_bytes; operators who want none set it to -1.
	DefaultStorageQuotaBytes int64 = 10 << 30

	// StorageQuotaUnlimited is the explicit opt-out an operator writes as -1.
	StorageQuotaUnlimited int64 = -1
)

// ResolveStorageQuota turns a configured value into the effective cap.
//
//	0  -> DefaultStorageQuotaBytes ("unset" means the default, not "no limit")
//	-1 -> StorageQuotaUnlimited
//	>0 -> itself
//
// Any other negative number is an error rather than a guess, on the same
// reasoning as ParseScanPolicy: someone who typed -2 asked for something, and
// silently treating it as unlimited grants more than they asked for.
func ResolveStorageQuota(configured int64) (int64, error) {
	switch {
	case configured == 0:
		return DefaultStorageQuotaBytes, nil
	case configured == StorageQuotaUnlimited:
		return StorageQuotaUnlimited, nil
	case configured < 0:
		return 0, fmt.Errorf("storage quota %d is not valid (use a positive byte count, 0 for the default of %d, or -1 for unlimited)",
			configured, DefaultStorageQuotaBytes)
	default:
		return configured, nil
	}
}

// QuotaExceeded reports an upload refused for want of space.
//
// A distinct type because it is not a failure: nothing went wrong, the request
// was declined on policy, and the handler needs enough numbers to tell the
// user how much room they actually have.
type QuotaExceeded struct {
	UserID    string
	Quota     int64
	Used      int64
	Requested int64
}

// Remaining is how many bytes the user could still store.
func (e *QuotaExceeded) Remaining() int64 {
	if r := e.Quota - e.Used; r > 0 {
		return r
	}
	return 0
}

func (e *QuotaExceeded) Error() string {
	return fmt.Sprintf("storage quota exceeded: %d bytes used of %d, and this upload adds %d (%d bytes free)",
		e.Used, e.Quota, e.Requested, e.Remaining())
}

// StorageUsed returns the total bytes stored for a user, or an error if that
// total cannot be established.
//
// This is the accounting GetStorageUsed does, minus the part where it answers
// 0 for a directory it could not read. That difference is the whole point: a
// quota check built on a silently-zeroed total is a quota check that passes
// hardest exactly when the store is broken.
//
// An individual metadata file that will not parse is also an error. It costs a
// real outage for one corrupt JSON, and that is the intended trade: the
// alternative is under-counting a user's usage by however much the unreadable
// entries held, which is a quota bypass that leaves no trace. The error names
// the file so the remedy is obvious.
func (s *FileMetadataStore) StorageUsed(userID string) (int64, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	entries, err := os.ReadDir(s.baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			// No metadata directory yet means no files yet. This is the state
			// of every fresh install and is not an accounting failure.
			return 0, nil
		}
		return 0, fmt.Errorf("cannot read file metadata directory %s to evaluate the storage quota: %w", s.baseDir, err)
	}

	var total int64
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		id := strings.TrimSuffix(entry.Name(), ".json")
		meta, err := s.loadLocked(id)
		if err != nil {
			return 0, fmt.Errorf("cannot read file metadata %s to evaluate the storage quota (repair or remove it): %w", entry.Name(), err)
		}

		if userID != "" && meta.UserID != userID {
			continue
		}

		total += meta.SizeBytes
	}

	return total, nil
}

// CheckQuota reports whether a user may store incoming more bytes.
//
// A nil return is the only authorization the upload path has to write a file.
// Both failure modes are refusals to proceed: *QuotaExceeded when the user is
// out of room, and a plain error when usage could not be established.
func (s *FileMetadataStore) CheckQuota(userID string, incoming, quota int64) error {
	if quota == StorageQuotaUnlimited {
		return nil
	}
	if quota <= 0 {
		// Callers are expected to pass a quota from ResolveStorageQuota, which
		// never produces this. Refuse rather than interpret it.
		return fmt.Errorf("storage quota %d is not a usable limit; refusing to evaluate it", quota)
	}

	used, err := s.StorageUsed(userID)
	if err != nil {
		return err
	}

	if used+incoming > quota {
		return &QuotaExceeded{UserID: userID, Quota: quota, Used: used, Requested: incoming}
	}
	return nil
}
