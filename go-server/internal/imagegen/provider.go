// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package imagegen

import "context"

// PROVIDER INTERFACE

// ImageGenProvider defines the contract for image generation backends.
// Both ComfyUI and Stable Diffusion WebUI implement this interface.
type ImageGenProvider interface {
	// Name returns the provider type identifier.
	Name() ProviderType

	// IsAvailable checks if the backend is reachable and ready.
	IsAvailable(ctx context.Context) bool

	// Generate executes an image generation request. The onProgress callback
	// is invoked with incremental progress updates (may be nil).
	Generate(ctx context.Context, req GenerationRequest, onProgress func(GenerationProgress)) (*GenerationResult, error)

	// ListModels returns all available models/checkpoints on this backend.
	ListModels(ctx context.Context) ([]ModelInfo, error)

	// GetStatus returns the current backend status including loaded model and GPU info.
	GetStatus(ctx context.Context) (*ProviderStatus, error)

	// SetModel switches the active model/checkpoint on the backend.
	SetModel(ctx context.Context, modelName string) error
}

// FILE STORER INTERFACE

// FileStorer abstracts file persistence for generated images.
//
// ---------------------------------------------------------------------------
// FINISH.md P0-308 — GENERATED IMAGES ARE USER-SCOPED. THE ARGUMENT:
// ---------------------------------------------------------------------------
//
// This interface had NO production implementation and could not be given one,
// because it carried no owner while every other stored file in this product
// does. Wave 50 refused at construction rather than guess. The guess is now
// taken deliberately, and it is not close:
//
//  1. A file with no user is UNREACHABLE BY ITS OWN CLIENT. The SSE
//     imagegen_complete event carries a file_id and nothing else; the desktop
//     resolves it through GET /v1/files/{id}, whose handler compares
//     meta.UserID against httputil.GetUserID(r). A generated image saved
//     without a user answers 404 to the person who just generated it.
//  2. DELETE /v1/files/{id} makes the same comparison, so an un-owned image
//     cannot be deleted by anyone. The row's own bar -- "a generated image a
//     user cannot delete is worse than none" -- decides this on its own.
//  3. Quota is per user (files.CheckQuota). An un-owned image is bytes on the
//     disk that no cap counts, and a diffusion backend writes megabytes per
//     request.
//  4. The WIPE MANIFEST needs no new entry, which is the decisive engineering
//     fact: user-scoped images live under <fileStoragePath>/<userID>/, inside
//     the existing `files` entry -- "Wiped: true, the bytes of every file the
//     user uploaded". A separate imagegen directory would be a NEW top-level
//     entry needing its own wiped/kept argument, and would be undeclared until
//     someone wrote one. Scoping is LESS work than not scoping, not more.
//
// So SaveFile takes the owner explicitly. Explicitly, rather than through a
// context value, because an owner that can be absent without the compiler
// noticing is how this ends up with an empty-string user in production. The
// implementation must refuse an empty userID rather than substitute anything.
// ---------------------------------------------------------------------------
type FileStorer interface {
	// SaveFile persists image data owned by userID and returns a file ID and
	// path. An empty userID is an error, never a default.
	SaveFile(userID, name string, data []byte, mimeType string) (fileID string, filePath string, err error)

	// UserRoot returns the directory this user's files live in.
	//
	// FINISH.md P3-1828. It exists so that a client-supplied
	// GenerationRequest.SourceImagePath can be CONTAINED -- resolved, then
	// proven to lie inside the caller's own storage -- before any provider
	// opens it. It is on this interface rather than in Config because the
	// store is the thing that decides where a user's files go (SaveFile joins
	// exactly this directory), and a second copy of that decision is how one
	// setting acquires two answers.
	//
	// An empty userID is an error, never a default: containment against a
	// directory named "" is containment against everything.
	UserRoot(userID string) (root string, err error)
}
