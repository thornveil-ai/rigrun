// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package imagegen provides local image generation via ComfyUI and Stable Diffusion WebUI.
// All processing is local-only, suitable for CUI/FOUO classified content that cannot
// be sent to cloud services (NIST AC-4 compliance).
package imagegen

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"time"
)

// PROVIDER TYPES

// ProviderType identifies an image generation backend.
type ProviderType string

const (
	// ProviderComfyUI uses the ComfyUI node-based image generation system.
	ProviderComfyUI ProviderType = "comfyui"

	// ProviderSDWebUI uses the AUTOMATIC1111 Stable Diffusion WebUI.
	ProviderSDWebUI ProviderType = "sdwebui"
)

// Valid returns true if the provider type is recognized.
func (p ProviderType) Valid() bool {
	return p == ProviderComfyUI || p == ProviderSDWebUI
}

// String returns the string representation of the provider type.
func (p ProviderType) String() string {
	return string(p)
}

// GENERATION REQUEST

// GenerationRequest contains all parameters for an image generation job.
type GenerationRequest struct {
	// Prompt is the text description for image generation (required).
	Prompt string `json:"prompt"`

	// NegativePrompt specifies what to exclude from the generated image.
	NegativePrompt string `json:"negative_prompt,omitempty"`

	// Width of the generated image in pixels (default 1024).
	Width int `json:"width"`

	// Height of the generated image in pixels (default 1024).
	Height int `json:"height"`

	// Steps is the number of diffusion steps (default 30).
	Steps int `json:"steps"`

	// CFGScale controls how closely the image matches the prompt (default 7.0).
	CFGScale float64 `json:"cfg_scale"`

	// Seed for reproducibility. -1 for random.
	Seed int64 `json:"seed"`

	// Sampler is the sampling algorithm (default "euler_a").
	Sampler string `json:"sampler"`

	// Model is the checkpoint name to use (empty for provider default).
	Model string `json:"model,omitempty"`

	// BatchSize is the number of images to generate (default 1, max 4).
	BatchSize int `json:"batch_size"`

	// Provider specifies which backend to use (empty for default).
	Provider ProviderType `json:"provider,omitempty"`

	// SourceImagePath is the local file path for img2img input.
	SourceImagePath string `json:"source_image_path,omitempty"`

	// DenoisingStrength controls img2img modification strength (0.0-1.0).
	DenoisingStrength float64 `json:"denoising_strength,omitempty"`

	// UserID owns the images this request produces.
	//
	// FINISH.md P0-308. `json:"-"` is load-bearing: this is set by the handler
	// from the AUTHENTICATED identity, never by the caller. A body-settable
	// owner would let any client write a file into another profile's namespace
	// and read it back through GET /v1/files, which is worse than the
	// unreachable-image defect this field exists to fix.
	//
	// Validate refuses an empty value, so an unauthenticated or mis-wired
	// caller is a refusal rather than an orphaned file.
	UserID string `json:"-"`
}

// DefaultGenerationRequest returns a GenerationRequest with sensible defaults.
func DefaultGenerationRequest() GenerationRequest {
	return GenerationRequest{
		Width:     1024,
		Height:    1024,
		Steps:     30,
		CFGScale:  7.0,
		Seed:      -1,
		Sampler:   "euler_a",
		BatchSize: 1,
	}
}

// ApplyDefaults fills in zero-value fields with defaults.
func (r *GenerationRequest) ApplyDefaults() {
	defaults := DefaultGenerationRequest()
	if r.Width <= 0 {
		r.Width = defaults.Width
	}
	if r.Height <= 0 {
		r.Height = defaults.Height
	}
	if r.Steps <= 0 {
		r.Steps = defaults.Steps
	}
	if r.CFGScale <= 0 {
		r.CFGScale = defaults.CFGScale
	}
	if r.Sampler == "" {
		r.Sampler = defaults.Sampler
	}
	if r.BatchSize <= 0 {
		r.BatchSize = defaults.BatchSize
	}
}

