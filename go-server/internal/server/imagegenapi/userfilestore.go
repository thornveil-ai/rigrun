// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package imagegenapi

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/files"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-308 — THE ONLY PRODUCTION imagegen.FileStorer
// ---------------------------------------------------------------------------
//
// Before this file, imagegen.FileStorer had ZERO implementations outside a
// test mock, cmd/serve passed nil, and both providers dereferenced the store on
// the SUCCESS path -- so a correctly configured ComfyUI produced HTTP 200, an
// imagegen_start event, and then a nil dereference mid-stream. Wave 50 stopped
// the panic by registering no provider at all, which was right and was not the
// bar: image generation became honestly unavailable rather than crashing.
//
// What was missing was an ownership decision, argued at imagegen.FileStorer:
// generated images ARE user-scoped, and they live where every other stored
// file lives.
//
// The consequence is that this type is small, and that is the point. It writes
// <fileStoragePath>/<userID>/<fileID>.<ext> and records a files.FileMetadata,
// which is exactly what the upload path does -- so a generated image is
// listed by GET /v1/files, fetched by GET /v1/files/{id}/content, deleted by
// DELETE /v1/files/{id}, counted by files.CheckQuota, and wiped by the
// existing `files` and `file_metadata` manifest entries. No new directory, no
// new manifest entry, no second deletion path, no gallery to build.
//
// WHAT THIS DELIBERATELY DOES NOT DO, so the next reader does not assume it:
//
//   - No virus scan. fileapi.Service runs one on uploads and the scanner is
//     bound to that type. The bytes here come from a diffusion backend the
//     operator configured and pointed this server at, not from a caller. Worth
//     revisiting if imagegen ever accepts a remote provider URL from a user.
//   - No thumbnail. The upload path's "thumbnail" is a byte copy of the
//     original (see fileapi service.go step 7); duplicating that here would
//     double the disk cost of every generated image for no benefit.
//   - No Width/Height on the metadata. The provider knows them and this
//     interface does not carry them; they travel to the client on the
//     imagegen_complete event instead. Recorded as a known gap rather than
//     filled with a zero that reads as a measurement.
//
// ---------------------------------------------------------------------------

// UserScopedFileStore persists generated images into a user's file namespace.
type UserScopedFileStore struct {
	meta        *files.FileMetadataStore
	storagePath string

	// quotaBytes is the per-user cap, resolved once by the caller from the
	// same policy the upload path uses. Never zero: files.ResolveStorageQuota
	// turns 0 into the default and -1 into unlimited, and CheckQuota refuses a
	// zero outright rather than interpreting it.
	quotaBytes int64

	// quotaLocks serialises check-write-record per user, for the same reason
	// fileapi.Service does: without it two concurrent generations read the
	// same "used" figure, both find room, and both land.
	quotaLocks sync.Map // userID -> *sync.Mutex
}

// NewUserScopedFileStore builds the store. It returns an error rather than a
// half-built value, because every failure here means generated images would be
// written somewhere unintended.
func NewUserScopedFileStore(meta *files.FileMetadataStore, storagePath string, quotaBytes int64) (*UserScopedFileStore, error) {
	if meta == nil {
		return nil, fmt.Errorf("imagegen file store: no file metadata store; a generated image would not be listable, downloadable or deletable")
	}
	if strings.TrimSpace(storagePath) == "" {
		return nil, fmt.Errorf("imagegen file store: no file storage path; there is nowhere to put the bytes")
	}
	if quotaBytes == 0 {
		return nil, fmt.Errorf("imagegen file store: storage quota 0 is not a usable limit; pass the value files.ResolveStorageQuota produced")
	}
	return &UserScopedFileStore{meta: meta, storagePath: storagePath, quotaBytes: quotaBytes}, nil
}

