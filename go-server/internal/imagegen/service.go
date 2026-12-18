// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package imagegen

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// SERVICE

// Service orchestrates image generation across multiple providers with
// VRAM management for coexistence with Ollama.
type Service struct {
	providers map[ProviderType]ImageGenProvider
	config    Config
	fileStore FileStorer
	mu        sync.RWMutex
}

// NewService creates a new image generation service from configuration.
// Initializes providers based on config and validates the FileStorer.
func NewService(cfg Config, fileStore FileStorer) *Service {
	cfg.ApplyDefaults()

	s := &Service{
		providers: make(map[ProviderType]ImageGenProvider),
		config:    cfg,
		fileStore: fileStore,
	}

	// FINISH.md P0-308. A NIL FILE STORE IS NOT A "NO PERSISTENCE" MODE; IT IS A PANIC WITH A
	// DELAY ON IT. Reported by 50V, cause verified here.
	//
	// cmd/serve/main.go:685 calls NewService(cfg, nil). Both providers
	// dereference fileStore unconditionally at the END of a successful
	// generation -- comfyui.go:590, sdwebui.go:488 -- so a correctly
	// configured ComfyUI produced: HTTP 200, `event: imagegen_start`, then a
	// nil pointer dereference, after which the recovery middleware appended
	// the literal text "Internal Server Error" to an already-open SSE stream.
	// 167 bytes on the wire. That is the SUCCESS path.
	//
	// Refused at construction instead, in the same shape P0-260 chose below:
	// register NO provider and say why, so an image request answers "provider
	// not configured" -- which is true -- rather than panicking mid-stream.
	//
	// FOR WHOEVER FIXES THE CALLER: passing the server's file store is NOT a
	// one-line change. imagegen.FileStorer wants
	// SaveFile(name, data, mimeType); files.FileMetadataStore has
	// Save(*FileMetadata). FileStorer has ZERO production implementations in
	// this module -- the only one is mockFileStorer in
	// internal/server/imagegenapi/service_test.go. What is missing is an
	// OWNERSHIP decision, not an argument: every other stored file lives under
	// <fileStoragePath>/<userID>/ and is listed by user, and FileStorer
	// carries no user, so a generated image saved through it would belong to
	// nobody and be listable by nobody.
	if fileStore == nil {
		if cfg.ComfyUIURL != "" || cfg.SDWebUIURL != "" {
			log.Printf("IMAGEGEN_INIT_REFUSED | no file store: a generated image would have nowhere to go, and both providers dereference the store on success. No provider registered.")
		}
		return s
	}

	// Initialize ComfyUI provider.
	//
	// P0-260: the provider mints a client id, which can fail. NewService does
	// not return an error (it is called from process start-up with a config
	// that may not enable ComfyUI at all), so the honest answer is to register
	// NO provider and say why. An image-generation request then fails with
	// "provider not configured" -- which is true -- instead of the service
	// holding a provider whose client id collides with every other one.
	if cfg.ComfyUIURL != "" {
		provider, err := NewComfyUIProvider(cfg.ComfyUIURL, fileStore)
		if err != nil {
			log.Printf("IMAGEGEN_INIT_FAILED | provider=comfyui url=%s | %v", cfg.ComfyUIURL, err)
		} else {
			s.providers[ProviderComfyUI] = provider
			log.Printf("IMAGEGEN_INIT | provider=comfyui url=%s", cfg.ComfyUIURL)
		}
	}

	// Initialize SD WebUI provider
	if cfg.SDWebUIURL != "" {
		s.providers[ProviderSDWebUI] = NewSDWebUIProvider(cfg.SDWebUIURL, fileStore)
		log.Printf("IMAGEGEN_INIT | provider=sdwebui url=%s", cfg.SDWebUIURL)
	}

	return s
}