// Validate checks that the request is well-formed.
func (r *GenerationRequest) Validate(maxBatchSize int) error {
	// P0-308: FIRST, because everything below it is about an image that will
	// be written to somebody's storage, and "somebody" is not optional. An
	// empty owner is refused rather than defaulted: a generated image filed
	// under nobody cannot be listed, downloaded or deleted by the person who
	// asked for it, and is not counted against any quota.
	if r.UserID == "" {
		return fmt.Errorf("no user to own the generated images: image generation requires an authenticated request")
	}
	if r.Prompt == "" {
		return fmt.Errorf("prompt is required")
	}
	if len(r.Prompt) > 10000 {
		return fmt.Errorf("prompt exceeds maximum length of 10000 characters")
	}
	if r.Width < 64 || r.Width > 4096 {
		return fmt.Errorf("width must be between 64 and 4096")
	}
	if r.Height < 64 || r.Height > 4096 {
		return fmt.Errorf("height must be between 64 and 4096")
	}
	if r.Steps < 1 || r.Steps > 150 {
		return fmt.Errorf("steps must be between 1 and 150")
	}
	if r.CFGScale < 1.0 || r.CFGScale > 30.0 {
		return fmt.Errorf("cfg_scale must be between 1.0 and 30.0")
	}
	if r.BatchSize < 1 || r.BatchSize > maxBatchSize {
		return fmt.Errorf("batch_size must be between 1 and %d", maxBatchSize)
	}
	if r.DenoisingStrength < 0.0 || r.DenoisingStrength > 1.0 {
		return fmt.Errorf("denoising_strength must be between 0.0 and 1.0")
	}
	if r.Provider != "" && !r.Provider.Valid() {
		return fmt.Errorf("invalid provider: %s (must be %s or %s)", r.Provider, ProviderComfyUI, ProviderSDWebUI)
	}
	// Width and height should be multiples of 8 for stable diffusion
	if r.Width%8 != 0 {
		return fmt.Errorf("width must be a multiple of 8")
	}
	if r.Height%8 != 0 {
		return fmt.Errorf("height must be a multiple of 8")
	}
	return nil
}

// IsImg2Img returns true if this is an image-to-image request.
func (r *GenerationRequest) IsImg2Img() bool {
	return r.SourceImagePath != ""
}

// GENERATION RESULT

// GenerationResult contains the output of a completed generation job.
type GenerationResult struct {
	// ID is the unique identifier for this generation.
	ID string `json:"id"`

	// Images contains the generated image metadata.
	Images []GeneratedImage `json:"images"`

	// Seed is the actual seed used (useful when -1 was requested).
	Seed int64 `json:"seed"`

	// Model is the checkpoint that was used.
	Model string `json:"model"`

	// Duration is how long generation took.
	Duration time.Duration `json:"duration"`

	// Provider is which backend produced the images.
	Provider ProviderType `json:"provider"`
}

// GeneratedImage contains metadata for a single generated image.
type GeneratedImage struct {
	// FileID is the unique identifier in the file store.
	FileID string `json:"file_id"`

	// FilePath is the path to the image on disk.
	FilePath string `json:"file_path"`

	// Width of the generated image in pixels.
	Width int `json:"width"`

	// Height of the generated image in pixels.
	Height int `json:"height"`

	// Index is the position within the batch (0-based).
	Index int `json:"index"`
}

// MODEL INFO

// ModelInfo describes an available model/checkpoint.
type ModelInfo struct {
	// Name is the display name of the model.
	Name string `json:"name"`

	// Filename is the file name on disk.
	Filename string `json:"filename"`

	// Hash is the model file hash (SHA-256 prefix or full).
	Hash string `json:"hash,omitempty"`

	// Type is the model category: "checkpoint", "lora", "vae".
	Type string `json:"type"`
}

// PROVIDER STATUS

// ProviderStatus represents the current state of an image generation backend.
type ProviderStatus struct {
	// Provider identifies the backend.
	Provider ProviderType `json:"provider"`

	// Available is true if the backend is reachable and responding.
	Available bool `json:"available"`

	// URL is the backend's base URL.
	URL string `json:"url"`

	// CurrentModel is the currently loaded checkpoint name.
	CurrentModel string `json:"current_model,omitempty"`

	// Models lists all available models on this backend.
	Models []ModelInfo `json:"models,omitempty"`

	// GPUInfo describes the GPU hardware (if available).
	GPUInfo string `json:"gpu_info,omitempty"`
}

// GENERATION PROGRESS

// GenerationProgress reports incremental progress during image generation.
type GenerationProgress struct {
	// Step is the current diffusion step.
	Step int `json:"step"`

	// TotalSteps is the total number of diffusion steps.
	TotalSteps int `json:"total_steps"`

	// Progress is the completion ratio (0.0-1.0).
	Progress float64 `json:"progress"`

	// PreviewURL is a URL to a low-res preview image (if supported).
	PreviewURL string `json:"preview_url,omitempty"`
}

// HELPERS

// generateID produces a unique identifier with the given prefix.
//
// P0-260. The fallback this replaced substituted time.Now().UnixNano(). That is
// not a nanosecond clock on Windows, the platform this product ships on:
// measured on the development box the wall clock advances in 0.500 ms steps,
// and 200,000 consecutive UnixNano() calls returned FIVE distinct values. So
// the fallback was a COLLISION generator as well as a predictable one.
func generateID(prefix string) (string, error) {
	b := make([]byte, 12)
	if _, err := randRead(b); err != nil {
		return "", fmt.Errorf("cannot mint a %sid: the system entropy source failed: %w", prefix, err)
	}
	return prefix + hex.EncodeToString(b), nil
}
// randRead is crypto/rand.Read behind a seam, so the entropy-failure branch
// above is REACHABLE from a test rather than only assertable by reading the
// source. Unexported and never reassigned outside _test.go.
var randRead = rand.Read