// SaveFile implements imagegen.FileStorer.
func (s *UserScopedFileStore) SaveFile(userID, name string, data []byte, mimeType string) (string, string, error) {
	// NO FALLBACK. An empty user is the case this whole row is about: the
	// image would be written under a directory named "", listed by nobody,
	// deletable by nobody, and counted against no quota.
	if strings.TrimSpace(userID) == "" {
		return "", "", fmt.Errorf("imagegen file store: no user to own the image; refusing to write a file that nobody can list or delete")
	}
	if len(data) == 0 {
		return "", "", fmt.Errorf("imagegen file store: refusing to store an empty image for %s", userID)
	}

	unlock := s.lockUser(userID)
	defer unlock()

	if err := s.meta.CheckQuota(userID, int64(len(data)), s.quotaBytes); err != nil {
		return "", "", fmt.Errorf("imagegen file store: %w", err)
	}

	// The id IS the capability: it is the whole of the URL that reads and
	// deletes this file, so a failed entropy source is a refusal, not a
	// predictable name. Same rule as files.GenerateFileID's caller in the
	// upload path (P0-250).
	fileID, err := files.GenerateFileID()
	if err != nil {
		return "", "", fmt.Errorf("imagegen file store: %w", err)
	}

	sanitized := files.SanitizeFilename(name)
	ext := filepath.Ext(sanitized)
	if ext == "" {
		ext = extensionForMIME(mimeType)
	}

	userDir := filepath.Join(s.storagePath, userID)
	if err := os.MkdirAll(userDir, 0o755); err != nil {
		return "", "", fmt.Errorf("imagegen file store: cannot create %s: %w", userDir, err)
	}
	destPath := filepath.Join(userDir, fileID+ext)

	// Atomic, so a crash mid-write cannot leave a truncated image that the
	// metadata record says is ready.
	if err := util.AtomicWriteFile(destPath, data, 0o644); err != nil {
		return "", "", fmt.Errorf("imagegen file store: cannot write %s: %w", destPath, err)
	}

	meta := &files.FileMetadata{
		ID:               fileID,
		Filename:         fileID + ext,
		OriginalFilename: sanitized,
		MimeType:         mimeType,
		SizeBytes:        int64(len(data)),
		OriginalSize:     int64(len(data)),
		// Purpose is what separates a generated image from an upload in the
		// one listing they share. Without it the gallery cannot tell them
		// apart and neither can an auditor.
		Purpose:   PurposeGenerated,
		UserID:    userID,
		CreatedAt: time.Now(),
		Status:    files.FileStatusReady,
	}
	if err := s.meta.Save(meta); err != nil {
		// The bytes are on disk and the record is not, which would be a file
		// nothing can find and nothing counts -- the orphan this row is about,
		// arriving one step later. Remove the bytes and fail.
		if rmErr := os.Remove(destPath); rmErr != nil {
			log.Printf("IMAGEGEN_STORE_ORPHAN | path=%s | metadata write failed AND the file could not be removed: %v", destPath, rmErr)
		}
		return "", "", fmt.Errorf("imagegen file store: cannot record metadata for %s: %w", fileID, err)
	}

	log.Printf("IMAGEGEN_STORE | file=%s user=%s bytes=%d mime=%s", fileID, userID, len(data), mimeType)
	return fileID, destPath, nil
}

// UserRoot implements imagegen.FileStorer.
//
// FINISH.md P3-1828. This is the directory a client-supplied
// GenerationRequest.SourceImagePath must resolve inside, and it is derived from
// the SAME join SaveFile uses two screens above -- filepath.Join(storagePath,
// userID) -- rather than restated. A second spelling of where a user's files
// live is how a containment boundary comes to guard a directory nothing writes
// to.
//
// It does NOT create the directory. A user who has never generated or uploaded
// anything has no directory, and the honest answer to "is this path inside your
// storage" is then no -- creating an empty directory to make the check
// succeed would be inventing the premise.
func (s *UserScopedFileStore) UserRoot(userID string) (string, error) {
	// NO FALLBACK, for the same reason SaveFile has none: containment against
	// a directory named "" is containment against the storage root, i.e.
	// against every other user's images.
	if strings.TrimSpace(userID) == "" {
		return "", fmt.Errorf("imagegen file store: no user, so there is no storage of theirs to contain a path within")
	}
	return filepath.Join(s.storagePath, userID), nil
}

// PurposeGenerated marks a file this server produced rather than received.
//
// Exported because the listing and any gallery filter on it, and a second
// spelling of the same string in the renderer is how two halves of one feature
// come to disagree.
const PurposeGenerated = "imagegen"

func (s *UserScopedFileStore) lockUser(userID string) func() {
	v, _ := s.quotaLocks.LoadOrStore(userID, &sync.Mutex{})
	mu := v.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// extensionForMIME is the last resort when the provider supplied a name with
// no extension. It covers the three types the providers actually emit and
// returns ".bin" for anything else rather than guessing ".png" -- a file whose
// extension disagrees with its bytes is worse than one with an honest one.
func extensionForMIME(mimeType string) string {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/png":
		return ".png"
	case "image/jpeg", "image/jpg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	default:
		return ".bin"
	}
}