// Generate executes an image generation request, selecting the appropriate
// provider and managing VRAM before generation.
func (s *Service) Generate(ctx context.Context, req GenerationRequest, onProgress func(GenerationProgress)) (*GenerationResult, error) {
	s.mu.RLock()
	cfg := s.config
	s.mu.RUnlock()

	// Apply defaults to the request
	req.ApplyDefaults()

	// Override with config defaults where request uses zero values
	if req.Width == 1024 && cfg.DefaultWidth != 1024 && cfg.DefaultWidth > 0 {
		req.Width = cfg.DefaultWidth
	}
	if req.Height == 1024 && cfg.DefaultHeight != 1024 && cfg.DefaultHeight > 0 {
		req.Height = cfg.DefaultHeight
	}
	if req.Steps == 30 && cfg.DefaultSteps != 30 && cfg.DefaultSteps > 0 {
		req.Steps = cfg.DefaultSteps
	}

	// Validate
	if err := req.Validate(cfg.MaxBatchSize); err != nil {
		return nil, fmt.Errorf("invalid generation request: %w", err)
	}

	// FINISH.md P3-1828 -- CONTAIN THE CLIENT-SUPPLIED PATH, HERE, BEFORE ANY
	// PROVIDER SEES IT.
	//
	// SourceImagePath arrives in the JSON body of POST /v1/imagegen/generate
	// and used to reach os.ReadFile verbatim (sdwebui.go:325). Measured on the
	// unfixed tree: a planted `id_ed25519` outside the caller's storage was
	// base64-encoded into `init_images` and POSTed to the diffusion backend,
	// and three unreadable paths produced three DIFFERENT error strings --
	// which handleImageGenGenerate emits verbatim into the SSE stream as
	// `imagegen_error`, making it an existence-and-permission oracle for the
	// whole filesystem.
	//
	// WHY HERE. Only SDWebUIProvider implements img2img today and ComfyUI
	// refuses it outright, so the check could have gone in sdwebui.go. It is
	// here because this is the one funnel every provider passes through: a
	// third provider added next year inherits the containment instead of
	// having to remember it. Validate() is the wrong layer for the opposite
	// reason -- it is a pure method on the request and does not know which
	// directory belongs to the caller.
	//
	// The resolved path REPLACES the supplied one, so the provider opens the
	// path that was proven, not the string that was checked.
	if req.IsImg2Img() {
		contained, cerr := s.containSourceImage(req.UserID, req.SourceImagePath)
		if cerr != nil {
			return nil, cerr
		}
		req.SourceImagePath = contained
	}

	// Select provider
	provider, err := s.selectProvider(req.Provider)
	if err != nil {
		return nil, err
	}

	// VRAM management: unload Ollama models if needed
	if err := s.manageVRAM(ctx); err != nil {
		log.Printf("IMAGEGEN_VRAM_WARN | err=%v (continuing with generation)", err)
		// Non-fatal: continue with generation attempt
	}

	log.Printf("IMAGEGEN_START | provider=%s prompt=%q model=%s size=%dx%d steps=%d",
		provider.Name(), truncate(req.Prompt, 80), req.Model, req.Width, req.Height, req.Steps)

	// Execute generation
	result, err := provider.Generate(ctx, req, onProgress)
	if err != nil {
		return nil, fmt.Errorf("generation failed on %s: %w", provider.Name(), err)
	}

	log.Printf("IMAGEGEN_COMPLETE | provider=%s gen=%s images=%d duration=%s seed=%d",
		provider.Name(), result.ID, len(result.Images), result.Duration, result.Seed)

	return result, nil
}

// SOURCE IMAGE CONTAINMENT (FINISH.md P3-1828)

// ErrSourceImageRefused is the ONE answer every rejected source image gets.
//
// It is a single shared value rather than a message built per case on purpose.
// The text reaches the caller verbatim through the SSE `imagegen_error` event,
// so any distinction it draws -- "no such file" against "permission denied"
// against "outside your storage" -- is a bit of the server's filesystem the
// caller can read one request at a time. It also names no path: echoing the
// supplied path back confirms nothing, but echoing the RESOLVED one would
// disclose the server's storage layout.
var ErrSourceImageRefused = errors.New(
	"source image refused: an img2img source must be a file inside your own RigRun storage. Nothing was read.")

// containSourceImage resolves a client-supplied path and proves it lies inside
// the caller's own storage directory.
//
// RESOLVE FIRST, THEN CONTAIN. A prefix test on the string the client sent is
// not a containment check and passes two attacks that this one refuses:
// `<root>/user_1/../../private/secret` is prefixed by the root as a string and
// outside it as a path, and a symlink inside the root contains no `..` at all
// -- only the filesystem knows where it goes. Both are covered by tests that
// fail if the order is swapped.
//
// EVERY FAILURE IS THE SAME FAILURE, including "the store would not tell us the
// root" and "the path does not resolve". Fail closed: a containment check that
// cannot be performed has not passed.
func (s *Service) containSourceImage(userID, supplied string) (string, error) {
	if s.fileStore == nil || strings.TrimSpace(userID) == "" || strings.TrimSpace(supplied) == "" {
		return "", ErrSourceImageRefused
	}

	root, err := s.fileStore.UserRoot(userID)
	if err != nil || strings.TrimSpace(root) == "" {
		return "", ErrSourceImageRefused
	}

	// The ROOT is resolved too. On Windows a storage path under TEMP is
	// routinely reached through a symlink or a short name, and on macOS
	// /var is a symlink to /private/var -- comparing a resolved candidate
	// against an unresolved root refuses every legitimate file.
	resolvedRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", ErrSourceImageRefused
	}

	abs, err := filepath.Abs(supplied)
	if err != nil {
		return "", ErrSourceImageRefused
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		// Does not exist, or a component is unreadable. Indistinguishable from
		// "outside your storage", deliberately.
		return "", ErrSourceImageRefused
	}

	if !pathIsWithin(resolvedRoot, resolved) && !hasSameFileAncestor(resolvedRoot, resolved) {
		return "", ErrSourceImageRefused
	}

	// A directory, a device or a named pipe is not an image, and handing one to
	// os.ReadFile is a way to make the server block or allocate on request.
	// Lstat, not Stat: `resolved` has already been through EvalSymlinks, so
	// anything still reporting as a link here is a race and gets refused.
	info, err := os.Lstat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		return "", ErrSourceImageRefused
	}

	return resolved, nil
}

// pathIsWithin reports whether candidate is strictly inside root. Both are
// expected to be already resolved; this function is lexical by design and is
// never the whole check.
func pathIsWithin(root, candidate string) bool {
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		// Different volumes on Windows, among others. Not inside.
		return false
	}
	if rel == "." {
		// The root itself. It is a directory, so it is not a source image, and
		// answering "inside" here would be true and useless.
		return false
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	// filepath.Rel can only return an absolute path when it failed to relate
	// the two, which the error above normally catches; belt and braces.
	return !filepath.IsAbs(rel)
}

// hasSameFileAncestor reports whether any strict ancestor directory of
// candidate resolves to the same filesystem directory (device + inode) as root.
//
// On macOS case-insensitive APFS, filepath.EvalSymlinks resolves symlinks
// (/var -> /private/var) without canonicalising caller-supplied case
// (/USER_1 vs /user_1), so lexical filepath.Rel reports a false escape for the
// same file. Starting at filepath.Dir(candidate) guarantees strict containment
// (root itself never matches), and os.SameFile remains false on case-sensitive
// filesystems where differently-cased paths are distinct directories.
func hasSameFileAncestor(root, candidate string) bool {
	rootInfo, err := os.Stat(root)
	if err != nil {
		return false
	}
	for dir := filepath.Dir(candidate); ; {
		if dirInfo, err := os.Stat(dir); err == nil && os.SameFile(rootInfo, dirInfo) {
			return true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return false
		}
		dir = parent
	}
}

// ListModels returns available models grouped by provider.
func (s *Service) ListModels(ctx context.Context) (map[ProviderType][]ModelInfo, error) {
	s.mu.RLock()
	providers := s.providers
	s.mu.RUnlock()

	result := make(map[ProviderType][]ModelInfo)
	var errs []string

	for name, provider := range providers {
		models, err := provider.ListModels(ctx)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", name, err))
			continue
		}
		result[name] = models
	}

	if len(result) == 0 && len(errs) > 0 {
		return nil, fmt.Errorf("failed to list models from any provider: %s", strings.Join(errs, "; "))
	}

	return result, nil
}

// GetProviderStatus returns status information for all configured providers.
func (s *Service) GetProviderStatus(ctx context.Context) ([]ProviderStatus, error) {
	s.mu.RLock()
	providers := s.providers
	s.mu.RUnlock()

	statuses := make([]ProviderStatus, 0, len(providers))

	for _, provider := range providers {
		status, err := provider.GetStatus(ctx)
		if err != nil {
			statuses = append(statuses, ProviderStatus{
				Provider:  provider.Name(),
				Available: false,
			})
			continue
		}
		statuses = append(statuses, *status)
	}

	return statuses, nil
}

// SetModel switches the active model on the specified provider.
func (s *Service) SetModel(ctx context.Context, providerType ProviderType, modelName string) error {
	provider, err := s.selectProvider(providerType)
	if err != nil {
		return err
	}
	return provider.SetModel(ctx, modelName)
}

// GetConfig returns a copy of the current configuration.
func (s *Service) GetConfig() Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.config
}

// UpdateConfig updates the service configuration. Providers are re-initialized
// if their URLs change.
func (s *Service) UpdateConfig(cfg Config) {
	s.mu.Lock()
	defer s.mu.Unlock()

	oldCfg := s.config
	cfg.ApplyDefaults()
	s.config = cfg

	// The same refusal as NewService. Without a store, registering a provider
	// is scheduling a panic for the first request that succeeds.
	if s.fileStore == nil {
		if cfg.ComfyUIURL != "" || cfg.SDWebUIURL != "" {
			log.Printf("IMAGEGEN_RECONFIG_REFUSED | no file store; no provider registered")
		}
		delete(s.providers, ProviderComfyUI)
		delete(s.providers, ProviderSDWebUI)
		return
	}

	// Re-initialize providers if URLs changed
	if cfg.ComfyUIURL != oldCfg.ComfyUIURL {
		if cfg.ComfyUIURL != "" {
			// P0-260: see NewService. A provider that cannot mint a client id
			// is not registered, and the old one is removed rather than left
			// pointing at the previous URL.
			provider, err := NewComfyUIProvider(cfg.ComfyUIURL, s.fileStore)
			if err != nil {
				log.Printf("IMAGEGEN_RECONFIG_FAILED | provider=comfyui url=%s | %v", cfg.ComfyUIURL, err)
				delete(s.providers, ProviderComfyUI)
			} else {
				s.providers[ProviderComfyUI] = provider
				log.Printf("IMAGEGEN_RECONFIG | provider=comfyui url=%s", cfg.ComfyUIURL)
			}
		} else {
			delete(s.providers, ProviderComfyUI)
		}
	}

	if cfg.SDWebUIURL != oldCfg.SDWebUIURL {
		if cfg.SDWebUIURL != "" {
			s.providers[ProviderSDWebUI] = NewSDWebUIProvider(cfg.SDWebUIURL, s.fileStore)
			log.Printf("IMAGEGEN_RECONFIG | provider=sdwebui url=%s", cfg.SDWebUIURL)
		} else {
			delete(s.providers, ProviderSDWebUI)
		}
	}
}

// EnhancePrompt uses a local LLM (via Ollama) to improve an image generation prompt.
// The LLM rewrites the prompt to be more detailed and effective for Stable Diffusion.
func (s *Service) EnhancePrompt(ctx context.Context, prompt string, ollamaURL string) (string, error) {
	if ollamaURL == "" {
		s.mu.RLock()
		ollamaURL = s.config.OllamaURL
		s.mu.RUnlock()
	}

	if ollamaURL == "" {
		return prompt, fmt.Errorf("ollama URL not configured for prompt enhancement")
	}

	systemPrompt := `You are an expert at writing prompts for Stable Diffusion image generation.
Given a user's description, rewrite it into an optimized Stable Diffusion prompt.
Include relevant style tags, quality boosters, and descriptive details.
Output ONLY the enhanced prompt text, nothing else.
Do not include any explanations, labels, or markdown formatting.`

	reqBody := map[string]interface{}{
		"model": "gemma4:e4b", // Use a small, fast model for prompt enhancement
		"messages": []map[string]string{
			{"role": "system", "content": systemPrompt},
			{"role": "user", "content": "Enhance this image prompt: " + prompt},
		},
		"stream": false,
		"options": map[string]interface{}{
			"temperature": 0.7,
			"num_predict": 500,
		},
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return prompt, fmt.Errorf("failed to marshal enhance request: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost,
		strings.TrimRight(ollamaURL, "/")+"/api/chat", bytes.NewReader(body))
	if err != nil {
		return prompt, fmt.Errorf("failed to create enhance request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")

	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(httpReq)
	if err != nil {
		return prompt, fmt.Errorf("ollama enhance request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return prompt, fmt.Errorf("ollama returned %d: %s", resp.StatusCode, string(respBody))
	}

	var ollamaResp struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&ollamaResp); err != nil {
		return prompt, fmt.Errorf("failed to decode ollama response: %w", err)
	}

	enhanced := strings.TrimSpace(ollamaResp.Message.Content)
	if enhanced == "" {
		return prompt, nil // Fall back to original if LLM returns empty
	}

	log.Printf("IMAGEGEN_ENHANCE | original=%q enhanced=%q", truncate(prompt, 60), truncate(enhanced, 60))
	return enhanced, nil
}

// PROVIDER SELECTION

// selectProvider returns the provider for the given type, falling back to default.
func (s *Service) selectProvider(requested ProviderType) (ImageGenProvider, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	// Use requested provider if specified
	if requested != "" {
		provider, ok := s.providers[requested]
		if !ok {
			return nil, fmt.Errorf("provider %s is not configured", requested)
		}
		return provider, nil
	}

	// Use default provider
	provider, ok := s.providers[s.config.DefaultProvider]
	if ok {
		return provider, nil
	}

	// Fall back to any available provider
	for _, provider := range s.providers {
		return provider, nil
	}

	return nil, fmt.Errorf("no image generation providers configured")
}

// VRAM MANAGEMENT

// manageVRAM checks Ollama's loaded models and optionally unloads them to free
// GPU VRAM for image generation. This prevents OOM errors when both Ollama and
// image generation backends share the same GPU.
func (s *Service) manageVRAM(ctx context.Context) error {
	s.mu.RLock()
	mode := s.config.VRAMManagement
	ollamaURL := s.config.OllamaURL
	s.mu.RUnlock()

	if mode == VRAMModeNeverUnload {
		return nil
	}

	if ollamaURL == "" {
		return nil
	}

	// Check what models Ollama has loaded
	runningModels, err := s.getOllamaRunningModels(ctx, ollamaURL)
	if err != nil {
		return fmt.Errorf("failed to check Ollama running models: %w", err)
	}

	if len(runningModels) == 0 {
		return nil // No models loaded, VRAM is free
	}

	if mode == VRAMModeAuto {
		// In auto mode, only unload if there are models consuming VRAM
		log.Printf("IMAGEGEN_VRAM | auto mode: %d Ollama models loaded, unloading for image generation", len(runningModels))
	}

	// Unload all loaded models by sending a generate request with keep_alive=0
	for _, model := range runningModels {
		if err := s.unloadOllamaModel(ctx, ollamaURL, model); err != nil {
			log.Printf("IMAGEGEN_VRAM_WARN | failed to unload model %s: %v", model, err)
		} else {
			log.Printf("IMAGEGEN_VRAM | unloaded model %s", model)
		}
	}

	// Give the GPU a moment to release VRAM
	time.Sleep(500 * time.Millisecond)

	return nil
}

// ollamaRunningModel represents a model in Ollama's ps output.
type ollamaRunningModel struct {
	Name  string `json:"name"`
	Model string `json:"model"`
}

// getOllamaRunningModels queries Ollama's /api/ps endpoint for loaded models.
func (s *Service) getOllamaRunningModels(ctx context.Context, ollamaURL string) ([]string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		strings.TrimRight(ollamaURL, "/")+"/api/ps", nil)
	if err != nil {
		return nil, err
	}

	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("ollama /api/ps returned %d", resp.StatusCode)
	}

	var result struct {
		Models []ollamaRunningModel `json:"models"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, err
	}

	names := make([]string, 0, len(result.Models))
	for _, m := range result.Models {
		name := m.Name
		if name == "" {
			name = m.Model
		}
		if name != "" {
			names = append(names, name)
		}
	}

	return names, nil
}

// unloadOllamaModel unloads a model from Ollama VRAM by sending a generate
// request with keep_alive=0.
func (s *Service) unloadOllamaModel(ctx context.Context, ollamaURL, modelName string) error {
	reqBody := map[string]interface{}{
		"model":      modelName,
		"keep_alive": 0,
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		strings.TrimRight(ollamaURL, "/")+"/api/generate", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	// Drain response body
	io.Copy(io.Discard, resp.Body)

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("ollama unload returned %d", resp.StatusCode)
	}

	return nil
}
